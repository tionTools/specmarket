import { createClient } from '@supabase/supabase-js'

export const supabaseUrl =
  import.meta.env.VITE_SUPABASE_URL || 'https://rtkhgldaswsclkorlyxx.supabase.co'
export const supabasePublishableKey =
  import.meta.env.VITE_SUPABASE_PUBLISHABLE_KEY || 'sb_publishable_PE0btLoBDCEIXlcf5nJZ2g_9PvMhbyb'

// Leave room for the auth session before the SDK checks storage availability.
function reserveSessionSpace() {
  const probe = 'specmarket-crm-session-space-probe'
  try {
    window.localStorage.setItem(probe, '0'.repeat(8192))
    window.localStorage.removeItem(probe)
  } catch (error) {
    if (error instanceof DOMException && error.name === 'QuotaExceededError') {
      // This index is rebuilt from the loaded orders. Keep drafts and unread flags.
      window.localStorage.removeItem('specmarket-crm-known-remote-orders')
    }
  }
}

reserveSessionSpace()

export const supabase =
  supabaseUrl && supabasePublishableKey ? createClient(supabaseUrl, supabasePublishableKey) : null
