import { assert, mockHost, mount, mountWorker, test } from 'orca/testing'
import type { PluginRequestInput, PluginRequestOutput, PluginRequests } from 'orca'
import type { OrcaWorkerApi, PanelRequestContext } from 'orca/worker'
import { mkdir, mkdtemp, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { LocalOrca } from './orca-cli'
import type { CliDriver, DesktopAuthority } from './cli-transport'
import * as panel from './panel'
import { createWorker } from './worker'
import { BridgeError, fail, type Agent, type Snapshot } from './types'
import { INDEX_KEY, SECRET_PREFIX } from './private-state'
import type { TelegramApi, UpdatePage } from './telegram-api'

const bot = '离线 范例'
const botId = 'example-bot'
const folder = 'fixture'
const folderKey = 'folder:fixture'
const session = '00000000-0000-4000-8000-000000000021'
const owner = '321'
const token = '123:' + 'A'.repeat(25)
const tick = 1800000000

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((done) => { resolve = done })
  return { resolve, promise }
}

const otherBot = { bot: 'other-fixture', name: 'Other Fixture', folder: 'other', folderKey: 'folder:other' }
const otherToken = '456:' + 'B'.repeat(25)

async function fixture(agent: Agent, dual = false) {
  const home = await realpath(await mkdtemp(join(tmpdir(), 'provider-fixture-')))
  const path = join(home, '.orca', 'bots', folder)
  await mkdir(path, { recursive: true, mode: 0o700 })
  const otherPath = join(home, '.orca', 'bots', otherBot.folder)
  if (dual) await mkdir(otherPath, { recursive: true, mode: 0o700 })
  let current = { bot: botId, name: bot, folder, folderKey, agent }
  const counts = { target: 0, chats: 0, launch: 0, send: 0, getMe: 0, webhook: 0, outgoing: 0 }
  let initialized = false
  let online = true
  let metadataHold: ReturnType<typeof deferred<void>> | undefined
  let webhookHold: ReturnType<typeof deferred<void>> | undefined
  let outgoingHold: { entered: ReturnType<typeof deferred<void>>; release: ReturnType<typeof deferred<void>> } | undefined
  let memberPlan: Array<unknown[] | 'broken'> = []
  let afterPage: (() => void) | undefined
  let pending: ReturnType<typeof deferred<UpdatePage>> | undefined
  let entries: object[] = []
  const authority: DesktopAuthority = { home, uid: process.getuid(), dev: '1', ino: '2', desktopPid: 3,
    runtimeId: 'fixture-runtime', release: '1.4.308' }
  const cli: CliDriver = {
    async preflight() { online = true; return authority },
    async verify(_, __, guard) { guard(); if (!online) fail('review_required') },
    async invokeLocal(_, method, input, __, guard, permit) {
      guard()
      if (!online) fail('review_required')
      let value: unknown
      switch (method) {
        case 'target': {
          counts.target++
          if (metadataHold) {
            const hold = metadataHold
            metadataHold = undefined
            await hold.promise
          }
          const target = dual && [otherBot.bot, otherBot.name].includes(input.selector) ? { ...otherBot, agent } : current
          if (input.selector !== target.name && input.selector !== target.bot) fail('bot_selection')
          if (input.folder !== target.folder) fail('bot_folder')
          if (input.agent !== target.agent) fail('bot_provider')
          value = { ...target }
          break
        }
        case 'worktree': {
          const other = dual && input.folderKey === otherBot.folderKey
          const target = other ? otherBot : current
          if (input.name !== target.name || input.folder !== target.folder || input.folderKey !== target.folderKey)
            fail('bot_folder')
          value = { id: target.folderKey, path: other ? otherPath : path, hostId: 'local', environment: 'local', displayName: target.name, botOwned: true }
          break
        }
        case 'chats':
          counts.chats++
          if (input.bot !== current.bot || input.agent !== current.agent || input.name !== current.name) fail('rebind_required')
          {
            const planned = memberPlan.shift()
            if (planned === 'broken') fail('review_required')
            value = { bot: current.name, chats: planned ?? (initialized ? [{ id: session, home: false, closed: false }] : []) }
          }
          break
        case 'launch':
          assert.ok(permit)
          ;(await permit())()
          assert.equal(Object.hasOwn(input, 'text'), false)
          counts.launch++
          initialized = true
          value = { kind: 'structured', sessionId: session, worktreeId: folderKey }
          break
        case 'show':
          assert.equal(input.id, session)
          value = { kind: 'chat', orcaSessionId: session, places: [{ kind: 'chat', orcaSessionId: session,
            agent, worktreeId: folderKey, hostId: 'local' }] }
          break
        case 'read': {
          assert.equal(input.id, session)
          value = { orcaSessionId: session, agent, kind: 'chat', source: 'chat', limited: false,
            entries, state: entries.length ? 'done' : undefined }
          afterPage?.()
          break
        }
        case 'send':
          assert.ok(permit)
          ;(await permit())()
          counts.send++
          entries = [{ kind: 'message', role: 'user', text: input.text }, { kind: 'message', role: 'assistant', text: 'Confirmed' }]
          value = { status: 'accepted', receipt: { v: 1, kind: 'chat', orcaSessionId: session,
            requestId: 'fixture-request', delivery: 'admitted_submitted', chat: { sessionId: session, epoch: 'fixture-epoch' } } }
          break
        case 'wait':
          value = { orcaSessionId: session, requestId: 'fixture-request', status: 'done', outcome: 'success', turn: 'own' }
          break
        default: return assert.fail('unrecognized command')
      }
      guard()
      return { value, exit: 0 }
    }
  }
  const telegram: TelegramApi = {
    async getMe(credential, op) { (await op.before?.())?.(); counts.getMe++; return credential === otherToken ? '456' : '123' },
    async assertNoWebhook(_token, op) {
      (await op.before?.())?.()
      counts.webhook++
      if (webhookHold) await webhookHold.promise
      op.guard()
    },
    async poll(_token, params, op) {
      (await op.before?.())?.()
      if (!params.timeout) return { date: tick, updates: [] }
      pending = deferred<UpdatePage>()
      return pending.promise
    },
    async sendText(_, text, __, op) {
      (await op.before?.())?.()
      if (outgoingHold) {
        const hold = outgoingHold
        outgoingHold = undefined
        hold.entered.resolve()
        await hold.release.promise
        op.guard()
      }
      assert.equal(text, 'Confirmed')
      counts.outgoing++
    },
    async sendDocument() { assert.fail('no document authorized') }
  }
  const retired = new Set<string>()
  const orca = new LocalOrca(cli, retired, new Set())
  let clock = 0
  let wall = tick * 1000
  return {
    home, path, counts, orca, authority,
    deps: { telegram, orca, retired, now: () => clock, wall: () => wall, wait: async () => {} },
    metadataHold: () => { metadataHold = deferred<void>(); return metadataHold },
    holdWebhook: () => { webhookHold = deferred<void>(); return webhookHold },
    holdOutgoing: () => { outgoingHold = { entered: deferred<void>(), release: deferred<void>() }; return outgoingHold },
    memberPlan: (next: typeof memberPlan) => { memberPlan = next },
    drift: (changes: Partial<typeof current>) => { current = { ...current, ...changes } },
    setOnline: (next: boolean) => { online = next },
    advance: (ms: number) => { clock += ms; wall += ms },
    afterPage: (callback: () => void) => { afterPage = callback },
    replaceEntries: (replacement: object[]) => { entries = replacement },
    pollPending: () => pending !== undefined,
    async message() {
      await until(() => !!pending)
      pending!.resolve({ date: tick + 2, updates: [{ update_id: 1, message: {
        message_id: 1, date: tick + 1, from: { id: Number(owner), is_bot: false },
        chat: { id: Number(owner), type: 'private' }, text: 'Fixture question'
      } }] })
      pending = undefined
    },
    async close() { pending?.resolve({ date: tick, updates: [] }); await rm(home, { recursive: true, force: true }) }
  }
}

async function until(condition: () => boolean) {
  for (let turn = 0; turn < 160; turn++) {
    if (condition()) return
    await new Promise((done) => setTimeout(done, 2))
  }
  assert.fail('expected synthetic state')
}

const caller = { panel: 'telegram-private' }
const input = (agent: Agent, selector = bot, shortName = folder) => ({ bot: selector, folder: shortName, agent })

