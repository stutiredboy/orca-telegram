import { request as httpsRequest } from 'node:https'
import { randomBytes } from 'node:crypto'
import { BridgeError, fail, record, type Guard } from './types'
import { outText, ownerId as parseOwnerId, parseWireJson, tokenBotId, updateId, wireOwnerId } from './telegram-input'

const HOST = 'api.telegram.org'
const MAX_RESPONSE = 2 * 1024 * 1024
const MAX_DOCUMENT = 8 * 1024 * 1024

const METHODS = ['getMe', 'getWebhookInfo', 'getUpdates', 'sendMessage', 'sendDocument'] as const
type Method = (typeof METHODS)[number]
type Credentials = { token: string; ownerId: string; tgBotId: string }
type Authority = { signal: AbortSignal; guard: Guard; before?: () => Promise<void | Guard> }
type PollParams = { offset?: number; timeout: 0 | 25; limit: number }

export type UpdatePage = { updates: unknown[]; date: number }
export interface TelegramApi {
  getMe(token: string, authority: Authority): Promise<string>
  assertNoWebhook(token: string, authority: Authority): Promise<void>
  poll(token: string, params: PollParams, authority: Authority): Promise<UpdatePage>
  sendText(credentials: Credentials, text: string, replyTo: number | undefined, authority: Authority): Promise<void>
  sendDocument(credentials: Credentials, bytes: Buffer, authority: Authority): Promise<void>
}

class RateLimit extends Error {
  constructor(readonly seconds: number) {
    super('transport_failed')
  }
}

export function splitTelegramText(text: string): string[] {
  const chunks: string[] = []
  let chunk = ''
  for (const point of text) {
    if (chunk.length + point.length > 3400) {
      chunks.push(chunk)
      chunk = ''
    }
    chunk += point
  }
  if (chunk) chunks.push(chunk)
  return chunks
}

export function delay(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.reject(new BridgeError('stopped'))
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', abort)
      resolve()
    }, ms)
    const abort = () => {
      clearTimeout(timer)
      reject(new BridgeError('stopped'))
    }
    signal.addEventListener('abort', abort, { once: true })
  })
}

function pathFor(token: string, method: Method): string {
  if (!tokenBotId(token) || !METHODS.includes(method)) fail('invalid_input')
  const path = '/bot' + token + '/' + method
  const url = new URL('https://' + HOST + ':443' + path)
  if (url.protocol !== 'https:' || url.hostname !== HOST || url.port !== '' ||
      url.pathname !== path || url.search || url.hash || url.username || url.password) fail('invalid_input')
  return path
}

function rejectProxy(env: Readonly<Record<string, string | undefined>>, flags: readonly string[]): void {
  const incompatible = /--(?:use-env-proxy|use-(?:system|openssl)-ca|tls-|openssl-config|openssl-shared-config)/i
  if (flags.some((flag) => incompatible.test(flag))) fail('proxy_conflict')
  for (const [key, value] of Object.entries(env)) {
    if (!value) continue
    const normalized = key.toLowerCase()
    if (['http_proxy', 'https_proxy', 'all_proxy', 'node_use_env_proxy', 'node_tls_reject_unauthorized',
      'node_extra_ca_certs', 'node_use_system_ca', 'ssl_cert_dir', 'ssl_cert_file', 'openssl_conf',
      'global_agent_http_proxy', 'global_agent_https_proxy'].includes(normalized) ||
      (normalized === 'node_options' && incompatible.test(value))) fail('proxy_conflict')
  }
}

function dateHeader(value: string | string[] | undefined): number {
  if (typeof value !== 'string') fail('transport_failed')
  const date = new Date(value)
  const ms = date.getTime()
  if (!Number.isFinite(ms) || ms <= 0 || value !== date.toUTCString()) fail('transport_failed')
  return ms / 1000
}

