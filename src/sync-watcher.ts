import { fingerprints, hasPrefix, type Page } from './private-session'
import { BRIDGE_MARKER } from './telegram-input'

export type SyncDiff = { next: string[]; messages: string[] }

export function syncDiff(previous: readonly string[] | null, current: Page, mirror: boolean): SyncDiff {
  const next = fingerprints(current)
  const baseline = { next, messages: [] }
  if (current.state !== 'done' || previous === null || !hasPrefix(previous, next)) return baseline
  const tail = current.entries.slice(previous.length)
  if (tail.length !== 2) return baseline
  const [user, assistant] = tail
  if (user.kind !== 'message' || user.role !== 'user' || !user.text.trim() ||
      assistant.kind !== 'message' || assistant.role !== 'assistant' || !assistant.text.trim() ||
      [user.text, assistant.text].some((text) => text.toLowerCase().includes(BRIDGE_MARKER))) return baseline
  const messages = mirror ? [user.text] : []
  if (!/^NO_REPLY$/i.test(assistant.text.trim())) messages.push(assistant.text)
  return { next, messages }
}
