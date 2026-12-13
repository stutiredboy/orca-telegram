import { assert, mockHost, mountWorker, test } from 'orca/testing'
import type { PluginRequestInput, PluginRequestOutput, PluginRequests } from 'orca'
import type { OrcaWorkerApi, PanelRequestContext } from 'orca/worker'
import { mkdtemp, realpath, mkdir, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { createWorker } from './worker'
import { INDEX_KEY, SECRET_PREFIX } from './private-state'
import { fingerprints, type Page } from './private-session'
import { BridgeError, type Result } from './types'
import type { TelegramApi, UpdatePage } from './telegram-api'
import type { BridgeDeps } from './bridge-engine'

const caller = { panel: 'telegram-private' }
const owner = '4294967297'
const token = (bot: number) => String(bot) + ':' + 'A'.repeat(25)
const tick = 1797033600

function value<T>(reply: Result<T>): T {
  if (!reply.ok) throw Error(reply.code)
  return reply.value
}

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail })
  return { promise, resolve, reject }
}

function message(update_id: number, message_id: number, text: string, date = tick + 1, who = Number(owner)) {
  return { update_id, message: { message_id, text, date,
    from: { id: who, is_bot: false }, chat: { id: who, type: 'private' } } }
}

async function setup(options?: { legacy?: boolean; badIndex?: boolean; home?: string; refuseSet?: boolean;
  store?: Parameters<typeof mockHost>[0]; holdSyncTimers?: boolean; syncSignals?: AbortSignal[] }) {
  let date = tick
  let clock = 0
  let instance = 'fixture-instance'
  let prompts = 0
  let validations = 0
  let launches = 0
  let held: ReturnType<typeof deferred<void>> | undefined
  let validationHeld: ReturnType<typeof deferred<void>> | undefined
  let beforeInput: (() => void) | undefined
  let afterInput: (() => void) | undefined
  let textHeld: ReturnType<typeof deferred<void>> | undefined
  let textWaiting = false
  let beforeDrain: (() => void) | undefined
  let replyFor: ((text: string, nonce: string) => string) | undefined
  let outgoingFailure: BridgeError | undefined
  let pageReads = 0
  let pageHeld: ReturnType<typeof deferred<void>> | undefined
  let appendTool = false
  const syncTimers = new Map<() => void, number>()
  const turnNonces: string[] = []
  const refused: Array<'text' | 'document'> = []
  const pending = new Map<string, ReturnType<typeof deferred<UpdatePage>>>()
  const backlog = new Map<string, unknown[][]>()
  const pages = new Map<string, Page>()
  const pollOffsets: Array<{ token: string; offset?: number; timeout: number }> = []
  const outbound: Array<{ bot: string; owner: string; text: string; replyTo?: number }> = []
  const files: Array<{ bot: string; owner: string; bytes: number[] }> = []
  const host = mockHost({
    ...options?.store,
    settings: { language: 'en' },
    storage: {
      ...options?.store?.storage,
      ...(options?.legacy ? { tg_bindings_v1: ['old-fixture'], tg_access_v1: { owner: 123 } } : {}),
      ...(options?.badIndex ? { [INDEX_KEY]: { schema: 8 } } : {})
    },
    secrets: { ...options?.store?.secrets, ...(options?.legacy ? { 'tg_token:fixture': 'old-fixture' } : {}) },
    results: options?.refuseSet ? { 'secrets.set': () => { throw Error('fixture-private-error') } } : options?.store?.results
  })
  const telegram: TelegramApi = {
    async getMe(raw, op) {
      const ready = await op.before?.()
      ready?.()
      op.guard()
      validations++
      if (validationHeld) await validationHeld.promise
      op.guard()
      return raw.split(':')[0]
    },
    async assertNoWebhook(_raw, op) {
      const ready = await op.before?.()
      ready?.()
      op.guard()
    },
    async poll(raw, params, op) {
      const ready = await op.before?.()
      ready?.()
      op.guard()
      const key = raw.split(':')[0]
      pollOffsets.push({ token: key, offset: params.offset, timeout: params.timeout })
      if (!params.timeout) {
        beforeDrain?.()
        return { date, updates: backlog.get(key)?.shift() ?? [] }
      }
      const page = deferred<UpdatePage>()
      pending.set(key, page)
      // Intentionally can resolve after abort to detect stale results.
      return page.promise
    },
    async sendText(credentials, text, replyTo, op) {
      const ready = await op.before?.()
      ready?.()
      op.guard()
      const waitForText = textHeld
      textHeld = undefined
      if (waitForText) {
        textWaiting = true
        await waitForText.promise
      }
      if (outgoingFailure) {
        refused.push('text')
        throw outgoingFailure
      }
      op.guard()
      outbound.push({ bot: credentials.tgBotId, owner: credentials.ownerId, text, replyTo })
    },
    async sendDocument(credentials, bytes, op) {
      const ready = await op.before?.()
      ready?.()
      op.guard()
      if (outgoingFailure) {
        refused.push('document')
        throw outgoingFailure
      }
      files.push({ bot: credentials.tgBotId, owner: credentials.ownerId, bytes: [...bytes] })
    }
  }
  const deps: BridgeDeps = {
    telegram, retired: new Set(), wall: () => date * 1000, now: () => clock,
    wait: async (_ms, signal) => {
      if (signal.aborted) throw new BridgeError('stopped')
      await new Promise((resolve) => setTimeout(resolve, 1))
    },
    syncTimer: options?.holdSyncTimers ? (action, delayMs) => {
      syncTimers.set(action, delayMs)
      return () => { syncTimers.delete(action) }
    } : undefined,
    orca: {
      async preflight(_, guard) {
        guard()
        return { uid: process.getuid(), home: options?.home ?? tmpdir(), runtimeId: instance,
          release: '1.4.308', dev: '1', ino: '2', desktopPid: 3 }
      },
      async verify(authority, _signal, guard) {
        guard()
        if (authority.runtimeId !== instance) throw new BridgeError('review_required')
      },
      async resolve(bot, folder, agent, _, __, guard) {
        guard()
        return { target: { bot: 'bot-' + folder, folder, agent, name: bot, folderKey: 'folder:' + folder }, dirStamp: 'fixture' }
      },
      async verifyTarget(target, stamp, _, __, guard) {
        guard()
        if (target.bot === target.name || (stamp !== undefined && stamp !== 'fixture')) throw new BridgeError('rebind_required')
        return { target, dirStamp: 'fixture' }
      },
      async verifySession(_, session, __, ___, guard) {
        guard()
        if (deps.retired.has(session.id)) throw new BridgeError('unproven')
      },
      async createEmpty({ target }, _, __, guard, authorizeInput) {
        guard()
        const permit = await authorizeInput()
        permit()
        const id = 'fixture-session-' + ++launches
        pages.set(target.bot, { entries: [], state: undefined })
        return { id, last: [] }
      },
      async page({ target }, _, __, ___, guard) {
        guard()
        pageReads++
        const page = pages.get(target.bot)
        if (!page) throw Error('missing fixture')
        const hold = pageHeld
        pageHeld = undefined
        if (hold) await hold.promise
        return page
      },
      async send({ target }, session, before, text, _, __, guard, authorizeInput) {
        guard()
        beforeInput?.()
        const nonce = 'c'.repeat(31) + ((turnNonces.length + 1) % 16).toString(16)
        const admitted = await authorizeInput(nonce)
        admitted()
        turnNonces.push(nonce)
        prompts++
        afterInput?.()
        if (held) await held.promise
        guard()
        session.epoch = 'fixture'
        const reply = replyFor?.(text, nonce) ?? 'Reply ' + text
        const final: Page = { state: 'done', entries: [...before.entries, { kind: 'message', role: 'user', text }] }
        if (appendTool) final.entries.push({ kind: 'tool', name: 'sample', state: 'completed' })
        final.entries.push({ kind: 'message', role: 'assistant', text: reply })
        pages.set(target.bot, final)
        return { final, reply }
      }
    }
  }
  const plugin = createWorker(deps)
  const requestedSignals = options?.syncSignals
  function activate(api: OrcaWorkerApi) {
    if (!requestedSignals) return plugin.default(api)
    const handle = <K extends keyof PluginRequests>(name: K,
      handler: (input: PluginRequestInput<K>, context: PanelRequestContext) => PluginRequestOutput<K> | Promise<PluginRequestOutput<K>>) =>
      api.panels.handle(name, (input, context) => {
        const signal = name === 'private.syncNow' ? requestedSignals.shift() : undefined
        return handler(input, signal ? { ...context, signal: AbortSignal.any([context.signal, signal]) } : context)
      })
    const panels = new Proxy({ ...api.panels }, { get(target, key, receiver) {
      return key === 'handle' ? handle : Reflect.get(target, key, receiver)
    } })
    return plugin.default({ ...api, panels })
  }
  const worker = await mountWorker({ ...plugin, default: activate }, { host })
  const state = async () => value(await worker.request('private.state', undefined, caller))
  const provision = async (bot: number, human = owner) => {
    const selection = value(await worker.request('private.resolveBot', { bot: 'Example ' + bot,
      folder: 'sample-' + bot, agent: 'codex' }, caller))
    return worker.request('private.bind', { selection: selection.selection, token: token(bot), ownerId: human }, caller)
  }
  const start = async (id: string) => {
    const review = value(await worker.request('private.review', { id }, caller))
    value(await worker.request('private.start', { id, ticket: review.ticket, ownerId: owner }, caller))
  }
  async function waitFor(condition: () => boolean) {
    for (let i = 0; i < 120; i++) {
      if (condition()) return
      await new Promise((resolve) => setTimeout(resolve, 2))
    }
    assert.fail('fixture did not reach the expected state')
  }
  async function waitState(condition: (snapshot: Awaited<ReturnType<typeof state>>) => boolean) {
    for (let i = 0; i < 120; i++) {
      const snapshot = await state()
      if (condition(snapshot)) return snapshot
      await new Promise((resolve) => setTimeout(resolve, 1))
    }
    return assert.fail('expected worker state')
  }
  const push = async (bot: number, updates: unknown[], when = tick + 1, elapsed = Math.max(0, when - date) * 1000) => {
    const key = String(bot)
    await waitFor(() => pending.has(key))
    const waiter = pending.get(key)!
    pending.delete(key)
    clock += elapsed
    date = when
    waiter.resolve({ date, updates })
  }
  const close = async () => {
    await worker.deactivate()
    for (const p of pending.values()) p.resolve({ date, updates: [] })
  }
  const pollError = async (bot: number, code: 'transport_failed' | 'poll_conflict') => {
    const key = String(bot)
    await waitFor(() => pending.has(key))
    const waiter = pending.get(key)!
    pending.delete(key)
    waiter.reject(new BridgeError(code))
  }
  return { worker, host, state, provision, start, close, push, waitFor, waitState, outbound, pages, backlog,
    pollOffsets, pollError, files, prompts: () => prompts, validations: () => validations, launches: () => launches,
    switchRuntime: () => { instance = 'replacement' }, hold: () => (held = deferred<void>()),
    holdValidation: () => (validationHeld = deferred<void>()),
    holdText: () => {
      textWaiting = false
      textHeld = deferred<void>()
      return { ...textHeld, started: () => textWaiting }
    },
    hasPending: (bot: number) => pending.has(String(bot)), turnNonces, refused,
    pageReads: () => pageReads,
    holdPage: () => (pageHeld = deferred<void>()),
    addTool: () => { appendTool = true },
    pendingSync: (delayMs: number) => [...syncTimers.values()].filter((ms) => ms === delayMs).length,
    fireSync: (delayMs: number) => {
      const action = [...syncTimers].find(([, ms]) => ms === delayMs)?.[0]
      assert.ok(action)
      syncTimers.delete(action)
      action()
    },
    beforeInput: (hook: () => void) => { beforeInput = hook },
    afterInput: (hook: () => void) => { afterInput = hook },
    beforeDrain: (hook: () => void) => { beforeDrain = hook },
    replyFor: (hook: (text: string, nonce: string) => string) => { replyFor = hook },
    advance: (seconds: number) => { clock += seconds * 1000; date += seconds },
    refuseDelivery: (code: 'review_required' | 'poll_conflict') => { outgoingFailure = new BridgeError(code) },
    retired: deps.retired }
}