function receipt(result: unknown, credentials: Credentials): void {
  const message = record(result)
  const from = record(message?.from)
  const chat = record(message?.chat)
  const botId = wireOwnerId(from?.id)
  const chatId = wireOwnerId(chat?.id)
  if ((botId !== null && botId !== credentials.tgBotId) ||
      (chatId !== null && chatId !== credentials.ownerId) ||
      from?.is_bot === false || (typeof chat?.type === 'string' && chat.type !== 'private')) fail('review_required')
  if (!message || !updateId(message.message_id) || from?.is_bot !== true ||
      botId !== credentials.tgBotId || chat?.type !== 'private' ||
      chatId !== credentials.ownerId) fail('unknown_delivery')
}

export class HttpTelegramClient implements TelegramApi {
  constructor(
    private readonly makeRequest: typeof httpsRequest = httpsRequest,
    private readonly env: Readonly<Record<string, string | undefined>> = process.env,
    private readonly flags: readonly string[] = process.execArgv
  ) {}

  private async call(token: string, method: Method, body: Buffer, type: string, authority: Authority): Promise<{ result: unknown; date?: string | string[] }> {
    const path = pathFor(token, method)
    rejectProxy(this.env, this.flags)
    const ready = await authority.before?.()
    const out = method === 'sendMessage' || method === 'sendDocument'
    const transportCode = out ? 'unknown_delivery' : 'transport_failed'
    authority.guard()
    if (authority.signal.aborted) fail('stopped')
    return new Promise((resolve, reject) => {
      let done = false
      let req: ReturnType<typeof httpsRequest> | undefined
      const finish = (error?: unknown, value?: { result: unknown; date?: string | string[] }) => {
        if (done) return
        done = true
        authority.signal.removeEventListener('abort', abort)
        clearTimeout(timer)
        if (value && !error) resolve(value)
        else {
          req?.destroy()
          reject(error instanceof BridgeError || error instanceof RateLimit ? error : new BridgeError(transportCode))
        }
      }
      const abort = () => finish(new BridgeError('stopped'))
      const timer = setTimeout(() => finish(), method === 'getUpdates' ? 35000 : 20000)
      authority.signal.addEventListener('abort', abort, { once: true })
      try {
        authority.guard()
        ready?.()
        req = this.makeRequest({
          protocol: 'https:', hostname: HOST, port: 443, servername: HOST,
          path, method: 'POST', agent: false, rejectUnauthorized: true,
          headers: { 'Content-Type': type, 'Content-Length': body.length, Accept: 'application/json' }
        }, (response) => {
          const status = response.statusCode ?? 0
          const date = response.headers.date
          if (status === 401 || status === 403 || status === 409) {
            response.destroy()
            finish(new BridgeError(status === 409 ? 'poll_conflict' : 'review_required'))
            return
          }
          if ((status < 200 || status > 299) && status !== 429) {
            response.destroy()
            finish()
            return
          }
          const chunks: Buffer[] = []
          let length = 0
          response.on('data', (chunk: Buffer) => {
            length += chunk.length
            if (length > MAX_RESPONSE) {
              response.destroy()
              finish()
            } else if (!done) chunks.push(chunk)
          })
          response.on('error', () => finish())
          response.on('aborted', () => finish())
          response.on('end', () => {
            if (done) return
            try {
              authority.guard()
              const payload = record(parseWireJson(Buffer.concat(chunks).toString('utf8')))
              const after = record(payload?.parameters)?.retry_after
              if (status === 429 && payload?.ok === false && payload.error_code === 429 &&
                  typeof after === 'number' && Number.isSafeInteger(after) && after >= 1 && after <= 30) {
                finish(new RateLimit(after))
              } else if (status === 429 || payload?.ok !== true || !Object.hasOwn(payload, 'result')) {
                finish()
              } else {
                finish(undefined, { result: payload.result, date })
              }
            } catch (error) {
              finish(error instanceof BridgeError && error.code === 'stopped' ? error : undefined)
            }
          })
        })
        req.on('error', () => finish())
        authority.guard()
        ready?.()
        if (authority.signal.aborted) abort()
        if (!done) req.end(body)
      } catch (error) {
        finish(error instanceof BridgeError ? error : undefined)
      }
    })
  }

