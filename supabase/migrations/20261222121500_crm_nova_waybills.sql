create table public.crm_nova_waybills (
  order_id uuid primary key references public.crm_orders(id) on delete cascade,
  ttn text,
  created_at timestamptz not null default now(),
  constraint crm_nova_waybill_number check (ttn is null or ttn ~ '^[0-9]{14}$')
);
alter table public.crm_nova_waybills enable row level security;
revoke all on public.crm_nova_waybills from anon, authenticated;
grant select, insert, update, delete on public.crm_nova_waybills to service_role;

create function public.attach_crm_nova_waybill(p_order_id uuid)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_ttn text;
begin
  select ttn into v_ttn from public.crm_nova_waybills where order_id = p_order_id;
  if v_ttn is null then
    raise exception 'Номер ТТН ещё неизвестен';
  end if;
  update public.crm_orders
     set delivery = jsonb_set(delivery, '{ttn}', to_jsonb(v_ttn), true)
   where id = p_order_id
     and coalesce(delivery ->> 'ttn', '') in ('', v_ttn);
  if not found then
    raise exception 'В заказе уже указана другая ТТН';
  end if;
end;
$$;
revoke all on function public.attach_crm_nova_waybill(uuid) from public, anon, authenticated;
grant execute on function public.attach_crm_nova_waybill(uuid) to service_role;

-- Retain a CRM-created waybill when a marketplace snapshot has no shipment number yet.
create function public.keep_crm_nova_waybill()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if new.platform = 'Эпицентр' and new.external_id is not null
     and coalesce(new.delivery ->> 'ttn', '') = ''
     and coalesce(old.delivery ->> 'ttn', '') <> ''
     and new.status !~* 'скас|отмен|cancel|повер|возврат|return|refund'
     and new.delivery ->> 'carrier' ~* 'nova|новая почта|нова пошта'
     and exists (select 1 from public.crm_nova_waybills where order_id = old.id and ttn = old.delivery ->> 'ttn') then
    new.delivery := jsonb_set(new.delivery, '{ttn}', old.delivery -> 'ttn', true);
  end if;
  return new;
end;
$$;
revoke all on function public.keep_crm_nova_waybill() from public, anon, authenticated;
create trigger keep_crm_nova_waybill before update of delivery on public.crm_orders
  for each row execute function public.keep_crm_nova_waybill();