test('fresh worker ignores old values, rejects old requests and wrong panels, and permits stopping', async () => {
  const f = await setup({ legacy: true })
  try {
    const state = await f.state()
    assert.deepEqual(state.bindings, [])
    assert.equal(state.compatibility, 'unchecked')
    assert.equal(f.validations(), 0)
    assert.equal(f.pollOffsets.length, 0)
    assert.equal(f.host.calls.filter(({ params }) => JSON.stringify(params)?.includes('tg_')).length, 0)
    await assert.rejects(() => f.worker.request('bridge.start'))
    assert.deepEqual(await f.worker.request('private.preflight', undefined, { panel: 'wrong-panel' }), { ok: false, code: 'denied' })
    assert.equal(await f.worker.command('telegram-private.stop'), 'stopped')
    assert.equal(f.host.data().secrets['tg_token:fixture'], 'old-fixture')
  } finally { await f.close() }
})

test('corrupt index and partially failed secret writes cannot start and contain no raw error', async () => {
  const corrupt = await setup({ badIndex: true })
  try {
    assert.equal((await corrupt.state()).lastCode, 'storage_failed')
    assert.equal(corrupt.validations(), 0)
    assert.deepEqual(corrupt.host.data().storage[INDEX_KEY], { schema: 8 })
  } finally { await corrupt.close() }

  const f = await setup({ refuseSet: true })
  try {
    value(await f.worker.request('private.preflight', undefined, caller))
    assert.deepEqual(await f.provision(210), { ok: false, code: 'storage_failed' })
    assert.deepEqual((await f.state()).bindings, [])
    assert.equal(JSON.stringify(f.host.data().storage).includes(token(210)), false)
    assert.equal(f.pollOffsets.length, 0)
  } finally { await f.close() }
})

