import { assert, test } from 'orca/testing'
import type { ClientRequest, HttpsRequestOptions, IncomingMessage } from 'node:https'
import { HttpTelegramClient, splitTelegramText } from './telegram-api'
import { fail } from './types'
import { mkdir, mkdtemp, realpath, rm, symlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { verifyCodeDigest, verifyDesktopRoot } from './cli-transport'

const token = '123:' + 'A'.repeat(25)
const identity = { token, tgBotId: '123', ownerId: '4294967297' }
const context = () => ({ signal: new AbortController().signal, guard: () => {} })
const date = 'Sat, 12 Dec 2026 00:00:00 GMT'
const delivered = { message_id: 7, chat: { id: Number(identity.ownerId), type: 'private' }, from: { id: 123, is_bot: true } }
const success = JSON.stringify({ ok: true, result: delivered })

type Wire = { status: number; body?: string; broken?: boolean }
function stub(replies: Wire[], create?: () => void) {
  const calls: Array<{ options: HttpsRequestOptions; body?: Buffer; destroyed: boolean }> = []
  const request = (options: HttpsRequestOptions, result: (response: IncomingMessage) => void): ClientRequest => {
    const call: (typeof calls)[number] = { options, destroyed: false }
    calls.push(call)
    create?.()
    const req: ClientRequest = {
      on() { return req },
      destroy() { call.destroyed = true },
      end(body) {
        call.body = Buffer.from(body)
        const reply = replies.shift()
        if (!reply) throw Error('unexpected fixture request')
        const events = new Map<string, (value?: Buffer) => void>()
        const response = {
          statusCode: reply.status, headers: { date, location: 'https://example.invalid' },
          on(event: string, callback: (value?: Buffer) => void) { events.set(event, callback); return response },
          destroy() { call.destroyed = true }
        } as IncomingMessage
        queueMicrotask(() => {
          if (call.destroyed) return
          result(response)
          if (reply.broken) events.get('error')?.()
          else {
            events.get('data')?.(Buffer.from(reply.body ?? ''))
            events.get('end')?.()
          }
        })
      }
    }
    return req
  }
  return { calls, api: new HttpTelegramClient(request, {}, []), request }
}

test('every Telegram operation sends only to the pinned official HTTPS endpoint', async () => {
  const { api, calls } = stub([
    { status: 200, body: '{"ok":true,"result":{"id":123,"is_bot":true}}' },
    { status: 200, body: '{"ok":true,"result":{"url":""}}' },
    { status: 200, body: '{"ok":true,"result":[]}' },
    { status: 200, body: success }, { status: 200, body: success }
  ])
  const op = context()
  assert.equal(await api.getMe(token, op), '123')
  await api.assertNoWebhook(token, op)
  assert.deepEqual((await api.poll(token, { timeout: 0, limit: 100 }, op)).updates, [])
  await api.sendText(identity, '你好 <tag>', 5, op)
  await api.sendDocument(identity, Buffer.from([0, 12, 255]), op)
  assert.deepEqual(calls.map(({ options }) => options.path.split('/').at(-1)),
    ['getMe', 'getWebhookInfo', 'getUpdates', 'sendMessage', 'sendDocument'])
  for (const call of calls) {
    const options = call.options
    assert.equal(options.hostname, 'api.telegram.org')
    assert.equal(options.servername, options.hostname)
    assert.equal(options.protocol, 'https:')
    assert.equal(options.port, 443)
    assert.equal(options.agent, false)
    assert.equal(options.rejectUnauthorized, true)
    assert.equal(options.method, 'POST')
    assert.ok(options.path.startsWith('/bot' + token + '/'))
  }
  const poll = JSON.parse(calls[2].body?.toString() ?? '{}')
  assert.deepEqual(poll, { timeout: 0, limit: 100, allowed_updates: ['message'] })
  const text = JSON.parse(calls[3].body?.toString() ?? '{}')
  assert.deepEqual(text, { chat_id: Number(identity.ownerId), text: '你好 <tag>', link_preview_options: { is_disabled: true },
    reply_parameters: { message_id: 5, allow_sending_without_reply: false } })
  assert.ok(calls[4].body?.toString().includes('filename="document.bin"'))
  assert.ok(calls[4].body?.some((byte) => byte === 255))
})

test('proxy or TLS override and malformed credentials make zero calls', async () => {
  const { calls, request, api } = stub([])
  for (const [key, value] of [
    ['HTTPS_PROXY', 'http://example.invalid'], ['all_proxy', 'example.invalid'], ['NODE_TLS_REJECT_UNAUTHORIZED', '0'],
    ['NODE_USE_ENV_PROXY', '1'], ['NODE_OPTIONS', '--use-env-proxy'], ['NODE_EXTRA_CA_CERTS', 'fixture'],
    ['NODE_USE_SYSTEM_CA', '1'], ['NODE_OPTIONS', '--use-system-ca'], ['SSL_CERT_FILE', 'fixture'],
    ['OPENSSL_CONF', 'fixture']
  ]) await assert.rejects(() => new HttpTelegramClient(request, { [key]: value }, []).getMe(token, context()), /proxy_conflict/)
  for (const flag of ['--use-system-ca', '--use-openssl-ca', '--use-env-proxy', '--tls-min-v1.0']) {
    await assert.rejects(() => new HttpTelegramClient(request, {}, [flag]).getMe(token, context()), /proxy_conflict/)
  }
  for (const bad of [token + '/', token + '%00', token + '?x', token + '\n', token + '#part', 'https://example.invalid']) {
    await assert.rejects(() => api.getMe(bad, context()))
  }
  assert.equal(calls.length, 0)
})

test('redirect, bad response, lost response, wrong receipt and HTML errors never retry', async () => {
  for (const reply of [
    { status: 302, body: success }, { status: 500, body: success }, { status: 400, body: success },
    { status: 200, body: '<html>untrusted response</html>' }, { status: 200, broken: true },
    { status: 200, body: JSON.stringify({ ok: true, result: { ...delivered, from: { id: 999, is_bot: true } } }) },
    { status: 200, body: '{"ok":true,"result":{"chat":{"id":4294967297.00000001,"type":"private"},"message_id":7,"from":{"id":123,"is_bot":true}}}' }
  ]) {
    const { api, calls } = stub([reply, { status: 200, body: success }])
    const code = reply.body?.includes('"id":999') ? 'review_required' : 'unknown_delivery'
    await assert.rejects(() => api.sendText(identity, 'Sample text', undefined, context()), new RegExp(code))
    assert.equal(calls.length, 1)
  }
})

test('all text is checked before requesting the first piece and normal links remain plain text', async () => {
  const { api, calls } = stub([{ status: 200, body: success }])
  const blocked = [
    '文档：／tmp／sample.bin', '位置「/opt/example」', '示例，./sample.bin', '示例：~/sample.bin',
    '见\nfile:///tmp/sample.bin', '位置：C:\\example', '［文件］[file sample.bin]',
    '路径/%2e%2e%2fexample', '例子：/t\u200bmp/sample.bin', '令牌：' + token,
    'https://' + 'sample:placeholder' + '@' + 'example.invalid', 'https://example.invalid/?access_token=example',
    'https://example.invalid/?path=%2Ftmp%2Fsample.bin',
    '请查看/tmp/sample.bin', '示例 .orca/sample', 'scheme://' + 'sample:placeholder' + '@' + 'example.invalid',
    '示例 API key: placeholder-value', '-----BEGIN ' + 'PRIVATE KEY-----'
  ]
  for (const text of blocked) {
    await assert.rejects(() => api.sendText(identity, '普通文本'.repeat(1400) + '\n' + text, 8, context()), /invalid_input/)
  }
  assert.equal(calls.length, 0)
  const allowed = '可查看（https://example.invalid/guide/start?lang=zh）或发送普通文字 🙂'
  await api.sendText(identity, allowed, 8, context())
  assert.equal(JSON.parse(calls[0].body?.toString() ?? '{}').text, allowed)
})

test('all official methods surface identity and polling refusal codes without retry', async () => {
  for (const status of [401, 403, 409]) {
    const { api, calls } = stub(Array.from({ length: 5 }, () => ({ status, body: success })))
    const actions = [
      () => api.getMe(token, context()),
      () => api.assertNoWebhook(token, context()),
      () => api.poll(token, { timeout: 25, limit: 1 }, context()),
      () => api.sendText(identity, 'Plain text', 8, context()),
      () => api.sendDocument(identity, Buffer.from([8]), context())
    ]
    for (const action of actions) {
      await assert.rejects(action, new RegExp(status === 409 ? 'poll_conflict' : 'review_required'))
    }
    assert.equal(calls.length, actions.length)
  }
})

test('split Unicode is lossless and revocation between pieces blocks remaining bytes', async () => {
  const text = 'a'.repeat(3399) + '🙂' + '中文'.repeat(1800)
  const chunks = splitTelegramText(text)
  assert.equal(chunks.join(''), text)
  assert.equal(chunks[0].length, 3399)
  assert.ok(chunks.every((value) => value.length <= 3400))
  const { api, calls } = stub(chunks.map(() => ({ status: 200, body: success })))
  let verified = 0
  await assert.rejects(() => api.sendText(identity, text, 8, { ...context(), before: async () => {
    if (++verified === 2) fail('stopped')
  } }), /stopped/)
  assert.equal(calls.length, 1)
})

test('a revoked constructed request writes no bytes', async () => {
  let denied = false
  const { api, calls } = stub([], () => { denied = true })
  await assert.rejects(() => api.sendText(identity, 'Sample', undefined, { ...context(), guard: () => {
    if (denied) fail('stopped')
  } }), /stopped/)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].body, undefined)
  assert.equal(calls[0].destroyed, true)
})