for (const language of ['en', 'zh'] as const) {
  const zh = language === 'zh'
  test('provider correction reaches the real Worker and one protected turn in ' + language, async () => {
    const agent = zh ? 'claude' : 'codex'
    const f = await fixture(agent)
    const workerHost = mockHost({ settings: { language } })
    const worker = await mountWorker(createWorker(f.deps), { host: workerHost })
    const call = <K extends keyof PluginRequests>(name: K) =>
      (body: PluginRequestInput<K>) => worker.request(name, body, caller)
    let stateCalls = 0
    const host = mockHost({ requests: {
      'private.state': () => worker.request('private.state', undefined,
        ++stateCalls === 1 ? { panel: 'unrelated-panel' } : caller),
      'private.preflight': () => worker.request('private.preflight', undefined, caller),
      'private.resolveBot': call('private.resolveBot'), 'private.bind': call('private.bind'),
      'private.discardSetup': call('private.discardSetup'),
      'private.review': call('private.review'), 'private.start': call('private.start')
    } })
    const view = await mount(panel, { host, panelId: caller.panel, locale: zh ? 'zh-CN' : 'en-US' })
    const from = (en: string, cn: string) => zh ? cn : en
    let posted = 0
    const relay = async () => {
      while (posted < worker.posts.length) {
        const post = worker.posts[posted++]
        assert.equal(post.event, 'private.changed')
        await view.post('private.changed', post.payload as Snapshot)
      }
    }
    try {
      const provider = { label: from('Native chat provider', '原生聊天提供方') }
      const check = { text: from('Check the Bot and folder', '核对 Bot 和目录') }
      const secret = { label: from('Telegram Bot token', 'Telegram Bot 令牌') }
      assert.equal(stateCalls, 1)
      assert.equal(view.find(provider), null)
      assert.deepEqual(await worker.request('private.preflight', undefined, { panel: 'unrelated-panel' }),
        { ok: false, code: 'denied' })
      await view.press({ text: from('Check Orca compatibility', '检查 Orca 兼容性') })
      await relay()
      assert.ok(stateCalls >= 2)
      assert.ok(view.find(check)?.props.disabled)
      await view.type({ label: from('Orca Bot name or ID', 'Orca Bot 名称或 ID') }, zh ? bot : botId)
      const directory = { label: from('Bot folder name', 'Bot 目录短名') }
      await view.type(directory, folder)
      await view.select(provider, zh ? 'codex' : 'claude')
      await view.press(check)
      assert.ok(view.find({ text: from('Select the Bot’s current provider, Claude or Codex.', '请选择该 Bot 当前使用的 Claude 或 Codex。') }))
      assert.equal(view.find(secret), null)
      await view.select(provider, agent)
      await view.type(directory, 'incorrect', { replace: true })
      await view.press(check)
      assert.ok(view.find({ text: from('Check this Bot’s folder name and local workspace ownership.', '请核对该 Bot 的实际目录短名和本机目录归属。') }))
      assert.equal(view.find(secret), null)
      assert.equal(f.counts.chats + f.counts.getMe + f.counts.launch, 0)
      await view.type(directory, folder, { replace: true })
      await view.press(check)
      assert.ok(view.find(secret))
      await view.type(secret, token)
      await view.type({ label: from('Your Telegram User ID', '本人 Telegram User ID') }, owner)
      assert.equal(JSON.stringify(view.tree()).includes(token), false)
      await view.press({ text: from('Verify and save binding', '验证并保存绑定') })
      await relay()
      const saved = await worker.request('private.state', undefined, caller)
      assert.ok(saved.ok)
      assert.equal(saved.value.bindings[0]?.state, 'stopped')
      const [{ id }] = saved.value.bindings
      await view.select({ label: from('Binding', '绑定') }, id)
      await view.press({ text: from('Review binding', '核对绑定') })
      await view.type({ label: from('Retype your Telegram User ID', '再次输入本人 Telegram User ID') }, owner)
      await view.press({ text: from('Start and skip unread updates', '启动并跳过未读更新') })
      await relay()
      assert.equal(f.counts.launch, 0)
      await f.message()
      await until(() => f.counts.outgoing === 1)
      assert.equal(f.counts.send, 1)
      assert.equal(f.counts.launch, 1)
      assert.equal(f.counts.getMe, 2)
      assert.equal(f.counts.webhook, 2)
      await relay()
      const beforeFailure = await worker.request('private.state', undefined, caller)
      assert.ok(beforeFailure.ok)
      f.setOnline(false)
      await view.press(check)
      await relay()
      assert.equal(view.find(check), null)
      await view.post('private.changed', beforeFailure.value)
      assert.equal(view.find(check), null)
      await view.press({ text: from('Check Orca compatibility', '检查 Orca 兼容性') })
      await relay()
      assert.ok(view.find(check)?.props.disabled)
      assert.equal(JSON.stringify(worker.posts).includes(token), false)
      assert.equal(JSON.stringify(workerHost.data().storage).includes(botId), false)
      assert.deepEqual(worker.logs, [])
      assert.deepEqual(view.errors, [])
    } finally {
      await view.unmount()
      await worker.deactivate()
      await f.close()
    }
  })
}

type SetupKind = 'selection' | 'review'
type StopSource = 'command' | 'other panel' | 'same panel' | 'single stop' | 'revoke'