test('two private bindings share only the owner and independently route fresh multi-turn text', async () => {
  const f = await setup()
  try {
    value(await f.worker.request('private.preflight', undefined, caller))
    const a = value(await f.provision(201)).id
    const b = value(await f.provision(202)).id
    assert.deepEqual(await f.provision(203, '77'), { ok: false, code: 'denied' })
    assert.deepEqual(await f.provision(201), { ok: false, code: 'denied' })
    await f.start(a)
    await f.start(b)
    await f.waitFor(() => ['201', '202'].every((bot) => f.pollOffsets.some((row) => row.token === bot && row.timeout === 25)))
    await f.push(201, [message(4, 30, 'same second', tick), message(5, 31, '陌生人', tick + 1, 87),
      message(6, 32, '你好'), message(6, 32, '你好')])
    await f.push(202, [message(6, 32, 'Hello')])
    await f.waitFor(() => f.outbound.length === 2)
    await f.push(201, [message(7, 32, 'message replay'), message(8, 33, '你好')])
    await f.waitFor(() => f.outbound.length === 3)
    assert.equal(f.launches(), 2)
    assert.deepEqual(f.outbound.filter((row) => row.bot === '201').map((row) => row.text), ['Reply 你好', 'Reply 你好'])
    assert.deepEqual(f.outbound.filter((row) => row.bot === '202').map((row) => row.text), ['Reply Hello'])
    assert.ok(f.outbound.every((row) => row.owner === owner))
    assert.equal(JSON.stringify(await f.state()).includes(owner), false)
    assert.equal(JSON.stringify(f.host.data().storage).includes('你好'), false)
    assert.equal(JSON.stringify(f.host.data().storage).includes(token(201)), false)
    assert.equal(f.prompts(), 3)
  } finally { await f.close() }
})

test('drain reads the short tail and empty page, and rejects conflicting and old items', async () => {
  const f = await setup()
  try {
    const batch = Array.from({ length: 100 }, (_, i) => message(i + 1, i + 1, 'Old backlog'))
    f.backlog.set('201', [batch, [message(101, 101, 'Old tail')]])
    value(await f.worker.request('private.preflight', undefined, caller))
    const { id } = value(await f.provision(201))
    await f.start(id)
    await f.push(201, [message(101, 101, 'replayed'), message(102, 102, 'conflict A'),
      message(102, 102, 'conflict B'), message(103, 103, 'fresh')])
    await f.waitFor(() => f.outbound.length === 1)
    assert.deepEqual(f.pollOffsets.slice(0, 4).map((item) => item.offset), [undefined, 101, 102, 102])
    assert.equal(f.outbound[0].text, 'Reply fresh')
    await f.push(201, [message(104, 104, 'wrong clock')], tick)
    assert.equal(f.outbound.length, 1)
  } finally { await f.close() }
})

test('stop and runtime drift fence a late turn and revoke remains available', async () => {
  const f = await setup()
  try {
    value(await f.worker.request('private.preflight', undefined, caller))
    const { id } = value(await f.provision(201))
    await f.start(id)
    const held = f.hold()
    await f.push(201, [message(8, 9, 'pending')])
    await f.waitFor(() => f.prompts() === 1)
    f.switchRuntime()
    assert.equal((await f.worker.request('private.preflight', undefined, caller)).ok, false)
    held.resolve(undefined)
    value(await f.worker.request('private.stop', { id }, caller))
    value(await f.worker.request('private.revoke', { id }, caller))
    await new Promise((resolve) => setTimeout(resolve, 10))
    assert.equal(f.outbound.length, 0)
    assert.equal(Object.keys(f.host.data().secrets).length, 0)
    assert.deepEqual((await f.state()).bindings, [])
  } finally { await f.close() }
})

test('manual text, explicit mirror and confirmed file use only the verified recipient', async () => {
  const home = await realpath(await mkdtemp(join(tmpdir(), 'bridge-fixture-')))
  const f = await setup({ home })
  try {
    const dir = join(home, '.telegram-private-outbox')
    await mkdir(dir, { mode: 0o700 })
    await writeFile(join(dir, 'sample.bin'), Buffer.from([42, 0, 255]), { mode: 0o600 })
    value(await f.worker.request('private.preflight', undefined, caller))
    const { id } = value(await f.provision(201))
    await f.start(id)
    await f.push(201, [message(8, 9, 'start turn')])
    await f.waitFor(() => f.outbound.length === 1)
    const run = async () => ({ id, revision: (await f.state()).bindings[0].revision })
    const attempted = { ...await run(), text: 'wrong target', chatId: 88 }
    assert.deepEqual(await f.worker.request('private.sendText', attempted, caller), { ok: false, code: 'invalid_input' })
    assert.equal((await f.worker.request('private.syncNow', await run(), caller)).ok, false)
    value(await f.worker.request('private.sendText', { ...await run(), text: 'manual' }, caller))
    value(await f.worker.request('private.setSync', { ...await run(), on: true }, caller))
    value(await f.worker.request('private.setMirror', { ...await run(), on: true }, caller))
    value(await f.worker.request('private.syncNow', await run(), caller))
    const prior = f.pages.get('bot-sample-201')!
    f.pages.set('bot-sample-201', { ...prior, entries: [...prior.entries, { kind: 'message', role: 'user', text: 'local question' },
      { kind: 'message', role: 'assistant', text: 'local final' }] })
    value(await f.worker.request('private.syncNow', await run(), caller))
    assert.deepEqual(f.outbound.map((item) => item.text), ['Reply start turn', 'manual', 'local question', 'local final'])
    assert.ok(fingerprints(prior).length > 0)
    value(await f.worker.request('private.setUpload', { ...await run(), on: true }, caller))
    const preview = value(await f.worker.request('private.prepareFile', { ...await run(), name: 'sample.bin' }, caller))
    assert.equal(f.files.length, 0)
    value(await f.worker.request('private.confirmFile', { ticket: preview.ticket }, caller))
    assert.deepEqual(f.files, [{ bot: '201', owner, bytes: [42, 0, 255] }])
    assert.equal((await f.worker.request('private.confirmFile', { ticket: preview.ticket }, caller)).ok, false)
  } finally {
    await f.close()
    await rm(home, { recursive: true, force: true })
  }
})

test('stop-all during getMe prevents a late binding write, and a new control can start cleanly', async () => {
  const f = await setup()
  try {
    value(await f.worker.request('private.preflight', undefined, caller))
    const held = f.holdValidation()
    const late = f.provision(201)
    await f.waitFor(() => f.validations() === 1)
    value(await f.worker.request('private.stopAll', undefined, caller))
    held.resolve(undefined)
    assert.equal((await late).ok, false)
    assert.deepEqual((await f.state()).bindings, [])
    assert.equal(Object.keys(f.host.data().secrets).length, 0)
    assert.ok(value(await f.provision(202)).id)
  } finally { await f.close() }
})