test('rate-limited text retries once, and file send never retries', async () => {
  const limited = { status: 429, body: '{"ok":false,"error_code":429,"parameters":{"retry_after":1}}' }
  const { api, calls } = stub([limited, { status: 200, body: success }, limited])
  await api.sendText(identity, 'Sample', undefined, context())
  assert.equal(calls.length, 2)
  assert.deepEqual(calls[0].body, calls[1].body)
  await assert.rejects(() => api.sendDocument(identity, Buffer.from('sample'), context()))
  assert.equal(calls.length, 3)
})

test('stopping during the retry delay leaves only the explicitly refused request', async () => {
  const limited = { status: 429, body: '{"ok":false,"error_code":429,"parameters":{"retry_after":1}}' }
  const stop = new AbortController()
  const { api, calls } = stub([limited], () => setTimeout(() => stop.abort(), 10))
  await assert.rejects(() => api.sendText(identity, 'Sample', undefined, { ...context(), signal: stop.signal }), /stopped/)
  assert.equal(calls.length, 1)
})

test('fixed-release digest verification refuses modified or missing expectations', () => {
  const fixture = Buffer.from('signed distribution fixture')
  const computed = createHash('sha256').update(fixture).digest('hex')
  verifyCodeDigest(fixture, computed)
  assert.throws(() => verifyCodeDigest(Buffer.from('modified distribution fixture'), computed), /review_required/)
  assert.throws(() => verifyCodeDigest(fixture, ''), /review_required/)
})

test('desktop root requires the standard path, current owner and the same real directory', async () => {
  const home = await realpath(await mkdtemp(join(tmpdir(), 'desktop-root-fixture-')))
  try {
    const root = join(home, 'Library', 'Application Support', 'orca')
    await mkdir(root, { recursive: true, mode: 0o700 })
    const checked = await verifyDesktopRoot(home, process.getuid(), root)
    assert.ok(checked.ino.length > 0)
    for (const supplied of [undefined, 'relative', join(home, 'other'), root + '/../orca']) {
      await assert.rejects(() => verifyDesktopRoot(home, process.getuid(), supplied))
    }
    await assert.rejects(() => verifyDesktopRoot(home, process.getuid() + 1, root))
    await rm(root, { recursive: true, force: true })
    const alternate = join(home, 'different-root')
    await mkdir(alternate, { mode: 0o700 })
    await symlink(alternate, root)
    await assert.rejects(() => verifyDesktopRoot(home, process.getuid(), root))
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})