async function controlFixture(language: 'en' | 'zh', kind: SetupKind, dual = false) {
  const zh = language === 'zh'
  const agent = zh ? 'claude' : 'codex'
  const f = await fixture(agent, dual)
  const id = '00000000-0000-4000-8000-000000000051'
  const seed = kind === 'review' || dual
  const workerHost = mockHost({ settings: { language },
    ...(seed ? {
      storage: { [INDEX_KEY]: { schema: 1, slots: [{ id, phase: 'ready' }] } },
      secrets: { [SECRET_PREFIX + id]: JSON.stringify({ schema: 1, id, token, ownerId: owner, tgBotId: '123',
        target: { bot: botId, name: bot, folder, folderKey, agent } }) }
    } : {}) })
  const base = createWorker(f.deps)
  const contextA: PanelRequestContext = { panel: { id: 'fixture-panel-a', surface: 'panel', contributionId: caller.panel },
    signal: new AbortController().signal }
  const contextB: PanelRequestContext = { panel: { ...contextA.panel, id: 'fixture-panel-b' }, signal: new AbortController().signal }
  const handlersB = new Map<keyof PluginRequests, (body: unknown) => unknown>()
  const activate = (api: OrcaWorkerApi) => {
    const handle = <K extends keyof PluginRequests>(name: K,
      handler: (body: PluginRequestInput<K>, ctx: PanelRequestContext) => PluginRequestOutput<K> | Promise<PluginRequestOutput<K>>) => {
      handlersB.set(name, (body) => handler(body as PluginRequestInput<K>, contextB))
      return api.panels.handle(name, (body, ctx) => handler(body, {
        ...contextA, panel: { ...contextA.panel, contributionId: ctx.panel.contributionId }
      }))
    }
    const panels = new Proxy({ ...api.panels }, { get(target, key, receiver) {
      return key === 'handle' ? handle : Reflect.get(target, key, receiver)
    } })
    return base.default({ ...api, panels })
  }
  const worker = await mountWorker({ ...base, default: activate }, { host: workerHost })
  const call = <K extends keyof PluginRequests>(name: K, body: PluginRequestInput<K>) => worker.request(name, body, caller)
  const other = async <K extends keyof PluginRequests>(name: K, body: PluginRequestInput<K>) => {
    const handler = handlersB.get(name)
    assert.ok(handler)
    return await handler(body) as PluginRequestOutput<K>
  }
  const held = deferred<void>()
  const tickets: string[] = []
  const discarded: string[] = []
  const cancelledFiles: string[] = []
  const submissions: Array<{ fieldsComplete: boolean }> = []
  let delayNext = false
  const issue = async <T,>(work: Promise<T>, getTicket: (value: T) => string | undefined) => {
    const hold = delayNext
    delayNext = false
    const reply = await work
    const key = getTicket(reply)
    if (key) tickets.push(key)
    if (hold) await held.promise
    return reply
  }
  const host = mockHost({ requests: {
    'private.state': () => call('private.state', undefined),
    'private.preflight': () => call('private.preflight', undefined),
    'private.stopAll': () => call('private.stopAll', undefined),
    'private.resolveBot': (body) => issue(call('private.resolveBot', body), (reply) => reply.ok ? reply.value.selection : undefined),
    'private.review': (body) => issue(call('private.review', body), (reply) => reply.ok ? reply.value.ticket : undefined),
    'private.discardSetup': (body) => { discarded.push(body.ticket); return call('private.discardSetup', body) },
    'private.bind': (body) => {
      submissions.push({ fieldsComplete: body.ownerId === owner && body.token === (dual && kind === 'selection' ? otherToken : token) })
      return call('private.bind', body)
    },
    'private.start': (body) => { submissions.push({ fieldsComplete: body.ownerId === owner }); return call('private.start', body) },
    'private.sendText': (body) => call('private.sendText', body),
    'private.prepareFile': (body) => issue(call('private.prepareFile', body), (reply) => reply.ok ? reply.value.ticket : undefined),
    'private.cancelFile': (body) => { cancelledFiles.push(body.ticket); return call('private.cancelFile', body) }
  } })
  const open = () => mount(panel, { host, panelId: caller.panel, locale: zh ? 'zh-CN' : 'en-US' })
  let view = await open()
  const check = { text: zh ? '检查 Orca 兼容性' : 'Check Orca compatibility' }
  const controls = kind === 'selection' ? {
    request: { text: zh ? '核对 Bot 和目录' : 'Check the Bot and folder' },
    field: { label: zh ? 'Telegram Bot 令牌' : 'Telegram Bot token' },
    submit: { text: zh ? '验证并保存绑定' : 'Verify and save binding' }
  } : {
    request: { text: zh ? '核对绑定' : 'Review binding' },
    field: { label: zh ? '再次输入本人 Telegram User ID' : 'Retype your Telegram User ID' },
    submit: { text: zh ? '启动并跳过未读更新' : 'Start and skip unread updates' }
  }
  const latest = () => {
    const event = worker.posts.at(-1)
    assert.equal(event?.event, 'private.changed')
    return event?.payload as Snapshot
  }
  const choose = async () => {
    if (kind === 'selection') {
      await view.type({ label: zh ? 'Orca Bot 名称或 ID' : 'Orca Bot name or ID' }, dual ? otherBot.bot : botId, { replace: true })
      await view.type({ label: zh ? 'Bot 目录短名' : 'Bot folder name' }, dual ? otherBot.folder : folder, { replace: true })
      await view.select({ label: zh ? '原生聊天提供方' : 'Native chat provider' }, agent)
    } else await view.select({ label: zh ? '绑定' : 'Binding' }, id)
  }
  const submitTicket = (key: string) => kind === 'selection'
    ? call('private.bind', { selection: key, ownerId: owner, token: dual ? otherToken : token })
    : call('private.start', { id, ticket: key, ownerId: owner })
  return {
    f, worker, workerHost, check, controls, id, tickets, discarded, cancelledFiles, submissions, call, other, latest, choose, submitTicket,
    get view() { return view },
    async ready() { await view.press(check); await view.post('private.changed', latest()); await choose() },
    holdNextReply() { delayNext = true },
    releaseReply() { held.resolve() },
    async openOther() {
      const starts: Array<PluginRequestOutput<'private.start'>> = []
      // The signed test runtime keeps its active bridge in the JS realm. Give B a separate realm.
      const threads = 'node:worker_threads'
      const { Worker } = await import(threads) as { Worker: new (source: string, options: {
        eval: true; workerData: object
      }) => {
        on(event: 'message', listener: (value: { kind: string; serial: number; name: keyof PluginRequests;
          body: PluginRequestInput<keyof PluginRequests>; error?: string }) => void): void
        on(event: 'error', listener: (error: Error) => void): void
        postMessage(value: object): void
        terminate(): Promise<number>
      } }
      const thread = new Worker(String.raw`
        const { parentPort, workerData } = require('node:worker_threads')
        const work = new Map()
        let serial = 0, view
        const request = (name) => (body) => new Promise((resolve) => {
          const key = ++serial
          work.set(key, resolve)
          parentPort.postMessage({ kind: 'request', serial: key, name, body })
        })
        parentPort.on('message', async (message) => {
          if (message.kind === 'reply') {
            work.get(message.serial)(message.value)
            work.delete(message.serial)
          } else {
            try {
              await view[message.method](...message.args)
              parentPort.postMessage({ kind: 'done', serial: message.serial })
            } catch (error) { parentPort.postMessage({ kind: 'done', serial: message.serial, error: error.message }) }
          }
        })
        import(workerData.register).then(() => Promise.all([import(workerData.testing), import(workerData.panel)]))
          .then(async ([{ mount, mockHost }, panel]) => {
          const methods = ['private.state', 'private.review', 'private.start', 'private.setUpload', 'private.stopAll']
          const host = mockHost({ requests: Object.fromEntries(methods.map((name) => [name, request(name)])) })
          view = await mount(panel, { host, panelId: 'telegram-private', locale: workerData.locale })
          parentPort.postMessage({ kind: 'done', serial: 0 })
        }).catch((error) => parentPort.postMessage({ kind: 'done', serial: 0, error: error.message }))
      `, { eval: true, workerData: { testing: import.meta.resolve('orca/testing'), panel: new URL('./panel.tsx', import.meta.url).href,
        register: new URL('./orca-test-register.mjs', import.meta.resolve('orca/testing')).href,
        locale: zh ? 'zh-CN' : 'en-US' } })
      const replies = new Map<number, { resolve: () => void; reject: (error: Error) => void }>()
      let serial = 0
      thread.on('message', (message) => {
        if (message.kind === 'request') {
          void other(message.name, message.body).then((result) => {
            if (message.name === 'private.start') starts.push(result as PluginRequestOutput<'private.start'>)
            thread.postMessage({ kind: 'reply', serial: message.serial, value: result })
          }, (error: Error) => {
            for (const reply of replies.values()) reply.reject(error)
          })
        } else {
          const reply = replies.get(message.serial)
          if (!reply) return
          replies.delete(message.serial)
          if (message.error) reply.reject(new Error(message.error))
          else reply.resolve()
        }
      })
      thread.on('error', (error) => { for (const reply of replies.values()) reply.reject(error) })
      try { await new Promise<void>((resolve, reject) => replies.set(0, { resolve, reject })) }
      catch (error) { await thread.terminate(); throw error }
      const operate = (method: string, ...args: unknown[]) => new Promise<void>((resolve, reject) => {
        const key = ++serial
        replies.set(key, { resolve, reject })
        thread.postMessage({ kind: 'view', serial: key, method, args })
      })
      return { starts, view: {
        select: (selector: { label: string }, value: string) => operate('select', selector, value),
        press: (selector: { text: string }) => operate('press', selector),
        type: (selector: { label: string }, value: string) => operate('type', selector, value),
        toggle: (selector: { label: string }) => operate('toggle', selector),
        post: (event: 'private.changed', snapshot: Snapshot) => operate('post', event, snapshot),
        async unmount() { try { await operate('unmount') } finally { await thread.terminate() } }
      } }
    },
    async fill() {
      if (kind === 'selection') {
        await view.type({ label: zh ? '本人 Telegram User ID' : 'Your Telegram User ID' }, owner)
      }
      await view.type(controls.field, kind === 'selection' ? dual ? otherToken : token : owner)
    },
    async stop(source: StopSource) {
      if (source === 'command') assert.equal(await worker.command('telegram-private.stop'), 'stopped')
      else if (source === 'other panel') assert.deepEqual(await other('private.stopAll', undefined), { ok: true, value: null })
      else if (source === 'same panel') {
        await view.press({ text: zh ? '全部停用' : 'Stop all' })
      } else assert.ok((await call(source === 'revoke' ? 'private.revoke' : 'private.stop', { id })).ok)
      return latest()
    },
    async remount() { await view.unmount(); view = await open() },
    async close() { held.resolve(); await view.unmount(); await worker.deactivate(); await f.close() }
  }
}