test('polling recovers from a read failure and stops immediately on consumer conflict', async () => {
  const f = await setup()
  try {
    value(await f.worker.request('private.preflight', undefined, caller))
    const { id } = value(await f.provision(201))
    await f.start(id)
    await f.pollError(201, 'transport_failed')
    await f.push(201, [message(8, 9, 'after read failure')])
    await f.waitFor(() => f.outbound.length === 1)
    await f.pollError(201, 'poll_conflict')
    await new Promise((resolve) => setTimeout(resolve, 10))
    assert.equal((await f.state()).bindings[0].state, 'blocked')
    assert.equal((await f.state()).bindings[0].lastCode, 'poll_conflict')
    assert.equal(f.outbound.length, 1)
  } finally { await f.close() }
})

test('loss of the original secret fences further delivery and a replacement cannot inherit the old owner', async () => {
  const f = await setup()
  try {
    value(await f.worker.request('private.preflight', undefined, caller))
    const { id } = value(await f.provision(201))
    await f.start(id)
    await f.push(201, [message(8, 9, 'first')])
    await f.waitFor(() => f.outbound.length === 1)
    f.host.respond('secrets.get', { value: null })
    await f.push(201, [message(9, 10, 'second')])
    await new Promise((resolve) => setTimeout(resolve, 10))
    assert.equal(f.outbound.length, 1)
    assert.equal(f.prompts(), 1)
    value(await f.worker.request('private.revoke', { id }, caller))
    assert.deepEqual((await f.state()).bindings, [])
  } finally { await f.close() }
})

test('restart preserves stopped bindings only, with a fresh drain and new chat', async () => {
  const a = await setup()
  let id = ''
  let store: Parameters<typeof mockHost>[0]
  try {
    value(await a.worker.request('private.preflight', undefined, caller))
    id = value(await a.provision(201)).id
    await a.start(id)
    await a.push(201, [message(42, 77, 'first instance')])
    await a.waitFor(() => a.outbound.length === 1)
    const current = a.host.data()
    store = { storage: current.storage, secrets: current.secrets } as Parameters<typeof mockHost>[0]
  } finally { await a.close() }
  const b = await setup({ store })
  try {
    assert.equal((await b.state()).bindings[0].state, 'stopped')
    assert.equal((await b.state()).bindings[0].hasSession, false)
    assert.equal(b.validations(), 0)
    assert.equal(b.pollOffsets.length, 0)
    value(await b.worker.request('private.preflight', undefined, caller))
    b.backlog.set('201', [[message(42, 77, 'stopped history')]])
    await b.start(id)
    await b.push(201, [message(43, 78, 'new instance')])
    await b.waitFor(() => b.outbound.length === 1)
    assert.equal(b.pollOffsets[0].offset, undefined)
    assert.equal(b.outbound[0].text, 'Reply new instance')
    assert.equal(b.launches(), 1)
  } finally { await b.close() }
})

test('failed secret removal locks the slot, and a local retry removes only that slot', async () => {
  const f = await setup()
  try {
    value(await f.worker.request('private.preflight', undefined, caller))
    const { id } = value(await f.provision(201))
    value(await f.provision(202))
    let failDeletion = true
    f.host.respond('secrets.delete', () => {
      if (failDeletion) throw Error('synthetic private refusal')
      return { ok: true }
    })
    assert.deepEqual(await f.worker.request('private.revoke', { id }, caller), { ok: false, code: 'storage_failed' })
    const locked = (await f.state()).bindings.find((binding) => binding.id === id)
    assert.equal(locked?.state, 'blocked')
    assert.equal((await f.worker.request('private.review', { id }, caller)).ok, false)
    failDeletion = false
    f.host.respond('secrets.get', { value: null })
    value(await f.worker.request('private.revoke', { id }, caller))
    assert.equal((await f.state()).bindings.length, 1)
    assert.equal(f.host.calls.filter((call) => call.method === 'secrets.delete').length, 2)
  } finally { await f.close() }
})

test('a failed secret read fences the generation before a manual text can leave', async () => {
  const f = await setup()
  try {
    value(await f.worker.request('private.preflight', undefined, caller))
    const { id } = value(await f.provision(201))
    await f.start(id)
    await f.push(201, [message(8, 9, 'owner turn')])
    await f.waitFor(() => f.outbound.length === 1)
    const revision = (await f.state()).bindings[0].revision
    const saved = Object.values(f.host.data().secrets)[0]
    f.host.respond('secrets.get', () => { throw Error('synthetic lookup failure') })
    assert.equal((await f.worker.request('private.sendText', { id, revision, text: 'manual' }, caller)).ok, false)
    assert.equal((await f.state()).bindings[0].state, 'blocked')
    f.host.respond('secrets.get', { value: saved })
    assert.equal((await f.worker.request('private.sendText', { id, revision, text: 'retry' }, caller)).ok, false)
    assert.equal(f.outbound.length, 1)
  } finally { await f.close() }
})

test('reloaded slots with different owners require cleanup before any binding can start', async () => {
  const seed = await setup()
  let ids: string[]
  let storage: ReturnType<typeof seed.host.data>['storage']
  let secrets: ReturnType<typeof seed.host.data>['secrets']
  try {
    value(await seed.worker.request('private.preflight', undefined, caller))
    ids = [value(await seed.provision(201)).id, value(await seed.provision(202)).id]
    const saved = seed.host.data()
    storage = saved.storage
    secrets = saved.secrets
  } finally { await seed.close() }
  const changedKey = SECRET_PREFIX + ids[1]
  secrets[changedKey] = JSON.stringify({ ...JSON.parse(String(secrets[changedKey])), ownerId: '71' })
  const f = await setup({ store: { storage, secrets } as Parameters<typeof mockHost>[0] })
  try {
    assert.equal(f.host.calls.filter((call) => call.method === 'secrets.get').length, 0)
    for (const id of ids) {
      value(await f.worker.request('private.preflight', undefined, caller))
      assert.equal((await f.worker.request('private.review', { id }, caller)).ok, false)
    }
    assert.equal(f.validations(), 0)
    assert.equal(f.pollOffsets.length, 0)
    value(await f.worker.request('private.revoke', { id: ids[1] }, caller))
    value(await f.worker.request('private.preflight', undefined, caller))
    await f.start(ids[0])
    await f.push(201, [message(6, 11, 'Allowed owner')])
    await f.waitFor(() => f.outbound.length === 1)
    assert.equal(f.outbound[0].owner, owner)
  } finally { await f.close() }
})

