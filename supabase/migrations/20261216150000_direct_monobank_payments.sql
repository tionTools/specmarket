begin;

create function public.crm_direct_monobank_receipts()
returns table (id text, amount numeric, description text, comment text)
language sql stable security invoker set search_path = ''
as $$
  select x->>'id', (x->>'amount')::numeric, x->>'description', x->>'comment'
  from public.bank_account_cache b
  cross join lateral jsonb_array_elements(b.receipts) x
  cross join lateral (select concat_ws(' ', x->>'description', x->>'comment') purpose) p
  where auth.uid() is not null
    and lower(coalesce(auth.jwt()->>'email','')) <> 'guest@gmail.com'
    and b.bank = 'monobank'
    and case when x->>'date' ~ '^[0-9]{2}[.][0-9]{2}[.][0-9]{4},?[[:space:]]+[0-9]{2}:[0-9]{2}:[0-9]{2}$'
      then to_timestamp(replace(x->>'date', ',', ''), 'DD.MM.YYYY HH24:MI:SS')::timestamp
        between (now() at time zone 'Europe/Kyiv') - interval '7 days'
            and (now() at time zone 'Europe/Kyiv')
      else false end
    and nullif(x->>'id','') is not null
    and (x->>'amount')::numeric > 0
    and p.purpose ~* '(рах[.]|рахунок|рахунком|рахунку|сч[её]т[ау]?|безготівков|за товар)'
    and p.purpose !~* '(реєстр|реестр|розетка[[:space:]]+пей|rozetka[[:space:]]*pay|novapay|нова[[:space:]]*пей|покриття за проведені транзакції|переказ коштів за операції|еквайринг|эквайринг)'
    and not exists (
      select 1 from public.crm_registry_import_identifiers i
      where i.bank = 'monobank' and i.identifier = 'DIRECT_PAYMENT:' || (x->>'id')
    )
$$;

create function public.crm_apply_direct_monobank_payment(p_receipt_id text, p_order_id uuid, p_link_only boolean default false)
returns void language plpgsql security invoker set search_path = ''
as $$
declare
  v_amount numeric;
  v_payment numeric;
  v_debt numeric;
  v_order public.crm_orders%rowtype;
begin
  select amount into strict v_amount from public.crm_direct_monobank_receipts() where id = p_receipt_id;
  select * into strict v_order from public.crm_orders where id = p_order_id for update;
  if lower(coalesce(v_order.status,'')) in ('скасовано','отменен','отменён','cancelled','canceled','returned','возврат') then
    raise exception 'Заказ отменён или возвращён';
  end if;
  select coalesce(sum(i.price * greatest(i.quantity - coalesce(r.quantity,0),0)),0)
    into v_debt
  from public.crm_order_items i
  left join lateral (
    select sum(returned_quantity) quantity from public.crm_order_item_returns r
    where r.order_id = i.order_id and r.item_position = i.position
  ) r on true
  where i.order_id = p_order_id;
  v_payment := coalesce(nullif(v_order.delivery->>'paymentAmount','')::numeric,0);
  if p_link_only and (v_payment <> v_amount or
    v_order.order_date not in (
      select to_char((now() at time zone 'Europe/Kyiv')::date - d, 'DD.MM.YYYY')
      from generate_series(0,7) d
    ) or v_order.order_date is null or
    (select count(*) from public.crm_direct_monobank_receipts() where amount = v_amount) <> 1 or
    (select count(*) from public.crm_orders where nullif(delivery->>'paymentAmount','')::numeric = v_amount) <> 1
  ) then
    raise exception 'Сумма не позволяет однозначно связать оплату';
  end if;
  if v_debt <= 0 or (v_payment <> v_amount and v_payment + v_amount > round(v_debt,2)) then
    raise exception 'Проверьте сумму оплаты и остаток заказа';
  end if;
  if v_payment = v_amount and exists (
    select 1 from public.crm_registry_import_identifiers
    where bank = 'monobank' and source = 'direct_order_payment' and label = p_order_id::text
  ) then
    raise exception 'Эта сумма уже связана с другой банковской операцией';
  end if;
  insert into public.crm_registry_import_identifiers(bank,identifier,identifier_type,label,source)
  values ('monobank','DIRECT_PAYMENT:' || p_receipt_id,'operation',p_order_id::text,'direct_order_payment');
  if v_payment <> v_amount then
    update public.crm_orders
    set delivery = jsonb_set(coalesce(delivery,'{}'::jsonb),'{paymentAmount}',to_jsonb(v_payment + v_amount))
    where id = p_order_id;
  end if;
end;
$$;

revoke all on function public.crm_direct_monobank_receipts() from public, anon;
revoke all on function public.crm_apply_direct_monobank_payment(text,uuid,boolean) from public, anon;
grant execute on function public.crm_direct_monobank_receipts() to authenticated;
grant execute on function public.crm_apply_direct_monobank_payment(text,uuid,boolean) to authenticated;
commit;