for (const language of ['en', 'zh'] as const) {
  for (const kind of ['selection', 'review'] as const) {
    for (const source of ['command', 'other panel', 'same panel'] as const) {
      for (const stage of source === 'same panel' ? ['visible'] : ['visible', 'held']) {
        test(`global setup revocation clears ${language} ${kind} from ${source} while ${stage}`, async () => {
          const c = await controlFixture(language, kind)
          let request: Promise<void> | undefined
          try {
            await c.ready()
            const before = c.latest()
            if (stage === 'held') c.holdNextReply()
            request = c.view.press(c.controls.request)
            await until(() => c.tickets.length === 1)
            if (stage === 'visible') {
              await request
              assert.ok(c.view.find(c.controls.field))
              await c.fill()
            } else assert.equal(c.view.find(c.controls.field), null)
            const oldButton = c.view.find(c.controls.submit)
            const old = c.tickets[0]
            const stopped = await c.stop(source)
            // Relay only the newer ordinary snapshot, as when the host coalesces changes.
            assert.ok((await c.call('private.setLanguage', { language })).ok)
            const coalesced = c.latest()
            const relayed = c.view.post('private.changed', coalesced)
            assert.deepEqual(await c.submitTicket(old), { ok: false, code: 'expired' })
            if (stage === 'held') {
              c.releaseReply()
              await request
            }
            await relayed
            const leftBehind = !!c.view.find(c.controls.field)
            const submitLeftBehind = !!c.view.find(c.controls.submit)
            const discardedOnRevocation = c.discarded.filter((key) => key === old).length
            if (submitLeftBehind) await c.view.press(c.controls.submit)
            else if (oldButton) await assert.rejects(c.view.press(oldButton), /element is no longer/)
            await c.view.settled()
            const initial = await c.call('private.state', undefined)
            assert.ok(initial.ok)
            assert.equal(initial.value.compatibility, 'ready')
            assert.deepEqual(initial.value.bindings.map((slot) => slot.state), kind === 'review' ? ['stopped'] : [])
            assert.deepEqual(c.f.counts, { target: 1, chats: 0, launch: 0, send: 0, getMe: 0, webhook: 0, outgoing: 0 })
            assert.equal(c.workerHost.callsOf('secrets.set').length, 0)
            assert.deepEqual({ leftBehind, submitLeftBehind, submissions: c.submissions, discardedOnRevocation },
              { leftBehind: false, submitLeftBehind: false, submissions: [], discardedOnRevocation: 1 })
            await c.view.press(c.controls.request)
            assert.ok(c.view.find(c.controls.field))
            assert.notEqual(c.tickets[1], old)
            await c.view.post('private.changed', stopped)
            await c.view.post('private.changed', before)
            await c.view.post('private.changed', coalesced)
            assert.ok(c.view.find(c.controls.field), 'older state must not clear the replacement ticket')
            assert.deepEqual(c.discarded, [old])
          } finally {
            c.releaseReply()
            await request
            await c.close()
          }
        })
      }
    }
  }
}

for (const language of ['en', 'zh'] as const) {
  for (const kind of ['selection', 'review'] as const) {
    test(`a delayed revoked ${language} ${kind} reply cannot overwrite a newer operation or remount`, async () => {
      const c = await controlFixture(language, kind)
      const pending: Promise<void>[] = []
      try {
        await c.ready()
        c.holdNextReply()
        pending.push(c.view.press(c.controls.request))
        await until(() => c.tickets.length === 1)
        const old = c.tickets[0]
        const revoked = await c.stop('other panel')
        pending.push(c.view.post('private.changed', revoked))
        await until(() => {
          const button = c.view.find(c.controls.request)
          return !!button && button.props.disabled !== true
        })
        pending.push(c.view.press(c.controls.request))
        await until(() => c.tickets.length === 2)
        c.releaseReply()
        await Promise.all(pending)
        assert.deepEqual(c.discarded, [old])
        assert.ok(c.view.find(c.controls.field))
        assert.deepEqual(c.submissions, [])
        const next = c.tickets[1]
        await c.remount()
        assert.equal(c.view.find(c.controls.field), null)
        assert.deepEqual(await c.submitTicket(next), { ok: false, code: 'expired' })
        await c.choose()
        await c.view.press(c.controls.request)
        assert.ok(c.view.find(c.controls.field))
        assert.equal(c.f.counts.getMe + c.f.counts.launch + c.f.counts.outgoing, 0)
      } finally {
        c.releaseReply()
        await Promise.allSettled(pending)
        await c.close()
      }
    })

    test(`ordinary state updates preserve a legitimate ${language} ${kind} submission`, async () => {
      const c = await controlFixture(language, kind)
      const held = c.f.holdWebhook()
      const pending: Promise<void>[] = []
      try {
        await c.ready()
        await c.view.press(c.controls.request)
        await c.fill()
        assert.ok((await c.call('private.setLanguage', { language })).ok)
        await c.view.post('private.changed', c.latest())
        assert.ok(c.view.find(c.controls.field))
        pending.push(c.view.press(c.controls.submit))
        await until(() => c.f.counts.webhook === 1)
        assert.ok((await c.call('private.setLanguage', { language })).ok)
        pending.push(c.view.post('private.changed', c.latest()))
        assert.deepEqual(c.discarded, [])
        held.resolve()
        await Promise.all(pending)
        const state = await c.call('private.state', undefined)
        assert.ok(state.ok)
        assert.equal(state.value.bindings.length, 1)
        assert.equal(c.workerHost.callsOf('secrets.set').length, kind === 'selection' ? 1 : 0)
        assert.deepEqual(c.submissions, [{ fieldsComplete: true }])
        assert.equal(c.f.counts.getMe, 1)
        assert.equal(c.f.counts.launch + c.f.counts.outgoing, 0)
        if (kind === 'review') await until(c.f.pollPending)
      } finally { held.resolve(); await Promise.allSettled(pending); await c.close() }
    })

    test(`a delayed notification preserves an already submitted ${language} ${kind} ticket issued after the stop`, async () => {
      const c = await controlFixture(language, kind)
      const held = c.f.holdWebhook()
      const pending: Promise<void>[] = []
      try {
        await c.ready()
        const stopped = await c.stop('other panel')
        await c.view.press(c.controls.request)
        await c.fill()
        pending.push(c.view.press(c.controls.submit))
        await until(() => c.f.counts.webhook === 1)
        pending.push(c.view.post('private.changed', stopped))
        await new Promise<void>((done) => setTimeout(done, 0))
        const discardedWhileAdmitted = c.discarded.length
        held.resolve()
        await Promise.all(pending)
        const state = await c.call('private.state', undefined)
        assert.ok(state.ok)
        assert.deepEqual({ discardedWhileAdmitted, bindings: state.value.bindings.length,
          newSecrets: c.workerHost.callsOf('secrets.set').length },
        { discardedWhileAdmitted: 0, bindings: 1, newSecrets: kind === 'selection' ? 1 : 0 })
        if (kind === 'review') await until(c.f.pollPending)
        assert.deepEqual(c.submissions, [{ fieldsComplete: true }])
        assert.equal(c.f.counts.getMe, 1)
        assert.equal(c.f.counts.launch + c.f.counts.send + c.f.counts.outgoing, 0)
      } finally { held.resolve(); await Promise.allSettled(pending); await c.close() }
    })
  }
}

for (const source of ['single stop', 'revoke'] as const) {
  test(`in-flight setup stays cancelled after ${source} and late completion`, async () => {
    const c = await controlFixture('en', 'review')
    const held = c.f.holdWebhook()
    const pending: Promise<void>[] = []
    try {
      await c.ready()
      await c.view.press(c.controls.request)
      await c.fill()
      pending.push(c.view.press(c.controls.submit))
      await until(() => c.f.counts.webhook === 1)
      pending.push(c.view.post('private.changed', await c.stop(source)))
      held.resolve()
      await Promise.all(pending)
      assert.equal(c.view.find(c.controls.field), null)
      assert.deepEqual(await c.submitTicket(c.tickets[0]), { ok: false, code: 'expired' })
      const state = await c.call('private.state', undefined)
      assert.ok(state.ok)
      assert.deepEqual(state.value.bindings.map((slot) => slot.state), source === 'revoke' ? [] : ['stopped'])
      assert.equal(c.f.counts.getMe, 1)
      assert.equal(c.f.counts.launch + c.f.counts.send + c.f.counts.outgoing, 0)
      assert.deepEqual(c.submissions, [{ fieldsComplete: true }])
      assert.equal(c.workerHost.callsOf('secrets.set').length, 0)
    } finally { held.resolve(); await Promise.allSettled(pending); await c.close() }
  })
}

test('a real poll update preserves an unrelated setup card', async () => {
  const c = await controlFixture('en', 'selection')
  try {
    await c.ready()
    await c.view.press(c.controls.request)
    const saved = await c.submitTicket(c.tickets[0])
    assert.ok(saved.ok && saved.value && 'id' in saved.value)
    const { id } = saved.value
    const reviewed = await c.call('private.review', { id })
    assert.ok(reviewed.ok)
    assert.ok((await c.call('private.start', { id, ticket: reviewed.value.ticket, ownerId: owner })).ok)
    await c.view.post('private.changed', c.latest())
    await c.view.press(c.controls.request)
    await c.fill()
    const startedAt = c.worker.posts.length
    await c.f.message()
    await until(() => c.f.counts.outgoing === 1)
    const updates = c.worker.posts.slice(startedAt)
    assert.ok(updates.length > 0)
    for (const event of updates) await c.view.post('private.changed', event.payload as Snapshot)
    assert.ok(c.view.find(c.controls.field))
    assert.ok(!c.discarded.includes(c.tickets[1]))
    assert.equal(c.f.counts.launch, 1)
    assert.equal(c.f.counts.send, 1)
    assert.equal(c.f.counts.outgoing, 1)
  } finally { await c.close() }
})