test('a review ticket and an in-flight turn both require current credentials for every ready slot', async () => {
  const f = await setup()
  try {
    value(await f.worker.request('private.preflight', undefined, caller))
    const { id } = value(await f.provision(201))
    const sibling = value(await f.provision(202)).id
    const stored = f.host.data().secrets
    const review = value(await f.worker.request('private.review', { id }, caller))
    const key = SECRET_PREFIX + sibling
    const different = JSON.stringify({ ...JSON.parse(String(stored[key])), ownerId: '71' })
    const custom = (bad: boolean) => f.host.respond('secrets.get', ({ key: requested }: { key: string }) => ({
      value: bad && requested === key ? different : stored[String(requested)] ?? null
    }))
    custom(true)
    assert.equal((await f.worker.request('private.start', { id, ticket: review.ticket, ownerId: owner }, caller)).ok, false)
    assert.equal(f.pollOffsets.length, 0)
    custom(false)
    value(await f.worker.request('private.preflight', undefined, caller))
    await f.start(id)
    f.beforeInput(() => { custom(true) })
    await f.push(201, [message(8, 12, 'Pending owner check')])
    await f.waitFor(() => f.retired.size === 1)
    assert.equal(f.prompts(), 0)
    assert.equal(f.outbound.length, 0)
    assert.equal((await f.state()).bindings[0].verified, false)
    value(await f.worker.request('private.stopAll', undefined, caller))
  } finally { await f.close() }
})

test('a pending poll retains the unqueued suffix when manual requests fill the queue', async () => {
  const f = await setup()
  const first = f.hold()
  try {
    value(await f.worker.request('private.preflight', undefined, caller))
    const { id } = value(await f.provision(201))
    await f.start(id)
    await f.push(201, [message(8, 8, 'First')])
    await f.waitFor(() => f.prompts() === 1 && f.pollOffsets.some((row) => row.offset === 9))
    const revision = (await f.state()).bindings[0].revision
    const manual = [1, 2, 3].map((number) =>
      f.worker.request('private.sendText', { id, revision, text: 'Manual ' + number }, caller))
    await f.waitState((snapshot) => snapshot.bindings[0].pendingCount === 4)
    const entries = Array.from({ length: 8 }, (_, index) => message(index + 9, index + 9, 'Turn ' + index))
    await f.push(201, entries)
    await f.waitState((snapshot) => snapshot.bindings[0].pendingCount === 9)
    first.resolve()
    for (const results of await Promise.all(manual)) value(results)
    await f.waitFor(() => f.pollOffsets.some((row) => row.offset === 14))
    await f.push(201, entries.slice(5))
    await f.waitFor(() => f.outbound.length === 12)
    assert.deepEqual(f.outbound.filter((entry) => entry.replyTo).map((entry) => entry.replyTo), [8, 9, 10, 11, 12, 13, 14, 15, 16])
    assert.equal(f.prompts(), 9)
  } finally {
    first.resolve()
    await f.close()
  }
})

test('malformed poll batches reject the whole page with bounded retries and an unchanged cursor', async () => {
  const f = await setup()
  try {
    value(await f.worker.request('private.preflight', undefined, caller))
    const { id } = value(await f.provision(201))
    await f.start(id)
    await f.push(201, [message(8, 8, 'First')])
    await f.waitFor(() => f.outbound.length === 1)
    for (let attempt = 0; attempt < 5; attempt++) {
      await f.push(201, [message(9, 9, 'Uncertain page'), { update_id: 'unavailable' }])
    }
    await f.waitState((snapshot) => snapshot.bindings[0].state === 'blocked')
    assert.deepEqual(f.pollOffsets.filter((row) => row.offset !== undefined).map((row) => row.offset), [9, 9, 9, 9, 9])
    assert.equal(f.prompts(), 1)
    assert.equal(f.outbound.length, 1)
  } finally { await f.close() }
})

test('a late empty drain page and wall time advancing while the monotonic clock pauses cannot admit input', async () => {
  for (const drain of [true, false]) {
    const f = await setup()
    try {
      value(await f.worker.request('private.preflight', undefined, caller))
      const { id } = value(await f.provision(201))
      if (drain) f.beforeDrain(() => f.advance(61))
      await f.start(id)
      if (!drain) await f.push(201, [message(8, 9, 'Elapsed')], tick + 91, 0)
      const row = (await f.waitState((snapshot) => snapshot.bindings[0].state === 'blocked')).bindings[0]
      assert.equal(row.lastCode, drain ? 'backlog_limit' : 'review_required')
      if (drain) assert.equal(f.pollOffsets.some((entry) => entry.timeout === 25), false)
      assert.equal(f.prompts(), 0)
      assert.equal(f.outbound.length, 0)
    } finally { await f.close() }
  }
})

test('continuous backlog stops at the drain page limit before receiving live messages', async () => {
  const f = await setup()
  try {
    value(await f.worker.request('private.preflight', undefined, caller))
    const { id } = value(await f.provision(201))
    f.backlog.set('201', Array.from({ length: 31 }, (_, index) => [message(index + 1, index + 1, 'Unread')]))
    await f.start(id)
    const blocked = await f.waitState((snapshot) => snapshot.bindings[0].state === 'blocked')
    assert.equal(blocked.bindings[0].lastCode, 'backlog_limit')
    assert.equal(f.pollOffsets.length, 30)
    assert.ok(f.pollOffsets.every((entry) => entry.timeout === 0))
    assert.equal(f.prompts(), 0)
    assert.equal(f.outbound.length, 0)
  } finally { await f.close() }
})

test('loss of proof after a committed input retires the session even if the error projects as invalid input', async () => {
  const f = await setup()
  try {
    value(await f.worker.request('private.preflight', undefined, caller))
    const { id } = value(await f.provision(201))
    await f.start(id)
    f.afterInput(() => { throw new BridgeError('invalid_input') })
    await f.push(201, [message(8, 9, 'Accepted once')])
    await f.waitFor(() => f.retired.size === 1)
    assert.equal(f.prompts(), 1)
    assert.equal(f.outbound.length, 0)
    assert.equal((await f.state()).bindings[0].lastCode, 'new_chat_required')
    f.afterInput(() => {})
    const polls = f.pollOffsets.length
    await f.start(id)
    await f.waitFor(() => f.pollOffsets.slice(polls).some((row) => row.timeout === 25))
    await f.push(201, [message(9, 10, 'A different turn', tick + 2)], tick + 2)
    await f.waitFor(() => f.outbound.length === 1)
    assert.equal(f.launches(), 2)
    assert.equal(f.outbound[0].text, 'Reply A different turn')
  } finally { await f.close() }
})

