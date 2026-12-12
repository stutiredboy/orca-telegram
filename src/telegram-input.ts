import { fail, record } from './types'

const MAX_ID = (2n ** 52n) - 1n
const OWNER_ID = /^[1-9][0-9]{0,15}(?![\s\S])/u
const TOKEN = /^([1-9][0-9]{0,15}):[A-Za-z0-9_-]{20,128}(?![\s\S])/u
export const BRIDGE_MARKER = '[telegram-private:'

export function ownerId(value: unknown): string | null {
  return typeof value === 'string' && OWNER_ID.test(value) && BigInt(value) <= MAX_ID ? value : null
}

export function tokenBotId(value: unknown): string | null {
  return typeof value === 'string' && value.length <= 145 ? ownerId(TOKEN.exec(value)?.[1]) : null
}

export function wireOwnerId(value: unknown): string | null {
  return typeof value === 'number' && Number.isSafeInteger(value) ? ownerId(String(value)) : null
}

export function updateId(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 && value < Number(MAX_ID) ? value : null
}

export function textInput(value: unknown, limit = 16384): string | null {
  if (typeof value !== 'string' || value.length > limit || !value.trim()) return null
  if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\uD800-\uDFFF]/u.test(value)) return null
  return value.toLowerCase().includes(BRIDGE_MARKER) ? null : value
}

const MESSAGE_KEYS = new Set(['message_id', 'date', 'from', 'chat', 'text', 'entities'])
const ACTOR_KEYS = new Set([
  'id', 'is_bot', 'first_name', 'last_name', 'username', 'language_code', 'is_premium', 'added_to_attachment_menu'
])
const CHAT_KEYS = new Set(['id', 'type', 'first_name', 'last_name', 'username'])
const SAFE_ENTITIES = new Set([
  'mention', 'hashtag', 'cashtag', 'bot_command', 'url', 'email', 'phone_number',
  'bold', 'italic', 'underline', 'strikethrough', 'spoiler', 'code',
  'pre', 'blockquote', 'expandable_blockquote', 'custom_emoji'
])

function displayMetadata(value: Record<string, unknown>): boolean {
  return ['first_name', 'last_name', 'username', 'language_code'].every((key) => {
    const field = value[key]
    return field === undefined || (typeof field === 'string' && field.length <= 256)
  }) && ['is_premium', 'added_to_attachment_menu'].every((key) => {
    const field = value[key]
    return field === undefined || typeof field === 'boolean'
  })
}

function entityList(value: unknown, length: number): boolean {
  if (!Array.isArray(value) || value.length > 128) return false
  return value.every((item: unknown) => {
    const entity = record(item)
    if (!entity || !Object.keys(entity).every((key) => ['type', 'offset', 'length', 'language', 'custom_emoji_id'].includes(key))) return false
    const { type, offset, length: size, language, custom_emoji_id: emoji } = entity
    return typeof type === 'string' && SAFE_ENTITIES.has(type) &&
      typeof offset === 'number' && Number.isSafeInteger(offset) && offset >= 0 &&
      typeof size === 'number' && Number.isSafeInteger(size) && size > 0 && offset + size <= length &&
      (language === undefined || (type === 'pre' && typeof language === 'string' && language.length <= 32)) &&
      (emoji === undefined || (type === 'custom_emoji' && typeof emoji === 'string' && emoji.length <= 40))
  })
}

export type AcceptedUpdate = { id: number; messageId: number; kind: 'text' | 'help'; text: string }

export function acceptUpdate(value: unknown, owner: string, floor: number, now: number): AcceptedUpdate | null {
  const update = record(value)
  if (!update || Object.keys(update).length !== 2 || !Object.hasOwn(update, 'message')) return null
  const id = updateId(update.update_id)
  const message = record(update.message)
  if (id === null || !message || !Object.keys(message).every((key) => MESSAGE_KEYS.has(key))) return null
  const from = record(message.from)
  const chat = record(message.chat)
  if (!from || from.is_bot !== false || wireOwnerId(from.id) !== owner ||
      !Object.keys(from).every((key) => ACTOR_KEYS.has(key)) || !displayMetadata(from) ||
      !chat || chat.type !== 'private' || wireOwnerId(chat.id) !== owner ||
      !Object.keys(chat).every((key) => CHAT_KEYS.has(key)) || !displayMetadata(chat)) return null
  const msgId = updateId(message.message_id)
  const date = updateId(message.date)
  const text = textInput(message.text)
  if (msgId === null || date === null || date <= floor || date > now || text === null) return null
  if (Object.hasOwn(message, 'entities') && !entityList(message.entities, text.length)) return null
  if (!text.trimStart().startsWith('/')) return { id, messageId: msgId, kind: 'text', text }
  if (text === '/start' || text === '/help') return { id, messageId: msgId, kind: 'help', text }
  return null
}

