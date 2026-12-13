export type Language = 'auto' | 'en' | 'zh'
export type Locale = 'en' | 'zh'

export const AGENTS = ['codex', 'claude'] as const
export type Agent = (typeof AGENTS)[number]
export const DEFAULT_LANGUAGE: Language = 'auto'

export type Code =
  | 'invalid_input' | 'denied' | 'stopped' | 'review_required' | 'storage_failed'
  | 'transport_failed' | 'unknown_delivery' | 'unproven' | 'busy' | 'expired'
  | 'proxy_conflict' | 'poll_conflict' | 'backlog_limit' | 'new_chat_required'
  | 'bot_selection' | 'bot_folder' | 'bot_provider' | 'bot_unavailable' | 'rebind_required'

export const TARGET_CODES = ['bot_selection', 'bot_folder', 'bot_provider', 'bot_unavailable', 'rebind_required'] as const
export type TargetCode = (typeof TARGET_CODES)[number]

export function isTargetCode(value: unknown): value is TargetCode {
  return TARGET_CODES.some((code) => code === value)
}

export class BridgeError extends Error {
  constructor(readonly code: Code) {
    super(code)
  }
}

export function fail(code: Code): never {
  throw new BridgeError(code)
}

export function codeOf(error: unknown, fallback: Code): Code {
  return error instanceof BridgeError ? error.code : fallback
}

export type Result<T> = { ok: true; value: T } | { ok: false; code: Code }
export type RunState = 'stopped' | 'verifying' | 'draining' | 'listening' | 'verified' | 'blocked' | 'deleting'

export type BotSelection = {
  bot: string
  name: string
  folder: string
  folderKey: string
  agent: Agent
}

export type VerifiedTarget = { target: BotSelection; dirStamp: string }

export type BindingSecret = {
  schema: 1
  id: string
  ownerId: string
  tgBotId: string
  target: BotSelection
  token: string
}

export type SetupSelection = {
  selection: string
  bot: string
  folder: string
  agent: Agent
  controlsRevokedAt?: number
}

export type BindingCard = {
  id: string
  bot: string
  folder: string
  agent: Agent
  ownerId: string
  tgBotId: string
  ticket: string
  controlsRevokedAt?: number
}

export type Preview = { bot: string; ownerId: string; tgBotId: string; name: string; size: number; ticket: string; ttlMs: number }

export type BindingView = {
  id: string
  revision: string
  reviewRevokedAt?: number
  filesRevokedAt?: number
  runStartedAt?: number
  state: RunState
  verified: boolean
  sync: boolean
  mirror: boolean
  upload: boolean
  hasSession: boolean
  chatWindow: 'normal' | 'near' | 'full'
  pendingCount: number
  lastCode: Code | null
}

export type Snapshot = {
  revision: string
  sequence?: number
  controlsRevokedAt?: number
  bindings: BindingView[]
  language: Language
  compatibility: 'unchecked' | 'ready' | 'review_required'
  lastCode: Code | null
}

export type Guard = () => void

export function record(value: unknown): Record<string, unknown> | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null
  const proto: unknown = Object.getPrototypeOf(value)
  if (proto !== Object.prototype && proto !== null) return null
  return value as Record<string, unknown>
}

export function exact(value: unknown, keys: readonly string[]): Record<string, unknown> {
  const object = record(value)
  if (!object || Reflect.ownKeys(object).length !== keys.length) fail('invalid_input')
  for (const key of keys) {
    if (!Object.hasOwn(object, key)) fail('invalid_input')
  }
  return object
}

export function languageOf(value: unknown): Language {
  return value === 'en' || value === 'zh' ? value : DEFAULT_LANGUAGE
}