test('identity refusal retires help, manual, direct, sync and document delivery paths', async () => {
  for (const operation of ['help', 'manual', 'reply', 'sync', 'document']) {
    const home = await realpath(await mkdtemp(join(tmpdir(), 'delivery-fixture-')))
    const f = await setup({ home })
    try {
      await mkdir(join(home, '.telegram-private-outbox'), { mode: 0o700 })
      await writeFile(join(home, '.telegram-private-outbox', 'sample.bin'), 'fixture')
      value(await f.worker.request('private.preflight', undefined, caller))
      const { id } = value(await f.provision(201))
      await f.start(id)
      await f.push(201, [message(8, 9, 'First')])
      await f.waitFor(() => f.outbound.length === 1)
      const request = async () => ({ id, revision: (await f.state()).bindings[0].revision })
      const refused = operation === 'sync' ? 'poll_conflict' : 'review_required'
      f.refuseDelivery(refused)
      if (operation === 'help' || operation === 'reply') {
        await f.push(201, [message(9, 10, operation === 'help' ? '/help' : 'Second')])
      } else if (operation === 'manual') {
        assert.equal((await f.worker.request('private.sendText', { ...await request(), text: 'Manual' }, caller)).ok, false)
      } else if (operation === 'sync') {
        value(await f.worker.request('private.setSync', { ...await request(), on: true }, caller))
        value(await f.worker.request('private.syncNow', await request(), caller))
        f.pages.get('bot-sample-201')!.entries.push({ kind: 'message', role: 'user', text: 'Local question' },
          { kind: 'message', role: 'assistant', text: 'Local reply' })
        assert.equal((await f.worker.request('private.syncNow', await request(), caller)).ok, false)
      } else {
        value(await f.worker.request('private.setUpload', { ...await request(), on: true }, caller))
        const preview = value(await f.worker.request('private.prepareFile', { ...await request(), name: 'sample.bin' }, caller))
        assert.equal((await f.worker.request('private.confirmFile', { ticket: preview.ticket }, caller)).ok, false)
      }
      await f.waitFor(() => f.retired.size === 1)
      assert.deepEqual(f.refused, [operation === 'document' ? 'document' : 'text'])
      assert.equal((await f.state()).bindings[0].lastCode, refused)
      const prompts = f.prompts()
      if (f.hasPending(201)) await f.push(201, [message(10, 11, 'After refusal')])
      assert.equal(f.prompts(), prompts)
      assert.equal(f.outbound.length, 1)
      assert.equal(f.files.length, 0)
    } finally {
      await f.close()
      await rm(home, { recursive: true, force: true })
    }
  }
})

test('a delayed refusal from a stopped delivery does not retire its replacement', async () => {
  const f = await setup()
  try {
    value(await f.worker.request('private.preflight', undefined, caller))
    const { id } = value(await f.provision(201))
    await f.start(id)
    await f.push(201, [message(8, 9, 'First')])
    await f.waitFor(() => f.outbound.length === 1)
    const held = f.holdText()
    const revision = (await f.state()).bindings[0].revision
    const delivery = f.worker.request('private.sendText', { id, revision, text: 'Old manual message' }, caller)
    await f.waitFor(held.started)
    value(await f.worker.request('private.stop', { id }, caller))
    const polls = f.pollOffsets.length
    await f.start(id)
    await f.waitFor(() => f.pollOffsets.slice(polls).some((row) => row.timeout === 25))
    await f.push(201, [message(9, 10, 'New run', tick + 2)], tick + 2)
    await f.waitFor(() => f.outbound.length === 2)
    held.reject(new BridgeError('review_required'))
    assert.equal((await delivery).ok, false)
    assert.equal((await f.state()).bindings[0].verified, true)
    assert.equal(f.retired.size, 1)
  } finally { await f.close() }
})

test('new-chat reset rejects the old result and starts a fresh dedicated session', async () => {
  const f = await setup()
  try {
    value(await f.worker.request('private.preflight', undefined, caller))
    const { id } = value(await f.provision(201))
    await f.start(id)
    const held = f.hold()
    await f.push(201, [message(8, 9, 'Old turn')])
    await f.waitFor(() => f.prompts() === 1)
    const revision = (await f.state()).bindings[0].revision
    const polls = f.pollOffsets.length
    value(await f.worker.request('private.resetChat', { id, revision }, caller))
    await f.waitFor(() => f.pollOffsets.slice(polls).some((row) => row.timeout === 25))
    held.resolve()
    assert.equal(f.retired.size, 1)
    await f.push(201, [message(9, 10, 'Fresh turn', tick + 2)], tick + 2)
    await f.waitFor(() => f.outbound.length === 1)
    assert.equal(f.outbound[0].text, 'Reply Fresh turn')
    assert.equal(f.launches(), 2)
  } finally { await f.close() }
})

test('an internal random turn identifier cannot leave through a direct or mirrored reply', async () => {
  const f = await setup()
  try {
    value(await f.worker.request('private.preflight', undefined, caller))
    const { id } = value(await f.provision(201))
    await f.start(id)
    f.replyFor((_text, nonce) => 'Identifier ' + nonce.toUpperCase())
    await f.push(201, [message(8, 9, 'Same question')])
    await f.waitFor(() => f.turnNonces.length === 1)
    f.replyFor(() => '普通回复（https://example.invalid/guide）')
    await f.push(201, [message(9, 10, 'Same question')])
    await f.waitFor(() => f.outbound.length === 1)
    assert.equal(f.outbound[0].replyTo, 10)
    assert.equal(new Set(f.turnNonces).size, 2)
    const request = async () => ({ id, revision: (await f.state()).bindings[0].revision })
    value(await f.worker.request('private.setSync', { ...await request(), on: true }, caller))
    value(await f.worker.request('private.setMirror', { ...await request(), on: true }, caller))
    value(await f.worker.request('private.syncNow', await request(), caller))
    const page = f.pages.get('bot-sample-201')!
    page.entries.push({ kind: 'message', role: 'user', text: 'Local question' },
      { kind: 'message', role: 'assistant', text: 'Identifier ' + f.turnNonces[0] })
    assert.equal((await f.worker.request('private.syncNow', await request(), caller)).ok, false)
    assert.equal(f.outbound.length, 1)
    page.entries.push({ kind: 'message', role: 'user', text: 'Another question' },
      { kind: 'message', role: 'assistant', text: 'Ordinary reply' })
    value(await f.worker.request('private.syncNow', await request(), caller))
    assert.equal(f.outbound.length, 3)
  } finally { await f.close() }
})

test('fifty complete turns preserve the last reply and gate the next question until reset', async () => {
  const f = await setup()
  try {
    value(await f.worker.request('private.preflight', undefined, caller))
    const { id } = value(await f.provision(201))
    await f.start(id)
    for (let turn = 1; turn <= 50; turn++) {
      await f.push(201, [message(turn, turn, 'Question ' + turn)])
      await f.waitFor(() => f.outbound.length === turn)
      if ([44, 45, 49, 50].includes(turn)) {
        const binding = (await f.state()).bindings[0]
        assert.equal(binding.chatWindow, turn === 44 ? 'normal' : turn === 50 ? 'full' : 'near')
        assert.equal(binding.verified, true)
      }
    }
    const reads = f.pageReads()
    await f.push(201, [message(51, 51, 'Blocked question')])
    await f.waitFor(() => f.pageReads() > reads)
    await f.waitState(({ bindings }) => bindings[0].pendingCount === 0)
    assert.equal(f.prompts(), 50)
    assert.equal(f.outbound.length, 50)
    assert.equal(f.outbound.at(-1)?.replyTo, 50)
    assert.equal(f.launches(), 1)
    const revision = (await f.state()).bindings[0].revision
    const polls = f.pollOffsets.length
    value(await f.worker.request('private.resetChat', { id, revision }, caller))
    await f.waitFor(() => f.pollOffsets.slice(polls).some((row) => row.timeout === 25))
    assert.equal((await f.state()).bindings[0].chatWindow, 'normal')
    await f.push(201, [message(52, 52, 'Fresh question', tick + 2)], tick + 2)
    await f.waitFor(() => f.outbound.length === 51)
    assert.equal(f.outbound.at(-1)?.text, 'Reply Fresh question')
    assert.equal(f.launches(), 2)
    value(await f.worker.request('private.stop', { id }, caller))
    assert.equal((await f.state()).bindings[0].chatWindow, 'normal')
  } finally { await f.close() }
})