test('a stop for a different slot preserves the pending delivery of a healthy binding', async () => {
  const c = await controlFixture('en', 'selection')
  const pending: Promise<void>[] = []
  let release: (() => void) | undefined
  try {
    await c.ready()
    await c.view.press(c.controls.request)
    await c.fill()
    await c.view.press(c.controls.submit)
    const saved = await c.call('private.state', undefined)
    assert.ok(saved.ok && saved.value.bindings.length === 1)
    const [{ id }] = saved.value.bindings
    const reviewed = await c.call('private.review', { id })
    assert.ok(reviewed.ok)
    assert.ok((await c.call('private.start', { id, ticket: reviewed.value.ticket, ownerId: owner })).ok)
    await c.f.message()
    await until(() => c.f.counts.outgoing === 1)
    await c.view.post('private.changed', c.latest())
    await c.view.select({ label: 'Binding' }, id)
    const held = c.f.holdOutgoing()
    release = () => held.release.resolve()
    await c.view.type({ label: 'Private text' }, 'Confirmed')
    const send = { text: 'Send to verified recipient' }
    pending.push(c.view.press(send))
    await Promise.race([held.entered.promise, pending[0].then(() => assert.fail('delivery did not reach the fake endpoint'))])
    assert.notEqual(id, c.id)
    pending.push(c.view.post('private.changed', await c.stop('single stop')))
    await new Promise<void>((done) => setTimeout(done, 0))
    assert.equal(c.view.find(send)?.props.disabled, true)
    assert.equal(c.f.counts.outgoing, 1)
    release()
    await Promise.all(pending)
    assert.equal(c.f.counts.outgoing, 2)
  } finally { release?.(); await Promise.allSettled(pending); await c.close() }
})

for (const kind of ['selection', 'review'] as const) {
  test(`revocation cancels the original ${kind} timer without clearing its replacement`, async () => {
    const c = await controlFixture('en', kind)
    const realSet = setTimeout
    const realClear = clearTimeout
    const timers: Array<{ handle: ReturnType<typeof setTimeout>; fire: () => void }> = []
    const cleared: Array<ReturnType<typeof setTimeout> | undefined> = []
    globalThis.setTimeout = (callback, delay) => {
      const handle = realSet(callback, delay)
      if (delay !== undefined && delay > 59000 && delay <= 60000 && typeof callback === 'function')
        timers.push({ handle, fire: () => callback() })
      return handle
    }
    globalThis.clearTimeout = (handle) => { cleared.push(handle); realClear(handle) }
    try {
      await c.ready()
      await c.view.press(c.controls.request)
      assert.equal(timers.length, 2, 'worker and panel must have active timers')
      await c.view.post('private.changed', await c.stop('command'))
      assert.ok(cleared.includes(timers[0].handle) && cleared.includes(timers[1].handle))
      await c.view.press(c.controls.request)
      assert.equal(timers.length, 4)
      timers[1].fire()
      await c.view.settled()
      assert.ok(c.view.find(c.controls.field))
      assert.ok(!cleared.includes(timers[3].handle))
      assert.deepEqual(c.discarded, [c.tickets[0]])
    } finally {
      globalThis.setTimeout = realSet
      globalThis.clearTimeout = realClear
      await c.close()
      for (const timer of timers) realClear(timer.handle)
    }
  })
}

for (const language of ['en', 'zh'] as const) {
  test(`late setup cannot unlock a disconnected ${language} panel`, async () => {
    const kind = language === 'en' ? 'selection' : 'review'
    const c = await controlFixture(language, kind)
    const pending: Promise<void>[] = []
    try {
      await c.ready()
      const ready = c.latest()
      c.holdNextReply()
      pending.push(c.view.press(c.controls.request))
      await until(() => c.tickets.length === 1)
      pending.push(c.view.post('private.changed', await c.stop('command')))
      c.f.setOnline(false)
      const failed = kind === 'selection'
        ? await c.call('private.resolveBot', input('codex')) : await c.call('private.review', { id: c.id })
      assert.deepEqual(failed, { ok: false, code: 'review_required' })
      pending.push(c.view.post('private.changed', c.latest()))
      pending.push(c.view.post('private.changed', ready))
      c.releaseReply()
      await Promise.all(pending)
      assert.equal(c.view.find(c.controls.request), null)
      assert.equal(c.view.find(c.controls.field), null)
      assert.deepEqual(c.discarded, [c.tickets[0]])
      await c.ready()
      await c.view.press(c.controls.request)
      assert.ok(c.view.find(c.controls.field))
      assert.equal(c.f.counts.getMe + c.f.counts.launch + c.f.counts.outgoing, 0)
    } finally { c.releaseReply(); await Promise.allSettled(pending); await c.close() }
  })
}