const INTEGER_FIELDS = new Set(['id', 'date', 'message_id', 'update_id', 'error_code', 'retry_after', 'offset', 'length'])
const INTEGER_LEXEME = /^(?:0|-?[1-9][0-9]{0,15})(?![\s\S])/u

export function parseWireJson(text: string): unknown {
  try {
    // Validate decimal tokens before comparing values JSON.parse could have rounded.
    return JSON.parse(text, (key: string, value: unknown, context?: { source?: string }) => {
      if (!INTEGER_FIELDS.has(key)) return value
      const literal = context?.source
      if (typeof value !== 'number' || !literal || !INTEGER_LEXEME.test(literal) ||
          !Number.isSafeInteger(value) || Math.abs(value) > Number(MAX_ID)) return null
      return value
    })
  } catch {
    return fail('transport_failed')
  }
}

const FILE_SYNTAX = /\[(?:telegram[-_ ]?file|file|image)\b|\bfile\s*:|(?:^|[^a-z0-9])(?:[a-z]:[\\/]|\\\\)/iu
const WEB_LINK = /https?:\/\/[a-z0-9._~!$&'()*+,;=:@%/?#[\]-]+/giu
const LOCAL_PATH = /(?:^|[^a-z0-9_])(?:~[^/\s]{0,32}\/|\.{1,2}\/|\/(?:[^/\s\p{Ps}\p{Pe}]+\/|(?:users|home|tmp|private|volumes|etc|var|opt|root|mnt|srv|run|dev|proc|library|applications)\b|[^/\s]+\.[a-z0-9]{1,12}\b))/iu
const PRIVATE_DIRECTORY = /(?:^|[^a-z0-9_])\.(?:orca|ssh|aws|config|telegram-private-outbox)\//iu
const URL_CREDENTIAL = /[a-z][a-z0-9+.-]*:\/\/[^\s/?#]+@|[?&](?:access[_-]?(?:token|key)|token|api[_-]?key|password|signature|secret|credential|key)=/iu
const SECRET_SYNTAX = /(?:^|[^a-z0-9])(?:bot)?[1-9][0-9]{0,15}\s*:\s*[a-z0-9_-]{20,}|-----BEGIN [^-\n]*PRIVATE KEY-----|\b(?:sk-[\w-]{12,}|gh[pousr]_[\w-]{12,}|github_pat_[\w-]{12,}|xox[bpars]-[\w-]{12,}|(?:AKIA|ASIA)[A-Z0-9]{16}\b|Bearer\s+\S+|(?:api[_ -]?key|access[_ -]?token|client[_ -]?secret|password)\s*[:=]\s*['"]?[\w-]{8,})/iu

export function outText(value: unknown, token: string, nonces: Iterable<string> = []): string {
  const text = textInput(value, 65536)
  if (!text) fail('invalid_input')
  const inspected = text.normalize('NFKC').replace(/\p{Cf}/gu, '')
    .replace(/%(?:2[fFeE]|3[aA]|5[cC]|40|3[fF]|26|3[dD])/g, (value) => String.fromCharCode(parseInt(value.slice(1), 16)))
  const lowered = inspected.toLowerCase()
  const paths = inspected.replace(WEB_LINK, (link) => {
    const suffix = link.search(/[?#]/)
    return suffix < 0 ? ' ' : ' ' + link.slice(suffix)
  })
  if (inspected.includes(token) || lowered.includes(BRIDGE_MARKER) ||
      FILE_SYNTAX.test(inspected) || URL_CREDENTIAL.test(inspected) || SECRET_SYNTAX.test(inspected) ||
      LOCAL_PATH.test(paths) || PRIVATE_DIRECTORY.test(paths)) {
    fail('invalid_input')
  }
  for (const nonce of nonces) if (lowered.includes(nonce)) fail('invalid_input')
  return text
}