test('tool entries count toward the same window and 99 entries prevent a handoff', async () => {
  const f = await setup()
  try {
    value(await f.worker.request('private.preflight', undefined, caller))
    const { id } = value(await f.provision(201))
    await f.start(id)
    f.addTool()
    await f.push(201, [message(1, 1, 'Tool turn')])
    await f.waitFor(() => f.outbound.length === 1)
    const page = f.pages.get('bot-sample-201')!
    assert.equal(page.entries.length, 3)
    const localTool = { kind: 'tool', name: 'sample', state: 'completed' } as const
    page.entries.push(...Array.from({ length: 93 }, () => localTool))
    await f.push(201, [message(2, 2, 'Fits with a tool')])
    await f.waitFor(() => f.outbound.length === 2)
    assert.equal(f.pages.get('bot-sample-201')!.entries.length, 99)
    assert.equal((await f.state()).bindings[0].chatWindow, 'full')
    const reads = f.pageReads()
    await f.push(201, [message(3, 3, 'Cannot fit')])
    await f.waitFor(() => f.pageReads() > reads)
    await f.waitState(({ bindings }) => bindings[0].pendingCount === 0)
    assert.equal(f.prompts(), 2)
    assert.equal(f.outbound.length, 2)
  } finally { await f.close() }
})

test('manual and automatic sync bursts share one queued or in-flight read', async () => {
  const f = await setup({ holdSyncTimers: true })
  try {
    value(await f.worker.request('private.preflight', undefined, caller))
    const { id } = value(await f.provision(201))
    await f.start(id)
    await f.push(201, [message(1, 1, 'First turn')])
    await f.waitFor(() => f.outbound.length === 1)
    const run = async () => ({ id, revision: (await f.state()).bindings[0].revision })
    value(await f.worker.request('private.setSync', { ...await run(), on: true }, caller))
    f.fireSync(0)
    await f.waitFor(() => f.pendingSync(15000) === 1)
    for (const origin of ['manual', 'manual with timer', 'timer']) {
      const page = f.pages.get('bot-sample-201')!
      page.entries.push({ kind: 'message', role: 'user', text: 'Local question' },
        { kind: 'message', role: 'assistant', text: 'Local answer ' + origin })
      const request = await run()
      const sync = () => f.worker.request('private.syncNow', request, caller)
      const reads = f.pageReads()
      const sent = f.outbound.length
      const hold = f.holdPage()
      try {
        const asks = origin === 'timer' ? [] : [sync()]
        if (origin === 'timer') f.fireSync(15000)
        await f.waitFor(() => f.pageReads() === reads + 1)
        asks.push(sync(), sync(), sync())
        if (origin === 'manual with timer') f.fireSync(15000)
        assert.equal((await f.worker.request('private.syncNow', request, { panel: 'fixture-panel' })).ok, false)
        assert.equal((await f.state()).bindings[0].pendingCount, 1)
        assert.equal(f.pendingSync(15000), origin === 'manual' ? 1 : 0)
        hold.resolve()
        for (const result of await Promise.all(asks)) value(result)
        await f.waitFor(() => f.pendingSync(15000) === 1)
        assert.equal(f.pageReads(), reads + 1)
        assert.equal(f.outbound.length, sent + 1)
        assert.equal(f.outbound.at(-1)?.text, 'Local answer ' + origin)
      } finally { hold.resolve() }
    }
    const reads = f.pageReads()
    f.fireSync(15000)
    await f.waitFor(() => f.pendingSync(15000) === 1)
    assert.equal(f.pageReads(), reads + 1)
    assert.equal(f.outbound.length, 4)
  } finally { await f.close() }
})

test('revoked or failed sync completes without reviving its lease or starving direct replies', async () => {
  const f = await setup({ holdSyncTimers: true })
  try {
    value(await f.worker.request('private.preflight', undefined, caller))
    const { id } = value(await f.provision(201))
    await f.start(id)
    await f.push(201, [message(1, 1, 'First turn')])
    await f.waitFor(() => f.outbound.length === 1)
    const run = async () => ({ id, revision: (await f.state()).bindings[0].revision })
    const toggle = async (on: boolean) => value(await f.worker.request('private.setSync', { ...await run(), on }, caller))
    await toggle(true)
    f.fireSync(0)
    await f.waitFor(() => f.pendingSync(15000) === 1)
    const original = await run()
    const oldRead = f.holdPage()
    const reads = f.pageReads()
    const waiting = f.worker.request('private.syncNow', original, caller)
    await f.waitFor(() => f.pageReads() === reads + 1)
    try {
      const previous = f.pages.get('bot-sample-201')!
      f.pages.set('bot-sample-201', { ...previous, entries: [...previous.entries,
        { kind: 'message', role: 'user', text: 'Before new authority' },
        { kind: 'message', role: 'assistant', text: 'Must not be sent' }] })
      await toggle(false)
      assert.deepEqual(await waiting, { ok: false, code: 'stopped' })
      assert.equal((await f.worker.request('private.syncNow', await run(), caller)).ok, false)
      await toggle(true)
      assert.equal((await f.worker.request('private.syncNow', original, caller)).ok, false)
      f.fireSync(0)
      await f.waitState(({ bindings }) => bindings[0].pendingCount === 2)
      await f.push(201, [message(2, 2, 'Queued direct turn')])
      await f.waitState(({ bindings }) => bindings[0].pendingCount === 3)
    } finally { oldRead.resolve() }
    await f.waitFor(() => f.outbound.length === 2)
    await f.waitState(({ bindings }) => bindings[0].pendingCount === 0)
    assert.equal(f.pageReads(), reads + 3)
    assert.equal(f.outbound.at(-1)?.replyTo, 2)
    assert.equal(f.pendingSync(15000), 1)
    const failure = f.holdPage()
    const failed = f.worker.request('private.syncNow', await run(), caller)
    await f.waitFor(() => f.pageReads() === reads + 4)
    f.fireSync(15000)
    const joined = f.worker.request('private.syncNow', await run(), caller)
    await f.state()
    failure.reject(new BridgeError('busy'))
    for (const result of await Promise.all([failed, joined])) assert.deepEqual(result, { ok: false, code: 'busy' })
    const page = f.pages.get('bot-sample-201')!
    page.entries.push({ kind: 'message', role: 'user', text: 'Later local question' },
      { kind: 'message', role: 'assistant', text: 'Later local answer' })
    value(await f.worker.request('private.syncNow', await run(), caller))
    assert.equal(f.pageReads(), reads + 5)
    assert.equal(f.outbound.at(-1)?.text, 'Later local answer')
    assert.equal(f.outbound.length, 3)
  } finally { await f.close() }
})