for (const language of ['en', 'zh'] as const) {
  const agent = language === 'en' ? 'codex' : 'claude'
  const bindingLabel = { label: language === 'en' ? 'Binding' : '绑定' }
  for (const phase of ['visible', 'held'] as const) {
    test(`same-slot target loss retracts the ${language} ${phase} review`, async () => {
      const c = await controlFixture(language, 'review', true)
      const pending: Promise<void>[] = []
      let b: Awaited<ReturnType<typeof c.openOther>> | undefined
      const realSet = setTimeout
      const realClear = clearTimeout
      const timers: ReturnType<typeof setTimeout>[] = []
      const cleared = new Set<ReturnType<typeof setTimeout> | undefined>()
      try {
        await c.ready()
        b = await c.openOther()
        await b.view.select(bindingLabel, c.id)
        globalThis.setTimeout = (callback, delay) => {
          const handle = realSet(callback, delay)
          if (delay !== undefined && delay > 59000 && delay <= 60000) timers.push(handle)
          return handle
        }
        globalThis.clearTimeout = (handle) => { cleared.add(handle); realClear(handle) }
        if (phase === 'held') c.holdNextReply()
        pending.push(c.view.press(c.controls.request))
        await until(() => c.tickets.length === 1)
        const old = c.tickets[0]
        if (phase === 'visible') {
          await pending[0]
          await c.fill()
        }
        const originalTimers = timers.slice()
        assert.equal(originalTimers.length, phase === 'visible' ? 2 : 1)
        const oldButton = c.view.find(c.controls.submit)
        const otherSlot = await c.other('private.resolveBot', { bot: otherBot.bot, folder: otherBot.folder, agent })
        assert.ok(otherSlot.ok)
        await b.view.press(c.controls.request)
        await b.view.type(c.controls.field, owner)
        c.f.drift({ agent: agent === 'codex' ? 'claude' : 'codex' })
        await b.view.press(c.controls.submit)
        assert.deepEqual(b.starts, [{ ok: false, code: 'rebind_required' }])
        const blocked = c.latest()
        assert.equal(blocked.compatibility, 'ready')
        assert.equal(blocked.bindings[0].state, 'blocked')
        assert.equal(blocked.bindings[0].verified, false)
        assert.ok((await c.other('private.setLanguage', { language })).ok)
        pending.push(c.view.post('private.changed', c.latest()))
        assert.deepEqual(await c.submitTicket(old), { ok: false, code: 'expired' })
        c.releaseReply()
        await Promise.all(pending)
        const residual = !!c.view.find(c.controls.field)
        if (residual) await c.view.press(c.controls.submit)
        else if (oldButton) await assert.rejects(c.view.press(oldButton), /element is no longer/)
        assert.deepEqual({ residual, submissions: c.submissions, discarded: c.discarded.filter((key) => key === old).length },
          { residual: false, submissions: [], discarded: 1 })
        assert.ok(originalTimers.every((handle) => cleared.has(handle)))
        assert.equal(c.f.counts.getMe + c.f.counts.webhook + c.f.counts.launch + c.f.counts.send + c.f.counts.outgoing, 0)
        assert.equal(c.workerHost.callsOf('secrets.set').length, 0)
        c.f.drift({ agent })
        await c.view.press(c.controls.request)
        await c.view.post('private.changed', blocked)
        assert.ok(c.view.find(c.controls.field))
        assert.notEqual(c.tickets[1], old)
        const untouched = await c.other('private.bind', { selection: otherSlot.value.selection, ownerId: owner, token: otherToken })
        assert.ok(untouched.ok)
        assert.equal(c.f.counts.getMe, 1)
      } finally {
        globalThis.setTimeout = realSet
        globalThis.clearTimeout = realClear
        c.releaseReply()
        await Promise.allSettled(pending)
        await b?.view.unmount()
        await c.close()
      }
    })
  }

  for (const source of ['upload close', 'upload open', 'command', 'other panel'] as const) {
    for (const phase of source === 'upload open' ? ['submit'] : ['visible', 'submit']) {
      test(`${language} ${source} on a prior slot preserves the new binding during ${phase}`, async () => {
        const c = await controlFixture(language, 'selection', true)
        const pending: Promise<void>[] = []
        let release: (() => void) | undefined
        let b: Awaited<ReturnType<typeof c.openOther>> | undefined
        try {
          await c.ready()
          const x = await c.other('private.review', { id: c.id })
          assert.ok(x.ok)
          assert.ok((await c.other('private.start', { id: c.id, ticket: x.value.ticket, ownerId: owner })).ok)
          await c.f.message()
          await until(() => c.f.counts.outgoing === 1)
          await c.view.post('private.changed', c.latest())
          await c.view.select(bindingLabel, c.id)
          if (source !== 'command') {
            b = await c.openOther()
            await b.view.select(bindingLabel, c.id)
          }
          const fileField = { label: language === 'en' ? 'Outbox filename' : '发件箱文件名' }
          const upload = async (on: boolean) => {
            assert.ok(b)
            await b.view.post('private.changed', c.latest())
            await b.view.toggle({ label: language === 'en' ? 'Allow confirmed file sending' : '允许逐次确认的文件发送' })
            assert.equal(c.latest().bindings[0].upload, on)
            return c.latest()
          }
          if (source === 'upload close') await c.view.post('private.changed', await upload(true))
          if (source === 'other panel') await b?.view.press({ text: language === 'en' ? 'Stop all' : '全部停用' })
          const stopped = source === 'command' ? await c.stop(source) : source === 'other panel' ? c.latest() : undefined
          await c.view.press(c.controls.request)
          await c.fill()
          if (source === 'upload close') await c.view.type(fileField, 'fixture.txt')
          const hold = c.f.holdWebhook()
          release = () => hold.resolve()
          if (phase === 'submit') {
            pending.push(c.view.press(c.controls.submit))
            await until(() => c.f.counts.webhook === 2)
          }
          const update = stopped ?? await upload(source === 'upload open')
          pending.push(c.view.post('private.changed', update))
          if (phase === 'visible') {
            await pending[0]
            assert.ok(c.view.find(c.controls.field), 'unrelated card must remain during a run update')
            assert.ok(!c.discarded.includes(c.tickets[0]))
            release()
            await c.view.press(c.controls.submit)
          } else {
            await new Promise<void>((done) => setTimeout(done, 0))
            assert.ok(!c.discarded.includes(c.tickets[0]), 'an admitted binding must not be discarded during the update')
            release()
            await Promise.all(pending)
          }
          const final = await c.call('private.state', undefined)
          assert.ok(final.ok)
          assert.deepEqual(final.value.bindings.filter((slot) => slot.id !== c.id).map((slot) => slot.state), ['stopped'])
          assert.deepEqual(c.submissions, [{ fieldsComplete: true }])
          assert.equal(c.workerHost.callsOf('secrets.set').length, 1)
          assert.equal(c.f.counts.getMe, 2)
          assert.equal(c.f.counts.webhook, 2)
          assert.equal(c.f.counts.launch, 1)
          assert.equal(c.f.counts.send, 1)
          assert.equal(c.f.counts.outgoing, 1)
          if (source === 'upload close') assert.equal(c.view.find(fileField), null)
        } finally { release?.(); await Promise.allSettled(pending); await b?.view.unmount(); await c.close() }
      })
    }
  }

  for (const kind of ['selection', 'review'] as const) {
    test(`a second actual stop rejects the between-stops ${language} ${kind} reply only`, async () => {
      const c = await controlFixture(language, kind)
      const pending: Promise<void>[] = []
      try {
        await c.ready()
        const first = await c.stop('command')
        c.holdNextReply()
        pending.push(c.view.press(c.controls.request))
        await until(() => c.tickets.length === 1)
        const old = c.tickets[0]
        const second = await c.stop('other panel')
        pending.push(c.view.post('private.changed', second))
        pending.push(c.view.post('private.changed', first))
        assert.deepEqual(await c.submitTicket(old), { ok: false, code: 'expired' })
        await until(() => {
          const button = c.view.find(c.controls.request)
          return !!button && button.props.disabled !== true
        })
        pending.push(c.view.press(c.controls.request))
        await until(() => c.tickets.length === 2)
        c.releaseReply()
        await Promise.all(pending)
        assert.ok(c.view.find(c.controls.field))
        assert.deepEqual(c.discarded, [old])
        assert.equal(c.f.counts.getMe + c.f.counts.webhook + c.f.counts.launch + c.f.counts.outgoing, 0)
      } finally { c.releaseReply(); await Promise.allSettled(pending); await c.close() }
    })

    for (const source of ['command', 'other panel'] as const) {
      for (const phase of ['checking', 'held', 'visible'] as const) {
        test(`${language} ${kind} issued after ${source} accepts its first response during ${phase}`, async () => {
          const c = await controlFixture(language, kind)
          const pending: Promise<void>[] = []
          let release: (() => void) | undefined
          try {
            await c.ready()
            const oldState = c.latest()
            const stopped = await c.stop(source)
            const metadata = phase === 'checking' ? c.f.metadataHold() : undefined
            release = () => { metadata?.resolve(); c.releaseReply() }
            if (phase === 'held') c.holdNextReply()
            pending.push(c.view.press(c.controls.request))
            await until(() => phase === 'checking' ? c.f.counts.target === 1 : c.tickets.length === 1)
            if (phase === 'visible') await pending[0]
            pending.push(c.view.post('private.changed', stopped))
            release()
            await Promise.all(pending)
            await c.view.post('private.changed', oldState)
            await c.view.post('private.changed', stopped)
            assert.ok(c.view.find(c.controls.field), 'the authorized first response must appear')
            assert.deepEqual(c.discarded, [])
            assert.equal(c.tickets.length, 1)
            await c.fill()
            await c.view.press(c.controls.submit)
            assert.deepEqual(c.submissions, [{ fieldsComplete: true }])
            if (kind === 'review') await until(c.f.pollPending)
            else assert.equal(c.workerHost.callsOf('secrets.set').length, 1)
            assert.equal(c.f.counts.getMe, 1)
            assert.equal(c.f.counts.launch + c.f.counts.send + c.f.counts.outgoing, 0)
          } finally { release?.(); await Promise.allSettled(pending); await c.close() }
        })
      }
    }
  }

  test(`only the later actual stop interrupts the ${language} in-flight new binding`, async () => {
    const c = await controlFixture(language, 'selection', true)
    const held = c.f.holdWebhook()
    const pending: Promise<void>[] = []
    try {
      await c.ready()
      const first = await c.stop('command')
      await c.view.press(c.controls.request)
      await c.fill()
      pending.push(c.view.press(c.controls.submit))
      await until(() => c.f.counts.webhook === 1)
      pending.push(c.view.post('private.changed', first))
      assert.ok(!c.discarded.includes(c.tickets[0]))
      const second = await c.stop('other panel')
      pending.push(c.view.post('private.changed', second))
      held.resolve()
      await Promise.all(pending)
      assert.deepEqual(c.discarded, [c.tickets[0]])
      assert.deepEqual(await c.submitTicket(c.tickets[0]), { ok: false, code: 'expired' })
      assert.equal(c.workerHost.callsOf('secrets.set').length, 0)
      assert.equal(c.f.counts.getMe, 1)
      assert.equal(c.f.counts.launch + c.f.counts.send + c.f.counts.outgoing, 0)
      assert.equal(c.latest().bindings.length, 1)
    } finally { held.resolve(); await Promise.allSettled(pending); await c.close() }
  })

  for (const phase of ['visible', 'held'] as const) {
    test(`coalesced ${language} file disable and enable retires the ${phase} old file permit`, async () => {
      const c = await controlFixture(language, 'selection', true)
      const pending: Promise<void>[] = []
      const field = { label: language === 'en' ? 'Outbox filename' : '发件箱文件名' }
      const prepare = { text: language === 'en' ? 'Review file' : '核对文件' }
      const confirm = { text: language === 'en' ? 'Send this file' : '发送此文件' }
      try {
        const directory = join(c.f.home, '.telegram-private-outbox')
        await mkdir(directory, { mode: 0o700 })
        await writeFile(join(directory, 'fixture.txt'), 'fixture', { mode: 0o600 })
        await c.ready()
        const x = await c.other('private.review', { id: c.id })
        assert.ok(x.ok)
        assert.ok((await c.other('private.start', { id: c.id, ticket: x.value.ticket, ownerId: owner })).ok)
        await c.f.message()
        await until(() => c.f.counts.outgoing === 1)
        const upload = async (on: boolean) => {
          const current = c.latest().bindings[0]
          assert.ok((await c.other('private.setUpload', { id: c.id, revision: current.revision, on })).ok)
        }
        await upload(true)
        await c.view.post('private.changed', c.latest())
        await c.view.select(bindingLabel, c.id)
        if (phase === 'held') c.holdNextReply()
        await c.view.type(field, 'fixture.txt')
        pending.push(c.view.press(prepare))
        await until(() => c.tickets.length === 1)
        if (phase === 'visible') {
          await pending[0]
          assert.ok(c.view.find(confirm))
        }
        const old = c.tickets[0]
        await upload(false)
        await upload(true)
        pending.push(c.view.post('private.changed', c.latest()))
        c.releaseReply()
        await Promise.all(pending)
        assert.equal(c.view.find(confirm), null)
        assert.deepEqual(c.cancelledFiles, [old])
        assert.deepEqual(await c.call('private.confirmFile', { ticket: old }), { ok: false, code: 'expired' })
        assert.equal(c.f.counts.outgoing, 1)
        assert.equal(c.view.valueOf(field), '')
        await c.view.type(field, 'fixture.txt')
        await c.view.press(prepare)
        assert.ok(c.view.find(confirm))
      } finally { c.releaseReply(); await Promise.allSettled(pending); await c.close() }
    })
  }
}

