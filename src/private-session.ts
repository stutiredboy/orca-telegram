import { createHash } from 'node:crypto'
import { BRIDGE_MARKER, textInput } from './telegram-input'
import { fail, record } from './types'

export type Entry =
  | { kind: 'message'; role: 'user' | 'assistant'; text: string }
  | { kind: 'tool'; name: string; state: string }
  | { kind: 'unknown' }

export type Page = { entries: Entry[]; state: 'done' | 'working' | undefined }
export const CHAT_WINDOW_LIMIT = 100
export const CHAT_WINDOW_WARNING = 90
export const MIN_TURN_ENTRIES = 2

export function sessionId(value: unknown): string {
  if (typeof value !== 'string') fail('unproven')
  const id = value.startsWith('orca_session_id:') ? value.slice('orca_session_id:'.length) : value
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}(?![\s\S])/u.test(id) || id.startsWith('bot-group-')) fail('unproven')
  return id
}

export function parsePage(value: unknown, id: string, agent: string): Page {
  const page = record(value)
  if (!page || sessionId(page.orcaSessionId) !== id || page.kind !== 'chat' || page.source !== 'chat' ||
      page.agent !== agent || page.limited !== false || !Array.isArray(page.entries) || page.entries.length > CHAT_WINDOW_LIMIT ||
      Object.hasOwn(page, 'error') || ['truncated', 'hasMore', 'nextCursor', 'nextPage', 'incomplete', 'partial', 'missingPages']
        .some((key) => Object.hasOwn(page, key) && page[key] !== false) ||
      (page.state !== undefined && page.state !== 'working' && page.state !== 'done')) fail('unproven')
  const entries = page.entries.map((value: unknown): Entry => {
    const item = record(value)
    if (!item || item.shortened !== undefined || item.pending !== undefined || item.tools !== undefined) fail('unproven')
    if (item.kind === 'message' && (item.role === 'user' || item.role === 'assistant') && typeof item.text === 'string') {
      if (!Object.keys(item).every((key) => ['kind', 'role', 'text'].includes(key))) fail('unproven')
      return { kind: 'message', role: item.role, text: item.text }
    }
    if (item.kind === 'tool' && typeof item.name === 'string' && typeof item.state === 'string') {
      return { kind: 'tool', name: item.name, state: item.state }
    }
    return { kind: 'unknown' }
  })
  if (entries.some((entry) => entry.kind === 'unknown')) fail('unproven')
  return { entries, state: page.state }
}

export function fingerprints(page: Page): string[] {
  return page.entries.map((entry) => createHash('sha256').update(JSON.stringify(entry)).digest('hex'))
}

export function hasPrefix(before: readonly string[], after: readonly string[]): boolean {
  return before.length <= after.length && before.every((hash, index) => after[index] === hash)
}

export function wrapPrompt(text: string, nonce: string): string {
  if (!textInput(text) || !/^[0-9a-f]{32}(?![\s\S])/u.test(nonce)) fail('invalid_input')
  return BRIDGE_MARKER + nonce + ':begin]\n' + text + '\n' + BRIDGE_MARKER + nonce + ':end]'
}

export function proveReply(before: readonly string[], after: Page, prompt: string): string | null {
  const appended = after.entries.slice(before.length)
  const user = appended[0]
  const reply = appended.at(-1)
  if (after.state !== 'done' || !hasPrefix(before, fingerprints(after)) || appended.length < MIN_TURN_ENTRIES ||
      user.kind !== 'message' || user.role !== 'user' || user.text !== prompt ||
      after.entries.filter((item) => item.kind === 'message' && item.role === 'user' && item.text === prompt).length !== 1 ||
      reply?.kind !== 'message' || reply.role !== 'assistant' || !reply.text.trim() ||
      !appended.slice(1, -1).every((item) => item.kind === 'tool' &&
        ['completed', 'done', 'failed', 'success', 'error'].includes(item.state))) fail('unproven')
  return /^NO_REPLY$/i.test(reply.text.trim()) ? null : reply.text.trim()
}

export function acceptedReceipt(value: unknown, id: string): { requestId: string; epoch: string } {
  const result = record(value)
  const receipt = record(result?.receipt)
  const chat = record(receipt?.chat)
  if (result?.status !== 'accepted' || receipt?.v !== 1 || receipt.kind !== 'chat' ||
      receipt.delivery !== 'admitted_submitted' || sessionId(receipt.orcaSessionId) !== id ||
      !chat || sessionId(chat.sessionId) !== id || typeof chat.epoch !== 'string' ||
      !chat.epoch || chat.epoch.length > 128 || /[\s\p{C}]/u.test(chat.epoch) ||
      chat.epoch.startsWith('orca_session_id:') || typeof receipt.requestId !== 'string' ||
      !/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}(?![\s\S])/u.test(receipt.requestId)) fail('unproven')
  return { requestId: receipt.requestId, epoch: chat.epoch }
}

export function checkWait(value: unknown, id: string, requestId: string, exit: number): boolean {
  const receipt = record(value)
  if (!receipt || receipt.requestId !== requestId || sessionId(receipt.orcaSessionId) !== id) fail('unproven')
  if (exit === 2 && receipt.status === 'timed_out') return false
  if (exit !== 0 || receipt.status !== 'done' || receipt.outcome !== 'success' || receipt.turn !== 'own') fail('unproven')
  return true
}