test('late manual sync requests share one catch-up behind already queued direct work', async () => {
  const f = await setup({ holdSyncTimers: true })
  try {
    value(await f.worker.request('private.preflight', undefined, caller))
    const { id } = value(await f.provision(201))
    await f.start(id)
    await f.push(201, [message(1, 1, 'First turn')])
    await f.waitFor(() => f.outbound.length === 1)
    const run = async () => ({ id, revision: (await f.state()).bindings[0].revision })
    value(await f.worker.request('private.setSync', { ...await run(), on: true }, caller))
    f.fireSync(0)
    await f.waitFor(() => f.pendingSync(15000) === 1)
    const prior = f.pages.get('bot-sample-201')!
    const append = (page: Page, text: string): Page => ({ state: 'done', entries: [...page.entries,
      { kind: 'message', role: 'user', text: 'Local question' }, { kind: 'message', role: 'assistant', text }] })
    const sampled = append(prior, 'First local answer')
    f.pages.set('bot-sample-201', sampled)
    const held = f.holdText()
    const calls = f.pageReads()
    try {
      f.fireSync(15000)
      await f.waitFor(held.started)
      f.pages.set('bot-sample-201', append(sampled, 'Later local answer'))
      const request = await run()
      const late = [1, 2, 3].map(() => f.worker.request('private.syncNow', request, caller))
      assert.equal((await f.state()).bindings[0].pendingCount, 1)
      await f.push(201, [message(2, 2, 'Direct while busy')])
      await f.waitState(({ bindings }) => bindings[0].pendingCount === 2)
      held.resolve()
      for (const result of await Promise.all(late)) value(result)
    } finally { held.resolve() }
    await f.waitState(({ bindings }) => bindings[0].pendingCount === 0)
    assert.equal(f.pageReads(), calls + 3)
    assert.deepEqual(f.outbound.map(({ text }) => text),
      ['Reply First turn', 'First local answer', 'Later local answer', 'Reply Direct while busy'])
    assert.equal(f.pendingSync(15000), 1)
  } finally { await f.close() }
})

test('sync flights remain separate across bindings and revocation only cancels its own flight', async () => {
  const f = await setup({ holdSyncTimers: true })
  try {
    value(await f.worker.request('private.preflight', undefined, caller))
    const { id: a } = value(await f.provision(201))
    const { id: b } = value(await f.provision(202))
    await f.start(a)
    await f.start(b)
    await f.push(201, [message(1, 1, 'First binding')])
    await f.push(202, [message(1, 1, 'Second binding')])
    await f.waitFor(() => f.outbound.length === 2)
    const run = async (id: string) => ({ id, revision: (await f.state()).bindings.find((binding) => binding.id === id)!.revision })
    for (const id of [a, b]) {
      value(await f.worker.request('private.setSync', { ...await run(id), on: true }, caller))
      value(await f.worker.request('private.syncNow', await run(id), caller))
    }
    const append = (bot: number, text: string) => f.pages.get('bot-sample-' + bot)!.entries.push(
      { kind: 'message', role: 'user', text: 'Local question' }, { kind: 'message', role: 'assistant', text })
    append(201, 'First binding local answer')
    append(202, 'Second binding local answer')
    const hold = f.holdPage()
    const reads = f.pageReads()
    const old = f.worker.request('private.syncNow', await run(a), caller)
    try {
      await f.waitFor(() => f.pageReads() === reads + 1)
      value(await f.worker.request('private.syncNow', await run(b), caller))
      assert.equal(f.pageReads(), reads + 2)
      assert.equal(f.outbound.at(-1)?.bot, '202')
      value(await f.worker.request('private.revoke', { id: a }, caller))
      assert.deepEqual(await old, { ok: false, code: 'stopped' })
    } finally { hold.resolve() }
    await f.push(202, [message(2, 2, 'Still active')])
    await f.waitFor(() => f.outbound.length === 4)
    assert.deepEqual(f.outbound.slice(2).map(({ bot, text }) => [bot, text]),
      [['202', 'Second binding local answer'], ['202', 'Reply Still active']])
  } finally { await f.close() }
})

test('cancelling a manual request leaves its peer authorized and a lone cancelled read cannot be reused', async () => {
  const syncSignals: AbortSignal[] = []
  const f = await setup({ holdSyncTimers: true, syncSignals })
  try {
    value(await f.worker.request('private.preflight', undefined, caller))
    const { id } = value(await f.provision(201))
    await f.start(id)
    await f.push(201, [message(1, 1, 'First turn')])
    await f.waitFor(() => f.outbound.length === 1)
    const run = async () => ({ id, revision: (await f.state()).bindings[0].revision })
    value(await f.worker.request('private.setSync', { ...await run(), on: true }, caller))
    f.fireSync(0)
    await f.waitFor(() => f.pendingSync(15000) === 1)
    const request = await run()
    const sync = () => f.worker.request('private.syncNow', request, caller)
    const insert = (text: string) => f.pages.get('bot-sample-201')!.entries.push(
      { kind: 'message', role: 'user', text: 'Local question' }, { kind: 'message', role: 'assistant', text })
    insert('Peer answer')
    const reads = f.pageReads()
    const first = f.holdPage()
    const stop = new AbortController()
    syncSignals.push(stop.signal)
    try {
      const one = sync()
      await f.waitFor(() => f.pageReads() === reads + 1)
      const peer = sync()
      await f.state()
      stop.abort()
      assert.deepEqual(await one, { ok: false, code: 'stopped' })
      first.resolve()
      value(await peer)
      assert.equal(f.pageReads(), reads + 1)
      assert.equal(f.outbound.at(-1)?.text, 'Peer answer')
    } finally { first.resolve() }

    insert('Answer for fresh caller')
    const second = f.holdPage()
    const alone = new AbortController()
    syncSignals.push(alone.signal)
    try {
      const obsolete = sync()
      await f.waitFor(() => f.pageReads() === reads + 2)
      alone.abort()
      assert.deepEqual(await obsolete, { ok: false, code: 'stopped' })
      assert.equal(f.outbound.length, 2)
      const fresh = sync()
      await f.waitState(({ bindings }) => bindings[0].pendingCount === 2)
      second.resolve()
      value(await fresh)
      assert.equal(f.pageReads(), reads + 3)
      assert.equal(f.outbound.at(-1)?.text, 'Answer for fresh caller')
      assert.equal(f.outbound.length, 3)
    } finally { second.resolve() }
  } finally { await f.close() }
})