test('replaced, expired, explicitly discarded and malformed setup attempts cannot reuse tickets', async () => {
  const f = await fixture('claude')
  const worker = await mountWorker(createWorker(f.deps), { host: mockHost() })
  const resolve = () => worker.request('private.resolveBot', input('claude'), caller)
  try {
    assert.ok((await worker.request('private.preflight', undefined, caller)).ok)
    const first = await resolve()
    assert.ok(first.ok)
    const save = { selection: first.value.selection, ownerId: owner, token }
    const wrongCaller = await worker.request('private.discardSetup', { ticket: first.value.selection }, { panel: 'panel' })
    assert.deepEqual(wrongCaller, { ok: false, code: 'denied' })
    assert.deepEqual(await worker.request('private.bind', { ...save, ownerId: '' }, caller), { ok: false, code: 'invalid_input' })
    assert.deepEqual(await worker.request('private.bind', save, caller), { ok: false, code: 'expired' })
    const second = await resolve()
    assert.ok(second.ok)
    await worker.request('private.resolveBot', input('claude', ''), caller)
    assert.deepEqual(await worker.request('private.bind', { ...save, selection: second.value.selection }, caller),
      { ok: false, code: 'expired' })
    const third = await resolve()
    assert.ok(third.ok)
    f.advance(60000)
    assert.deepEqual(await worker.request('private.bind', { ...save, selection: third.value.selection }, caller),
      { ok: false, code: 'expired' })
    const fourth = await resolve()
    assert.ok(fourth.ok)
    assert.ok((await worker.request('private.discardSetup', { ticket: fourth.value.selection }, caller)).ok)
    assert.deepEqual(await worker.request('private.bind', { ...save, selection: fourth.value.selection }, caller),
      { ok: false, code: 'expired' })
    assert.equal(f.counts.getMe, 0)
  } finally { await worker.deactivate(); await f.close() }
})

for (const agent of ['claude', 'codex'] as const) {
  test('the real Worker rejects a review ticket at its original deadline for ' + agent, async () => {
    const f = await fixture(agent)
    const worker = await mountWorker(createWorker(f.deps), { host: mockHost() })
    try {
      assert.ok((await worker.request('private.preflight', undefined, caller)).ok)
      const picked = await worker.request('private.resolveBot', input(agent), caller)
      assert.ok(picked.ok)
      const bound = await worker.request('private.bind', { selection: picked.value.selection, ownerId: owner, token }, caller)
      assert.ok(bound.ok)
      const { id } = bound.value
      const review = await worker.request('private.review', { id }, caller)
      assert.ok(review.ok)
      f.advance(60000)
      assert.deepEqual(await worker.request('private.start', { id, ticket: review.value.ticket, ownerId: owner }, caller),
        { ok: false, code: 'expired' })
      assert.equal(f.counts.getMe, 1)
      assert.equal(f.counts.webhook, 1)
      assert.equal(f.counts.launch + f.counts.send + f.counts.outgoing, 0)
      const next = await worker.request('private.review', { id }, caller)
      assert.ok(next.ok)
      assert.ok((await worker.request('private.discardSetup', { ticket: review.value.ticket }, caller)).ok)
      assert.ok((await worker.request('private.start', { id, ticket: next.value.ticket, ownerId: owner }, caller)).ok)
      assert.equal(f.counts.getMe, 2)
      assert.equal(f.counts.launch + f.counts.send + f.counts.outgoing, 0)
    } finally { await worker.deactivate(); await f.close() }
  })
}

test('resolve never reads members and a same-path replacement invalidates the selection', async () => {
  const f = await fixture('codex')
  const { authority, orca, path, counts } = f
  const signal = new AbortController().signal
  const guard = () => {}
  try {
    const proof = await orca.resolve(bot, folder, 'codex', authority, signal, guard)
    assert.equal(proof.target.bot, botId)
    assert.equal(counts.chats, 0)
    await rename(path, path + '-prior')
    await mkdir(path, { mode: 0o700 })
    await assert.rejects(orca.verifyTarget(proof.target, proof.dirStamp, authority, signal, guard), /rebind_required/)
    await rm(path, { recursive: true, force: true })
    await symlink(path + '-prior', path)
    await assert.rejects(orca.resolve(bot, folder, 'codex', authority, signal, guard), /bot_folder/)
    assert.equal(counts.chats + counts.launch, 0)
  } finally { await f.close() }
})

test('a provider change after selection blocks before Telegram and requires an explicit new selection', async () => {
  const f = await fixture('claude')
  const host = mockHost()
  const worker = await mountWorker(createWorker(f.deps), { host })
  try {
    assert.ok((await worker.request('private.preflight', undefined, caller)).ok)
    const result = await worker.request('private.resolveBot', input('claude'), caller)
    assert.ok(result.ok)
    f.drift({ agent: 'codex' })
    const creds = { selection: result.value.selection, ownerId: owner, token }
    assert.deepEqual(await worker.request('private.bind', creds, caller), { ok: false, code: 'rebind_required' })
    assert.equal(f.counts.getMe + f.counts.webhook + f.counts.chats, 0)
    const fresh = await worker.request('private.resolveBot', input('codex'), caller)
    assert.ok(fresh.ok)
    assert.ok((await worker.request('private.bind', { ...creds, selection: fresh.value.selection }, caller)).ok)
  } finally { await worker.deactivate(); await f.close() }
})

test('a nonempty first page prevents any private handoff after a successful empty launch', async () => {
  const f = await fixture('codex')
  const signal = new AbortController().signal
  const guard = () => {}
  try {
    const p = await f.orca.resolve(bot, folder, 'codex', f.authority, signal, guard)
    const chat = await f.orca.createEmpty(p, f.authority, signal, guard, async () => guard)
    const before = await f.orca.page(p, chat, f.authority, signal, guard)
    f.replaceEntries([{ kind: 'message', role: 'user', text: 'Foreign turn' }])
    await assert.rejects(f.orca.send(p, chat, before, 'Synthetic first message', f.authority, signal, guard,
      async () => { throw new BridgeError('stopped') }), /unproven/)
    assert.equal(f.counts.launch, 1)
    assert.equal(f.counts.send + f.counts.outgoing, 0)
  } finally { await f.close() }
})

test('a newer resolve fences the previous in-flight request while a late success is pending', async () => {
  const f = await fixture('claude')
  const worker = await mountWorker(createWorker(f.deps), { host: mockHost() })
  try {
    assert.ok((await worker.request('private.preflight', undefined, caller)).ok)
    const hold = f.metadataHold()
    const first = worker.request('private.resolveBot', input('claude'), caller)
    await until(() => f.counts.target === 1)
    const second = worker.request('private.resolveBot', input('claude', botId), caller)
    await until(() => f.counts.target === 2)
    hold.resolve()
    assert.deepEqual(await first, { ok: false, code: 'stopped' })
    const winner = await second
    assert.ok(winner.ok)
    assert.ok((await worker.request('private.bind', { selection: winner.value.selection, token, ownerId: owner }, caller)).ok)
    assert.equal(f.counts.getMe, 1)
  } finally { await worker.deactivate(); await f.close() }
})

