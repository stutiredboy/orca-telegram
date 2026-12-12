import { defineCheck } from 'orca/testing'
import type { BindingView, Snapshot } from './types'
import './protocol'

const id = '00000000-0000-4000-8000-000000000001'
const fixture: BindingView = { id, revision: 'a'.repeat(32), state: 'stopped', verified: false,
  hasSession: false, chatWindow: 'normal', sync: false, mirror: false, upload: false, pendingCount: 0, lastCode: null }

function saved(language: 'en' | 'zh', compatibility: Snapshot['compatibility'], bindings: BindingView[] = []) {
  return {
    settings: { language },
    // Orca 1.4.308's panel-check bridge uses a generic caller ID. Use the stand-in snapshot
    // for render coverage; worker tests separately invoke the real handler with its contribution ID.
    requests: {
      'private.state': { ok: true as const, value: { language, bindings,
        compatibility, lastCode: bindings[0]?.lastCode ?? null, revision: 'fixture' } }
    }
  }
}

export default defineCheck({
  freshEn: saved('en', 'unchecked'),
  freshZh: saved('zh', 'unchecked'),
  stoppedEn: saved('en', 'ready', [fixture]),
  stoppedZh: saved('zh', 'ready', [fixture]),
  verifiedEn: saved('en', 'ready', [{ ...fixture, state: 'verified', verified: true, hasSession: true }]),
  verifiedZh: saved('zh', 'ready', [{ ...fixture, state: 'verified', verified: true, hasSession: true }]),
  blockedEn: saved('en', 'review_required', [{ ...fixture, state: 'blocked', lastCode: 'review_required' }]),
  blockedZh: saved('zh', 'review_required', [{ ...fixture, state: 'blocked', lastCode: 'storage_failed' }])
})