  private json(token: string, method: Method, data: object, authority: Authority) {
    return this.call(token, method, Buffer.from(JSON.stringify(data)), 'application/json', authority)
  }

  async getMe(token: string, authority: Authority): Promise<string> {
    const { result } = await this.json(token, 'getMe', {}, authority)
    const user = record(result)
    const id = wireOwnerId(user?.id)
    if (user?.is_bot !== true || !id || id !== tokenBotId(token)) fail('review_required')
    return id
  }

  async assertNoWebhook(token: string, authority: Authority): Promise<void> {
    const { result } = await this.json(token, 'getWebhookInfo', {}, authority)
    if (record(result)?.url !== '') fail('poll_conflict')
  }

  async poll(token: string, params: PollParams, authority: Authority): Promise<UpdatePage> {
    const { offset, timeout, limit } = params
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > (timeout === 0 ? 100 : 20) ||
        (timeout !== 0 && timeout !== 25) ||
        (offset !== undefined && (!Number.isSafeInteger(offset) || offset <= 1))) fail('invalid_input')
    const { result, date } = await this.json(token, 'getUpdates', {
      ...(offset !== undefined ? { offset } : {}), timeout, limit, allowed_updates: ['message']
    }, authority)
    if (!Array.isArray(result) || result.length > limit) fail('transport_failed')
    return { updates: result, date: dateHeader(date) }
  }

  async sendText(credentials: Credentials, text: string, replyTo: number | undefined, authority: Authority): Promise<void> {
    const { token, ownerId } = credentials
    if (!parseOwnerId(ownerId) || ownerId === credentials.tgBotId || tokenBotId(token) !== credentials.tgBotId ||
        (replyTo !== undefined && updateId(replyTo) === null)) fail('invalid_input')
    for (const chunk of splitTelegramText(outText(text, token))) {
      const data = {
        chat_id: Number(ownerId), text: chunk, link_preview_options: { is_disabled: true },
        ...(replyTo === undefined ? {} : { reply_parameters: { message_id: replyTo, allow_sending_without_reply: false } })
      }
      try {
        receipt((await this.json(token, 'sendMessage', data, authority)).result, credentials)
      } catch (error) {
        if (!(error instanceof RateLimit)) throw error
        await delay(error.seconds * 1000, authority.signal)
        authority.guard()
        try {
          receipt((await this.json(token, 'sendMessage', data, authority)).result, credentials)
        } catch (secondError) {
          if (secondError instanceof RateLimit) fail('transport_failed')
          throw secondError
        }
      }
      authority.guard()
    }
  }

  async sendDocument(credentials: Credentials, bytes: Buffer, authority: Authority): Promise<void> {
    if (!parseOwnerId(credentials.ownerId) || credentials.ownerId === credentials.tgBotId ||
        tokenBotId(credentials.token) !== credentials.tgBotId || !bytes.length || bytes.length > MAX_DOCUMENT) fail('invalid_input')
    const boundary = 'telegram-private-' + randomBytes(24).toString('hex')
    const prelude = '--' + boundary + '\r\nContent-Disposition: form-data; name="chat_id"\r\n\r\n' +
      credentials.ownerId + '\r\n--' + boundary + '\r\nContent-Disposition: form-data; name="document"; filename="document.bin"\r\n' +
      'Content-Type: application/octet-stream\r\n\r\n'
    const body = Buffer.concat([Buffer.from(prelude), bytes, Buffer.from('\r\n--' + boundary + '--\r\n')])
    try {
      receipt((await this.call(credentials.token, 'sendDocument', body, 'multipart/form-data; boundary=' + boundary, authority)).result, credentials)
    } catch (error) {
      if (error instanceof RateLimit) fail('transport_failed')
      throw error
    } finally {
      body.fill(0)
    }
  }
}