test('discard cancels a consumed setup while awaiting the webhook and leaves offerings stopped', async () => {
  const f = await fixture('claude')
  const host = mockHost()
  const worker = await mountWorker(createWorker(f.deps), { host })
  try {
    assert.ok((await worker.request('private.preflight', undefined, caller)).ok)
    const result = await worker.request('private.resolveBot', input('claude'), caller)
    assert.ok(result.ok)
    const selection = result.value.selection
    const held = f.holdWebhook()
    const pending = worker.request('private.bind', { selection, token, ownerId: owner }, caller)
    await until(() => f.counts.webhook === 1)
    const discarded = worker.request('private.discardSetup', { ticket: selection }, caller)
    await new Promise((done) => setTimeout(done, 2))
    held.resolve()
    assert.ok((await discarded).ok)
    assert.deepEqual(await pending, { ok: false, code: 'stopped' })
    assert.equal(host.calls.filter((call) => call.method === 'secrets.set').length, 0)
  } finally { await worker.deactivate(); await f.close() }
})

test('legacy alias must be rebound, explicit ID can be reviewed, and both formats can be removed', async () => {
  const f = await fixture('claude')
  const id = '00000000-0000-4000-8000-000000000041'
  const seed = (selector: string) => mockHost({ storage: { [INDEX_KEY]: { schema: 1, slots: [{ id, phase: 'ready' }] } },
    secrets: { [SECRET_PREFIX + id]: JSON.stringify({ schema: 1, id, token, ownerId: owner, tgBotId: '123',
      target: { bot: selector, name: bot, folder, folderKey, agent: 'claude' } }) } })
  try {
    for (const selector of [bot, botId]) {
      const host = seed(selector)
      const worker = await mountWorker(createWorker(f.deps), { host })
      try {
        assert.ok((await worker.request('private.preflight', undefined, caller)).ok)
        const review = await worker.request('private.review', { id }, caller)
        if (selector === bot) assert.deepEqual(review, { ok: false, code: 'rebind_required' })
        else assert.ok(review.ok)
        assert.equal(host.calls.filter((call) => call.method === 'secrets.set').length, 0)
        assert.ok((await worker.request('private.stop', { id }, caller)).ok)
        assert.ok((await worker.request('private.revoke', { id }, caller)).ok)
        assert.equal(host.data().secrets[SECRET_PREFIX + id], undefined)
      } finally { await worker.deactivate() }
    }
  } finally { await f.close() }
})

test('member absence can recover for the same new ID within the four checks', async () => {
  const f = await fixture('codex')
  const signal = new AbortController().signal
  const guard = () => {}
  try {
    const proof = await f.orca.resolve(bot, folder, 'codex', f.authority, signal, guard)
    f.memberPlan([[], [], [], [], [{ id: session, home: false, closed: false }]])
    const chat = await f.orca.createEmpty(proof, f.authority, signal, guard, async () => guard)
    assert.equal(chat.id, session)
    assert.equal(f.counts.chats, 5)
    assert.equal(f.counts.launch, 1)
  } finally { await f.close() }
})

test('known old or unavailable members prevent submission with no fallback launch', async () => {
  const known = { id: session, home: false, closed: false }
  const cases: Array<[Array<unknown[] | 'broken'>, number]> = [
    [[ [known] ], 1], [[ 'broken' ], 0], [[[], 'broken'], 1],
    [[[], [{ ...known, home: true }]], 1], [[[], [{ ...known, closed: true }]], 1],
    [[[], [], [], [], []], 1]
  ]
  for (const [plan, expected] of cases) {
    const f = await fixture('codex')
    const signal = new AbortController().signal
    const guard = () => {}
    try {
      const proof = await f.orca.resolve(bot, folder, 'codex', f.authority, signal, guard)
      f.memberPlan(plan)
      await assert.rejects(f.orca.createEmpty(proof, f.authority, signal, guard, async () => guard))
      assert.equal(f.counts.launch, expected)
      assert.equal(f.counts.send + f.counts.outgoing, 0)
    } finally { await f.close() }
  }
})

for (const stage of ['preparing', 'readback', 'ready'] as const) {
  test('queued commit cleans up after target drift at ' + stage, async () => {
    const f = await fixture('claude')
    const host = mockHost()
    const plugin = createWorker(f.deps)
    let written = false
    const activate = (api: OrcaWorkerApi) => plugin.default({
      ...api,
      storage: {
        ...api.storage,
        async set(key, data) {
          await api.storage.set(key, data)
          if (key === INDEX_KEY && JSON.stringify(data).includes('"phase":"' + stage + '"'))
            f.drift({ agent: 'codex' })
        }
      },
      secrets: {
        ...api.secrets,
        async set(key, value) {
          await api.secrets.set(key, value)
          written = true
        },
        async get(key) {
          const value = await api.secrets.get(key)
          if (stage === 'readback' && written) f.drift({ agent: 'codex' })
          return value
        }
      }
    })
    const worker = await mountWorker({ ...plugin, default: activate }, { host })
    try {
      assert.ok((await worker.request('private.preflight', undefined, caller)).ok)
      const selection = await worker.request('private.resolveBot', input('claude'), caller)
      assert.ok(selection.ok)
      assert.deepEqual(await worker.request('private.bind', { selection: selection.value.selection, ownerId: owner, token }, caller),
        { ok: false, code: 'rebind_required' })
      const state = await worker.request('private.state', undefined, caller)
      assert.ok(state.ok)
      assert.equal(state.value.compatibility, 'ready')
      assert.equal(state.value.bindings.length, 0)
      assert.deepEqual(host.data().secrets, {})
      assert.equal(host.callsOf('secrets.set').length, stage === 'preparing' ? 0 : 1)
      assert.equal(host.callsOf('secrets.delete').length, 1)
      assert.equal(f.counts.launch + f.counts.send, 0)
    } finally { await worker.deactivate(); await f.close() }
  })
}

test('a panel instance cannot consume or cancel another instance’s setup', async () => {
  const f = await fixture('claude')
  const base = createWorker(f.deps)
  let panelInstance = 'first-fixture-panel'
  const activate = (api: OrcaWorkerApi) => {
    const handle = <K extends keyof PluginRequests>(name: K,
      handler: (input: PluginRequestInput<K>, context: PanelRequestContext) => PluginRequestOutput<K> | Promise<PluginRequestOutput<K>>) =>
      api.panels.handle(name, (input, context) => handler(input, {
        ...context, panel: { ...context.panel, id: panelInstance }
      }))
    const panels = new Proxy({ ...api.panels }, { get(target, key, receiver) {
      return key === 'handle' ? handle : Reflect.get(target, key, receiver)
    } })
    return base.default({ ...api, panels })
  }
  const worker = await mountWorker({ ...base, default: activate }, { host: mockHost() })
  try {
    assert.ok((await worker.request('private.preflight', undefined, caller)).ok)
    const result = await worker.request('private.resolveBot', input('claude'), caller)
    assert.ok(result.ok)
    const selection = result.value.selection
    const payload = { selection, ownerId: owner, token }
    panelInstance = 'other-fixture-panel'
    assert.deepEqual(await worker.request('private.bind', payload, caller), { ok: false, code: 'expired' })
    assert.ok((await worker.request('private.discardSetup', { ticket: selection }, caller)).ok)
    assert.equal(f.counts.getMe, 0)
    panelInstance = 'first-fixture-panel'
    const results = await Promise.all([worker.request('private.bind', payload, caller), worker.request('private.bind', payload, caller)])
    assert.equal(results.filter((reply) => reply.ok).length, 1)
    assert.equal(f.counts.getMe, 1)
  } finally { await worker.deactivate(); await f.close() }
})

test('a provider switch during a nonempty poll blocks the binding before it can hand off', async () => {
  const f = await fixture('claude')
  const worker = await mountWorker(createWorker(f.deps), { host: mockHost() })
  try {
    assert.ok((await worker.request('private.preflight', undefined, caller)).ok)
    const selection = await worker.request('private.resolveBot', input('claude', botId), caller)
    assert.ok(selection.ok)
    const bound = await worker.request('private.bind', { selection: selection.value.selection, token, ownerId: owner }, caller)
    assert.ok(bound.ok)
    const { id } = bound.value
    const review = await worker.request('private.review', { id }, caller)
    assert.ok(review.ok)
    assert.ok((await worker.request('private.start', { id, ticket: review.value.ticket, ownerId: owner }, caller)).ok)
    await until(f.pollPending)
    f.drift({ agent: 'codex' })
    await f.message()
    await until(() => worker.posts.some((event) => (event.payload as Snapshot).bindings[0]?.lastCode === 'rebind_required'))
    assert.equal(f.counts.launch + f.counts.send + f.counts.outgoing, 0)
    const state = await worker.request('private.state', undefined, caller)
    assert.ok(state.ok)
    assert.equal(state.value.bindings[0]?.state, 'blocked')
    assert.equal(state.value.compatibility, 'ready')
  } finally { await worker.deactivate(); await f.close() }
})

