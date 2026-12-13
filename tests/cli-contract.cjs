'use strict'

// Run only inside the documented isolated, network- and home-denied test environment.
const assert = require('node:assert/strict')
const { spawn } = require('node:child_process')
const { lstatSync, mkdirSync, readFileSync, realpathSync } = require('node:fs')
const { createHash } = require('node:crypto')
const { join, resolve } = require('node:path')
const { pathToFileURL, fileURLToPath } = require('node:url')
const os = require('node:os')

const cli = '/Applications/Orca.app/Contents/Resources/app.asar.unpacked/out/cli'
const r1 = '00000000-0000-4000-8000-000000000001'
const r2 = '00000000-0000-4000-8000-000000000002'
const chat = '10000000-0000-4000-8000-000000000001'
const openGroup = 'bot-group-member-10000000-0000-4000-8000-000000000031'
const closedGroup = 'bot-group-member-10000000-0000-4000-8000-000000000032'
const history = [
  { id: 'fixture-home', home: true, closed: false },
  { id: 'fixture-closed', home: false, closed: true },
  { id: openGroup, home: false, closed: false },
  { id: 'orca_session_id:' + closedGroup, home: false, closed: true },
  { id: 'fixture-open', home: false, closed: false }
]
const folderKey = 'folder:fixture'
const ref = 'orca_session_id:' + chat
const req = '20000000-0000-4000-8000-000000000001'
const plain = '--你好🙂\n"a quoted value" $HOME \u0027single quotes\u0027'
const hint = 'fixture-only-error-text'
const bot = 'Example Bot'
const botId = 'example-bot'
const folder = 'fixture'
const otherTarget = { bot: 'example-other', name: 'Other Bot', folder: 'other', folderKey: 'folder:other' }
const target = { bot: botId, name: bot, folder, folderKey, agent: 'codex' }
const workspace = { folderKey, folder, name: bot }
const consent = 'a'.repeat(32)
const signedHome = process.env.HOME
const rootDir = join(signedHome, 'Library', 'Application Support', 'orca')
const targetPath = join(signedHome, '.orca', 'bots', 'fixture')
const privateText = 'Synthetic first and second question'
const replyText = 'Synthetic protected reply'
const privateBytes = Buffer.byteLength('[telegram-private:' + '0'.repeat(32) + ':begin]\n' + privateText +
  '\n[telegram-private:' + '0'.repeat(32) + ':end]')
const sandboxHome = realpathSync(signedHome)
assert.match(sandboxHome, /^\/private\/tmp\/telegram-private-(?:tests|build)\.[A-Za-z0-9_]+\/home$/)
assert.deepEqual(Object.keys(process.env).filter((key) => key.startsWith('ORCA_')), [])

function wrapped(turn) {
  const nonce = String(turn).repeat(32)
  return '[telegram-private:' + nonce + ':begin]\n' + plain + '\n[telegram-private:' + nonce + ':end]'
}

function mockClient() {
  const key = require.resolve(cli + '/runtime/client.js')
  assert.equal(require.cache[key], undefined)
  const userInfo = os.userInfo
  os.userInfo = () => ({ ...userInfo(), homedir: signedHome })
  let frame
  let sent = false
  let calls = 0
  let latestMethod
  process.prependOnceListener('message', (message) => { frame = message })
  const envelope = (result, runtimeId = r1) => ({ id: 'fixture-wire', ok: true, result, _meta: { runtimeId } })
  const row = () => ({ id: chat, home: false, closed: false, title: hint, lastSaid: hint })
  const entry = (role, text) => ({ kind: 'message', role, text })
  class Fake {
    constructor(_dir, _timeout, pairing, environment) {
      assert.equal(pairing, null)
      assert.equal(environment, null)
      this.isRemote = false
      this.environmentSelector = null
    }
    async getCliStatus() {
      assert.equal(Fake.prototype.call, nativeCall)
      const fixture = frame.fixture
      const shadow = fixture === 'before-drift' || (fixture === 'after-drift' && sent) ||
        (fixture === 'proof-after-drift' && calls > 0) ||
        (frame.flow?.fault === 'launch-after-instance' && latestMethod === 'agent.launchReplay') ||
        (frame.flow?.fault === 'send-after-instance' && latestMethod === 'agent.send')
      const id = shadow ? r2 : r1
      const runtime = { reachable: true, state: 'ready', connectionState: 'connected', appVersion: '1.4.308', runtimeId: id }
      const app = { running: true, pid: frame.desktopPid, desktopWindowStatus: 'available' }
      if (fixture === 'wrong-pid') app.pid++
      if (fixture === 'old') runtime.appVersion = '1.4.307'
      if (fixture === 'missing-window') delete app.desktopWindowStatus
      if (fixture === 'down') runtime.reachable = false
      if (fixture === 'not-ready') runtime.state = 'graph_not_ready'
      const target = fixture === 'remote' ? { kind: 'environment', environment: 'example' } : { kind: 'local' }
      return { ...envelope({ app, runtime, target, graph: { state: 'ready' } }, fixture === 'meta' ? r2 : id), id: 'local-status' }
    }
    async call(...args) {
      const [method, params] = args
      calls++
      latestMethod = method
      if (frame.flow) {
        try { return await flowResponse(frame.flow, args, envelope) } catch (error) {
          if (error.code === 'ERR_ASSERTION') process.send({ flowAssertion: method })
          throw error
        }
      }
      process.send({ observed: method })
      assert.equal(process.argv.join(' ').includes(plain), false)
      assert.ok(!Object.values(process.env).includes(plain))
      const turn = frame.turn
      const fixture = frame.fixture
      const agent = frame.agent || 'codex'
      switch (method) {
        case 'worktree.show':
          assert.equal(params.matchFolderWorkspaces, true)
          assert.equal(params.worktree, folderKey)
          if (fixture === 'selector-not-found' || fixture === 'selector-ambiguous') {
            const { RuntimeRpcFailureError } = require(cli + '/runtime/connection/types.js')
            throw new RuntimeRpcFailureError({ id: 'fixture-error', ok: false, _meta: { runtimeId: r1 },
              error: { code: fixture.replaceAll('-', '_'), message: hint } })
          }
          return envelope({ ...fixture === 'inner-owner' ? {} : { botOwned: true },
            worktree: { id: folderKey, path: targetPath, hostId: 'local',
              displayName: fixture === 'display-mismatch' ? 'Another local Bot' : bot,
              createdWithAgent: fixture === 'history-missing' ? undefined : fixture === 'history-null' ? null : 'antigravity',
              isArchived: false, ...fixture === 'inner-owner' ? { botOwned: true } : {},
              ...fixture === 'raw-remote' ? { environment: { id: 'paired' } } : {},
              ...fixture === 'other-owner' ? { botOwner: { installationId: r1, botId: 'other-bot', how: 'handed-over' } } : {},
              ...fixture === 'unprovable-owner' ? { botOwner: { installationId: r1, botId, how: 'created' } } : {},
              ...fixture === 'malformed-owner' ? { botOwner: true } : {},
              ...fixture === 'final-owner' ? { toJSON() {
                const { toJSON, ...row } = this
                return { ...row, botOwner: { installationId: r1, botId: 'other-bot', how: 'handed-over' } }
              } } : {} } })
        case 'bots.list': {
          assert.equal(args.length, 1)
          const selected = { id: botId, name: bot, folder, folderWorkspaceId: folder,
            hostId: 'local', paused: false, agent, chatAgent: agent === 'claude' ? 'codex' : 'claude', extra: hint }
          let bots = [selected]
          switch (fixture) {
            case 'missing-bot': bots = []; break
            case 'paused': selected.paused = true; break
            case 'paused-missing': delete selected.paused; break
            case 'paused-number': selected.paused = 0; break
            case 'remote-host': selected.hostId = 'paired'; break
            case 'unknown-agent': selected.agent = 'other'; break
            case 'other-provider': selected.agent = agent === 'claude' ? 'codex' : 'claude'; break
            case 'missing-agent': delete selected.agent; break
            case 'missing-folder-key': delete selected.folderWorkspaceId; break
            case 'dot-folder-key': selected.folderWorkspaceId = '..'; break
            case 'long-folder-key': selected.folderWorkspaceId = 's'.repeat(129); break
            case 'max-folder-key': selected.folderWorkspaceId = 's'.repeat(128); break
            case 'max-bot-name': selected.name = '甲'.repeat(64); break
            case 'long-bot-name': selected.name = '甲'.repeat(65); break
            case 'same-id': bots.push({ ...selected, name: 'Different Name', folder: 'other', folderWorkspaceId: 'other' }); break
            case 'same-name': bots.push({ ...selected, id: 'other', name: bot.toUpperCase(), folder: 'other', folderWorkspaceId: 'other' }); break
            case 'same-folder': bots.push({ ...selected, id: 'other', name: 'Different Name', folderWorkspaceId: 'other' }); break
            case 'same-folder-key': bots.push({ ...selected, id: 'other', name: 'Different Name', folder: 'other' }); break
            case 'id-name-collision': bots.push({ ...selected, id: 'other', name: botId, folder: 'other', folderWorkspaceId: 'other' }); break
            case 'self-collision': selected.name = botId.toUpperCase(); break
            case 'sparse-roster': bots.length = 2; break
            case 'nested-field': bots.push({ id: 'other', name: 'Different Name', folder: ['other'], folderWorkspaceId: 'other' }); break
            case 'reentrant': await this.call('bots.roster'); break
            case 'max-roster': case 'oversize-roster':
              for (let i = 1; i < (fixture === 'max-roster' ? 4096 : 4097); i++) {
                bots.push({ id: 'other-' + i, name: 'Local Example ' + i, folder: 'sample-' + i, folderWorkspaceId: 'other-' + i })
              }
              break
          }
          const wire = envelope({ botsEnabled: fixture !== 'disabled', bots }, fixture === 'list-meta' ? r2 : r1)
          if (fixture === 'missing-list-meta') delete wire._meta
          return wire
        }
        case 'bots.chats':
          assert.equal(params.botId, 'example-bot')
          assert.equal(params.all, true)
          {
            const chats = frame.fresh ? [] : [row()]
            if (fixture === 'group-history' || fixture === 'duplicate-group') chats.push(...history)
            if (fixture === 'duplicate-group') chats.push({ id: closedGroup, home: false, closed: true })
            if (fixture === 'forged-group') chats.push({ id: 'bot-group-member-invalid', home: false, closed: true })
            if (fixture === 'group-thread') chats.push({ id: 'bot-group-thread-' + r1, home: false, closed: true })
            if (fixture === 'duplicate-members') chats.push({ ...row(), id: ref })
            if (fixture === 'bad-member') delete chats[0].closed
            if (fixture === 'oversize-members') for (let i = 0; i < 10000; i++) chats.push({ id: 'member-' + i, home: false, closed: true })
            if (fixture === 'max-members') for (let i = 0; i < 9999; i++) chats.push({ id: 'member-' + i, home: false, closed: true })
            return envelope({ bot: fixture === 'changed-member-owner' ? 'Different Name' : bot, chats,
              ...fixture === 'truncated-chats' ? { truncated: true } : {} })
          }
        case 'status.get': {
          const capabilities = ['agent.launch.v2', 'agent.launch.surface.v1',
            'agent.launch.local-presentation.v1', 'agent.launch.replay-required.v1']
          return envelope({ capabilities: capabilities.filter((_, index) => fixture !== 'capability-' + index) })
        }
        case 'agent.launch': case 'agent.launchReplay': {
          assert.equal(Object.hasOwn(params, 'prompt'), false)
          assert.equal(Object.hasOwn(params, 'sessionId'), false)
          assert.equal(Object.hasOwn(params, 'reuseTerminal'), false)
          assert.equal(params.target.worktree, folderKey)
          assert.equal(params.agent, agent)
          assert.equal(params.surface, 'chat')
          const outcome = { kind: 'structured', sessionId: chat, handle: 'structured-agent-session-' + chat }
          const receipt = { mode: 'structured', preferred: 'structured', reason: 'requested', detail: hint }
          if (fixture === 'bad-handle') outcome.handle = 'different'
          if (fixture === 'unexpected-terminal') outcome.kind = 'terminal'
          if (fixture === 'prefixed-launch-id') outcome.sessionId = ref
          if (fixture === 'launch-group-id') Object.assign(outcome, { sessionId: openGroup, handle: 'structured-agent-session-' + openGroup })
          if (fixture === 'bad-launch-receipt') receipt.reason = 'default'
          if (fixture === 'launch-lost') throw Error(hint)
          return { ...envelope({ outcome, worktreeId: fixture === 'launch-other-key' ? 'folder:other' : folderKey,
            ...fixture === 'missing-launch-receipt' ? {} : { receipt }, ...fixture === 'launch-warning' ? { warning: hint } : {},
            ...fixture === 'explicit-replay' ? { replayed: true } : {} }, fixture === 'launch-meta' ? r2 : r1),
            id: fixture === 'bad-launch-id' ? 'invalid' : '21000000-0000-4000-8000-000000000002',
            ...fixture === 'launch-error-envelope' ? { error: { code: 'fixture-error', message: hint } } : {} }
        }
        case 'agent.show': {
          assert.equal(params.id, ref)
          const h = createHash('sha256').update(chat).digest('hex')
          const paneKey = 'structured-agent-session-' + chat + ':' + [h.slice(0, 8), h.slice(8, 12),
            '4' + h.slice(13, 16), 'a' + h.slice(17, 20), h.slice(20, 32)].join('-')
          return envelope({ kind: 'chat', orcaSessionId: chat, places: [{ kind: 'chat', orcaSessionId: chat,
            worktreeId: folderKey, agent, hostId: 'local', paneKey: fixture === 'wrong-pane' ? 'successor' : paneKey, title: hint }] })
        }
        case 'agent.read': {
          assert.equal(params.id, ref)
          assert.equal(params.limit, 100)
          const entries = []
          for (let i = 1; i <= turn; i++) entries.push(entry('user', wrapped(i)), entry('assistant', 'Final ' + i))
          return envelope({ kind: 'chat', orcaSessionId: chat, agent, source: 'chat',
            limited: false, entries, ...(entries.length ? { state: 'done' } : {}),
            ...fixture === 'read-truncated' ? { truncated: true } : {},
            ...fixture === 'read-paged' ? { hasMore: true, nextCursor: hint } : {},
            ...fixture === 'read-explicit-complete' ? { truncated: false, hasMore: false } : {} })
        }
        case 'agent.send':
          assert.equal(sent, false)
          assert.equal(params.id, ref)
          assert.equal(params.text, wrapped(turn))
          assert.equal(Object.hasOwn(params, 'now'), false)
          sent = true
          if (frame.fixture === 'sensitive-error') throw Error(hint + ' ' + params.text)
          return envelope({ status: 'accepted', receipt: { v: 1, kind: 'chat', orcaSessionId: chat,
            requestId: req, delivery: 'admitted_submitted', chat: { sessionId: chat, epoch: 'fixture-epoch' } } },
          frame.fixture === 'result-meta' ? r2 : r1)
        case 'agent.wait':
          assert.equal(params.requestId, req)
          assert.equal(params.timeoutMs, 60000)
          return envelope({ status: 'done', requestId: req, orcaSessionId: chat, turn: 'own', outcome: 'success' })
        default: throw Error('unsupported fixture method')
      }
    }
  }
  const nativeCall = Fake.prototype.call
  require.cache[key] = { loaded: true, exports: { RuntimeClient: Fake } }
  assert.equal(require(key).RuntimeClient, Fake)
}

function paneFor(id) {
  const h = createHash('sha256').update(id).digest('hex')
  return 'structured-agent-session-' + id + ':' + [h.slice(0, 8), h.slice(8, 12),
    '4' + h.slice(13, 16), 'a' + h.slice(17, 20), h.slice(20, 32)].join('-')
}

function flowResponse(flow, args, envelope) {
  const [method, params] = args
  const { fault, agent, turns, launched, reads, chats, missing, oldIds, waits, secondBinding } = flow
  const observed = { method }
  if (method === 'agent.send') {
    observed.bytes = Buffer.byteLength(params.text)
    observed.digest = createHash('sha256').update(params.text).digest('hex')
    observed.id = params.id
  }
  if (method === 'agent.show' || method === 'agent.read') observed.id = params.id
  process.send({ flowObserved: observed })
  const candidate = { id: chat, home: false, closed: false }
  const other = { id: 'fixture-previous', home: false, closed: true }
  switch (method) {
    case 'bots.list': {
      assert.equal(args.length, 1)
      const row = { id: botId, name: bot, folder, folderWorkspaceId: folder, hostId: 'local', paused: false,
        agent: fault === 'after-launch-provider' && launched ? (agent === 'codex' ? 'claude' : 'codex') : agent }
      const other = { id: otherTarget.bot, name: otherTarget.name, folder: otherTarget.folder,
        folderWorkspaceId: otherTarget.folder, hostId: 'local', paused: false, agent }
      if (fault === 'other-bot-host') row.hostId = 'paired'
      if (fault === 'first-roster-collision') other.name = bot.toUpperCase()
      if (fault === 'first-id-collision') other.name = botId
      const bots = secondBinding || ['first-roster-collision', 'first-id-collision'].includes(fault) ? [row, other] : [row]
      return envelope({ botsEnabled: true, bots }, fault === 'first-list-instance' ? r2 : r1)
    }
    case 'worktree.show': {
      const second = secondBinding && params.worktree === otherTarget.folderKey
      assert.deepEqual(args, ['worktree.show', { worktree: second ? otherTarget.folderKey : folderKey, matchFolderWorkspaces: true }])
      const includeOwner = ['other-owner', 'unprovable-owner', 'malformed-owner'].includes(fault) ||
        (fault === 'after-launch-owner' && launched)
      const botOwner = fault === 'malformed-owner' ? [] : {
        installationId: r1, botId: fault === 'unprovable-owner' ? botId : 'other-bot', how: 'handed-over'
      }
      const worktree = { id: params.worktree,
        path: second ? join(signedHome, '.orca', 'bots', otherTarget.folder) : targetPath, hostId: 'local',
        displayName: second ? otherTarget.name : bot, createdWithAgent: 'antigravity', isArchived: fault === 'worktree-archived',
        ...(includeOwner ? { botOwner } : {}) }
      if (fault === 'worktree-address') worktree.address = { environment: 'local', worktree: 'folder:other' }
      if (fault === 'worktree-lineage') worktree.crossStoreLineage = { source: 'remote' }
      if (fault === 'worktree-path') worktree.path = targetPath + '-other'
      return envelope({ botOwned: true, worktree })
    }
    case 'bots.chats': {
      assert.deepEqual(args, ['bots.chats', { botId, all: true }])
      if (fault === 'previous-members-error' && !launched || fault === 'next-members-error' && launched) throw Error(hint)
      let members = oldIds === 'mixed' ? [...history] : oldIds === 'omitted' ? [other] : []
      if (fault === 'negative-hidden-history' && !launched) {
        const storedHistory = [{ id: chat, home: false, closed: false, visibleToListing: false }]
        members = storedHistory.filter((row) => row.visibleToListing)
      }
      if (fault === 'previous-members-shape') members.push({ id: 'fixture-bad', home: 0, closed: false })
      if (fault === 'previous-members-too-many') members = Array.from({ length: 10001 },
        (_, i) => ({ id: 'fixture-' + i, home: false, closed: true }))
      if (fault === 'previous-members-duplicate') members.push(other, other)
      if (fault === 'previous-forged-group') members.push({ ...other, id: openGroup + '-forged' })
      if (fault === 'previous-duplicate-group') members.push(...history, { ...history[3], id: closedGroup })
      if (!launched && fault === 'previous-session-id') members.push(candidate)
      if (!launched && fault === 'previous-prefixed-id') members.push({ ...candidate, id: ref, closed: true })
      if (!launched && fault === 'previous-closed-id') members.push({ ...candidate, closed: true })
      if (launched && chats > missing && fault !== 'missing-member') {
        if (fault === 'other-member') members.push(other)
        else members.push({ ...candidate, home: fault === 'home-member', closed: fault === 'closed-member' })
        if (fault === 'duplicate-new-member') members.push({ ...candidate, id: ref })
      }
      return envelope({ bot: fault === 'other-member-owner' && launched ? 'Different local Bot' : bot, chats: members,
        ...(fault === 'previous-members-truncated' ? { truncated: true } : {}) })
    }
    case 'status.get': {
      const capabilities = ['agent.launch.v2', 'agent.launch.surface.v1',
        'agent.launch.local-presentation.v1', 'agent.launch.replay-required.v1']
      return envelope({ capabilities: capabilities.filter((_, i) => fault !== 'capability-' + i &&
        (!['legacy-bad-id', 'negative-legacy-operation', 'launch-invalid-operation'].includes(fault) || i !== 3)) })
    }
    case 'agent.launch': case 'agent.launchReplay': {
      assert.deepEqual(params.target, { kind: 'existing', worktree: folderKey })
      assert.equal(params.surface, 'chat')
      assert.equal(params.agent, agent)
      assert.equal(params.presentation, 'background')
      for (const field of ['prompt', 'sessionId', 'reuseTerminal', 'sessionOptions', 'paneKey'])
        assert.equal(Object.hasOwn(params, field), false)
      if (fault === 'launch-lost') throw Error(hint)
      const id = fault === 'launch-group-id' ? openGroup : fault === 'launch-invalid-id' ? chat + '\n' : chat
      const handle = 'structured-agent-session-' + id
      const outcome = { kind: fault === 'terminal' ? 'terminal' : 'structured', sessionId: id,
        handle: fault === 'launch-bad-handle' ? 'fixture-other-handle' : handle }
      const receipt = { mode: 'structured', preferred: 'structured',
        reason: fault === 'launch-bad-receipt' ? 'default' : 'requested', detail: hint }
      if (fault === 'launch-wrong-tab') outcome.tabId = 'fixture-other-tab'
      if (fault === 'launch-no-handle') delete outcome.handle
      return { ...envelope({ outcome, worktreeId: fault === 'launch-other-key' ? 'folder:other' : folderKey,
        ...(fault === 'launch-no-receipt' ? {} : { receipt }),
        ...(fault === 'negative-legacy-operation' ? { operationId: '1800000000000-22000000000040008000000000000022' } : {}),
        ...(fault === 'launch-invalid-operation' ? { operationId: 'invalid' } : {}),
        ...(fault === 'launch-warning' ? { warning: hint } : {}),
        ...(fault === 'launch-replayed' ? { replayed: true } : {}) }, fault === 'launch-meta' ? r2 : r1),
        id: fault === 'launch-bad-id' || fault === 'legacy-bad-id' ? 'fixture-bad-id' : '22000000-0000-4000-8000-000000000022',
        ...(fault === 'launch-error-envelope' ? { error: { code: 'fixture-error', message: hint } } : {}) }
    }
    case 'agent.show': {
      assert.equal(params.id, ref)
      const place = { kind: 'chat', orcaSessionId: chat, hostId: fault === 'show-other-host' ? 'paired' : 'local',
        worktreeId: fault === 'show-other-key' ? 'folder:other' : folderKey,
        agent: fault === 'show-other-agent' ? (agent === 'codex' ? 'claude' : 'codex') : agent,
        paneKey: paneFor(fault === 'clear-successor' ? r2 : chat) }
      const places = fault === 'show-missing' ? [] : fault === 'show-multiple' ? [place, place] : [place]
      return envelope({ kind: 'chat', orcaSessionId: chat, places })
    }
    case 'agent.read': {
      assert.deepEqual(params, { id: ref, limit: 100 })
      const prefix = turns.flatMap((text) => [
        { kind: 'message', role: 'user', text },
        { kind: 'message', role: 'assistant', text: replyText }
      ])
      if (fault === 'nonempty-' + (reads + 1))
        prefix.push({ kind: 'message', role: 'user', text: 'Synthetic non-bridge input' })
      return envelope({ kind: 'chat', source: fault === 'read-other-source' ? 'fixture-other-source' : 'chat',
        orcaSessionId: fault === 'read-other-id' ? r2 : chat, agent, limited: fault === 'read-limited', entries: prefix,
        state: fault === 'read-working' ? 'working' : fault === 'read-unknown' ? 'unknown' : prefix.length ? 'done' : undefined,
        ...(fault === 'truncated-' + (reads + 1) ? { truncated: true } : {}),
        ...(fault === 'paged-' + (reads + 1) ? { hasMore: true, nextCursor: hint } : {}),
        ...(fault === 'partial-' + (reads + 1) ? { partial: true, missingPages: 1 } : {}) })
    }
    case 'agent.send': {
      assert.equal(params.id, ref)
      if (fault === 'lost-send') throw Error(hint)
      if (fault === 'stop-after-send') return new Promise(() => {})
      return envelope({ status: 'accepted', receipt: { v: 1, kind: 'chat', requestId: req,
        orcaSessionId: fault === 'send-other-id' ? r2 : chat,
        delivery: fault === 'send-queued' ? 'admitted_queued' : 'admitted_submitted',
        chat: { sessionId: fault === 'send-other-session' ? r2 : chat,
          epoch: fault === 'send-bad-epoch' ? 'invalid epoch' : fault === 'second-epoch' ? 'new-epoch' : 'fixture-epoch' } } })
    }
    case 'agent.wait':
      assert.deepEqual(params, { requestId: req, timeoutMs: 60000 })
      if (fault === 'stop-after-wait') return new Promise(() => {})
      return envelope({ requestId: req, orcaSessionId: chat,
        ...(fault === 'wait-timeout' || (fault === 'wait-timeout-once' && waits === 0) ? { status: 'timed_out' } :
          { status: 'done', outcome: 'success', turn: fault === 'wait-shared' ? 'shared' : 'own' }) })
    default: throw Error('unexpected flow command')
  }
}

async function sessionMatrix({ agent, makeAdapter, putFixture, counts, fingerprints, authority, fail }) {
  const scenarios = []
  const add = (names, expected, options = {}) => names.forEach((name) => scenarios.push({ name, expected, ...options }))
  add(['group-history-two-turns', 'empty-two-turns', 'omitted-unrelated-two-turns'], [1, 2, 2, 6, 2], { turns: 2 })
  // A fake service can erase its own history or fabricate a field the fixed old route never provides.
  add(['negative-hidden-history', 'negative-legacy-operation'], [1, 1, 1, 4, 1], { turns: 1 })
  add(['members-delayed-1', 'members-delayed-2', 'members-delayed-3'], [1, 1, 1, 4, 1], { turns: 1 })
  add(['wait-timeout-once'], [1, 1, 1, 4, 2], { turns: 1 })
  add(['first-list-instance', 'other-owner', 'unprovable-owner', 'malformed-owner', 'cancel-launch',
    'first-roster-collision', 'first-id-collision', 'other-bot-host', 'worktree-archived', 'worktree-address',
    'worktree-lineage', 'worktree-path',
    'previous-members-error', 'previous-members-shape', 'previous-members-too-many', 'previous-members-duplicate',
    'previous-members-truncated', 'previous-forged-group', 'previous-duplicate-group',
    'capability-0', 'capability-1', 'capability-2'], [0, 0, 0, 0, 0])
  add(['previous-session-id', 'previous-prefixed-id', 'previous-closed-id', 'claimed', 'retired', 'terminal', 'launch-other-key',
    'launch-bad-handle', 'launch-bad-receipt', 'launch-group-id', 'launch-warning', 'launch-replayed', 'launch-meta',
    'launch-bad-id', 'launch-lost', 'launch-error-envelope', 'launch-after-instance', 'capability-3', 'legacy-bad-id',
    'launch-invalid-id', 'launch-wrong-tab', 'launch-no-handle', 'launch-no-receipt', 'launch-invalid-operation',
    'cancel-after-launch', 'after-launch-owner', 'after-launch-provider', 'next-members-error', 'missing-member',
    'other-member', 'other-member-owner', 'duplicate-new-member', 'home-member', 'closed-member',
    'show-other-host', 'show-other-key', 'show-other-agent', 'show-missing', 'show-multiple', 'clear-successor'], [1, 0, 0, 0, 0])
  add(['read-other-source', 'read-other-id', 'read-limited', 'read-working', 'read-unknown'], [1, 0, 0, 1, 0])
  for (const at of [1, 2, 3]) add(['nonempty-', 'truncated-', 'paged-', 'partial-'].map((name) => name + at), [1, 0, 0, at, 0])
  add(['cancel-final', 'revoke-final-guard'], [1, 0, 0, 3, 0])
  add(['lost-ipc-submit'], [1, 1, 0, 3, 0])
  add(['lost-send', 'stop-after-send', 'send-other-id', 'send-other-session', 'send-queued', 'send-bad-epoch',
    'send-after-instance'], [1, 1, 1, 3, 0])
  add(['stop-after-wait', 'wait-shared'], [1, 1, 1, 3, 1])
  add(['wait-timeout'], [1, 1, 1, 3, 5])
  add(['second-epoch'], [1, 2, 2, 5, 1])
  const failures = []
  const totals = Array(7).fill(0)
  for (const { name, expected, turns = 0 } of scenarios) {
    const controller = new AbortController()
    let invalidations = 0
    const f = putFixture(agent, name === 'second-epoch' ? '' : name, {
      missing: name.startsWith('members-delayed-') ? Number(name.at(-1)) : 0,
      oldIds: name === 'omitted-unrelated-two-turns' ? 'omitted' : name === 'group-history-two-turns' ? 'mixed' : '',
      onCall: (method) => {
        if ((name === 'stop-after-send' && method === 'agent.send') ||
            (name === 'stop-after-wait' && method === 'agent.wait') ||
            (name === 'cancel-after-launch' && method === 'agent.launchReplay')) controller.abort()
      }
    })
    const adapter = makeAdapter(new Set(name === 'retired' ? [chat] : []),
      new Set(name === 'claimed' ? [chat] : []), () => { invalidations++ })
    const guard = () => { if (controller.signal.aborted) fail('stopped') }
    const canLaunch = async () => {
      if (name === 'cancel-launch') controller.abort()
      return guard
    }
    const canSend = async () => {
      if (name === 'cancel-final') controller.abort()
      if (name === 'revoke-final-guard') return () => fail('stopped')
      return guard
    }
    let error
    let proved = 0
    try {
      const proof = await adapter.resolve(bot, folder, agent, authority, controller.signal, guard)
      const session = await adapter.createEmpty(proof, authority, controller.signal, guard, canLaunch)
      for (let turn = 0; turn < (turns === 2 || name === 'second-epoch' ? 2 : 1); turn++) {
        assert.equal(session.id, chat)
        if (turn && name === 'second-epoch') f.fault = name
        const before = await adapter.page(proof, session, authority, controller.signal, guard)
        const { final, reply } = await adapter.send(proof, session, before, privateText, authority, controller.signal, guard, canSend)
        assert.equal(before.entries.length, turn * 2)
        assert.deepEqual(fingerprints(before), session.last)
        assert.equal(reply, replyText)
        assert.equal(final.entries.length, (turn + 1) * 2)
        const next = fingerprints(final)
        assert.deepEqual(next.slice(0, session.last.length), session.last)
        session.last = next
        proved++
      }
    } catch (caught) { error = caught }
    try {
      if (turns) {
        if (error) throw error
        assert.equal(proved, turns)
        assert.equal(invalidations, 0)
      } else {
        if (['first-roster-collision', 'first-id-collision', 'other-bot-host'].includes(name)) {
          assert.equal(error?.code, 'bot_selection')
          assert.equal(invalidations, 0)
        } else {
          assert.ok(['unproven', 'bot_folder', 'rebind_required', 'review_required', 'stopped'].includes(error?.code),
            'expected a controlled refusal')
        }
        assert.equal(proved, name === 'second-epoch' ? 1 : 0)
      }
      const actual = counts(f)
      assert.deepEqual(f.invalidCalls, [])
      assert.deepEqual(actual, [...expected, expected[1] * privateBytes, expected[2] * privateBytes])
      if (name === 'group-history-two-turns') {
        assert.equal(f.inputs.size, 2)
        assert.equal(f.chats, 8)
      }
      if (name.startsWith('members-delayed-')) assert.equal(f.chats, 5 + Number(name.at(-1)))
      if (name === 'missing-member' || name === 'other-member') assert.equal(f.chats, 5)
      if (['capability-3', 'legacy-bad-id', 'negative-legacy-operation', 'launch-invalid-operation'].includes(name))
        assert.ok(f.calls.includes('agent.launch'))
      else assert.ok(!f.calls.includes('agent.launch'))
      if (name === 'after-launch-owner') assert.equal(invalidations, 0)
      actual.forEach((value, i) => { totals[i] += value })
    } catch (assertion) {
      failures.push(agent + '/' + name + ' observed ' + counts(f).join('/') + ' ' +
        (error?.code ?? 'completed') + ': ' + assertion.message.split('\n')[0])
    }
  }
  assert.deepEqual(failures, [], 'parent IPC and raw-service scenario failures')
  return { agent, cases: scenarios.length, totals }
}

function childCode() {
  const source = readFileSync(resolve(__dirname, '../src/cli-transport.ts'), 'utf8')
  const marker = 'export const CLI_CHILD = String.raw' + String.fromCharCode(96)
  const start = source.indexOf(marker)
  assert.ok(start >= 0)
  const end = source.indexOf(String.fromCharCode(96), start + marker.length)
  assert.ok(end > start)
  return source.slice(start + marker.length, end)
}

function env() {
  return { HOME: signedHome, TMPDIR: process.env.TMPDIR, PATH: '/usr/bin:/bin', LANG: 'en_US.UTF-8' }
}

function run(method, values, fixture = '', turn = 0, fresh = false) {
  const info = lstatSync(rootDir, { bigint: true })
  const args = ['--no-global-search-paths', '--require', __filename, '-e', childCode()]
  assert.equal(args.join(' ').includes(plain), false)
  assert.equal(args.join(' ').includes(hint), false)
  const child = spawn(process.execPath, args, { shell: false, env: env(), cwd: '/', stdio: ['pipe', 'pipe', 'pipe', 'ipc'] })
  let out = '', err = '', ready = 0, writes = 0, textBytes = 0
  const methods = []
  child.stdout.on('data', (value) => { out += value })
  child.stderr.on('data', (value) => { err += value })
  child.on('message', (signal) => {
    if (signal.observed) { methods.push(signal.observed); return }
    assert.deepEqual(signal, { ready: true })
    assert.equal(++ready, 1)
    if (fixture === 'revoked') { child.stdin.end(); child.disconnect(); return }
    child.stdin.end(JSON.stringify({ method, values, permit: fixture === 'wrong-permit' ? 'other' : consent }))
    writes++
    if (method === 'send') textBytes += Buffer.byteLength(values.text)
  })
  child.send({ mode: method === 'preflight' ? 'preflight' : 'invoke', parent: process.pid + (fixture === 'bad-parent' ? 1 : 0),
    desktopPid: process.ppid, uid: process.getuid(), home: signedHome, dev: String(info.dev),
    ino: fixture === 'bad-root' ? '0' : String(info.ino), runtimeId: r1, permit: consent, fixture, turn, fresh,
    agent: values.agent === 'claude' ? 'claude' : 'codex' })
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      child.kill('SIGKILL')
      reject(Error('fixture timeout ' + method + ' ' + fixture + ' ' + ready + ' ' + writes + ' ' + methods.length))
    }, 8000)
    child.on('error', reject)
    child.on(fixture === 'revoked' ? 'exit' : 'close', (code) => {
      clearTimeout(timer)
      try {
        assert.equal(err.includes(plain) || err.includes(hint) || out.includes(hint), false)
        const output = out ? JSON.parse(out) : undefined
        resolve({ code, ready, writes, methods, textBytes, value: output?.value, rejection: output?.code })
      } catch (error) { reject(error) }
    })
  })
}

async function worker() {
  assert.ok(process.connected)
  let checks = 0, admitted = 0
  async function good(method, values, turn, fresh) {
    const result = await run(method, values, '', turn, fresh)
    assert.equal(result.code, 0, 'positive ' + method)
    checks++
    if (method === 'send') {
      assert.equal(result.methods.filter((name) => name === 'agent.send').length, 1)
      admitted++
    }
    return result.value
  }
  assert.equal(await good('preflight', {}), r1)
  assert.equal((await good('worktree', workspace)).id, folderKey)
  assert.deepEqual((await good('chats', target, 0, true)).chats, [])
  assert.equal((await good('launch', { agent: 'codex', folderKey })).sessionId, chat)
  assert.deepEqual((await good('chats', target)).chats, [{ id: chat, home: false, closed: false }])
  assert.equal((await good('show', { id: chat })).places[0].worktreeId, folderKey)
  let page = await good('read', { id: chat }, 0)
  assert.deepEqual(page.entries, [])
  for (const i of [1, 2]) {
    assert.equal((await good('send', { id: chat, text: wrapped(i) }, i)).receipt.requestId, req)
    assert.equal((await good('wait', { requestId: req }, i)).turn, 'own')
    const after = await good('read', { id: chat }, i)
    assert.deepEqual(after.entries.slice(0, page.entries.length), page.entries)
    assert.equal(after.entries.at(-2).text, wrapped(i))
    assert.equal(after.entries.at(-1).text, 'Final ' + i)
    page = after
  }
  for (const fixture of ['before-drift', 'wrong-pid', 'old', 'missing-window', 'down', 'not-ready', 'remote',
    'meta', 'bad-parent', 'bad-root', 'revoked', 'wrong-permit', 'after-drift', 'result-meta', 'sensitive-error']) {
    const bad = await run('send', { id: chat, text: wrapped(1) }, fixture, 1)
    assert.equal(bad.code, 1, fixture)
    assert.equal(bad.value, undefined)
    const crossed = ['after-drift', 'result-meta', 'sensitive-error'].includes(fixture)
    assert.equal(bad.methods.filter((name) => name === 'agent.send').length, crossed ? 1 : 0)
    if (fixture === 'revoked' || fixture === 'before-drift') assert.equal(bad.writes, 0)
    if (fixture === 'wrong-permit' || crossed) {
      assert.equal(bad.writes, 1)
      assert.ok(bad.textBytes > 0)
    }
    checks++
  }
  const oversize = await run('send', { id: chat, text: 'x'.repeat(65536) })
  assert.equal(oversize.code, 1)
  assert.ok(!oversize.methods.includes('agent.send'))
  checks++
  const specs = require(cli + '/specs/index.js').COMMAND_SPECS
  const paths = specs.flatMap((item) => [item.path, ...(item.aliases ?? [])])
  const parser = require(cli + '/arguments/args.js')
  for (const [command, flag] of [
    ['send', '--text-file'], ['send', '--text-stdin'], ['launch', '--prompt-file'], ['launch', '--prompt-stdin']
  ]) {
    const parsed = parser.normalizeCommandPositionals(specs, parser.parseArgs(['agent', command, flag + '=fixture'], paths, specs))
    assert.throws(() => parser.validateCommandAndFlags(specs, parsed))
    checks++
  }
  assert.equal(admitted, 2)
  assert.equal(checks, 33)
  const extra = await providerContract()
  const repair = await repairContract()
  process.send({ checks, admitted, extra, repair })
}

async function parentContract(agent) {
  const { registerHooks, stripTypeScriptTypes } = require('node:module')
  const prefix = pathToFileURL(resolve(__dirname, '../src') + '/').href
  const symbol = 'telegram-private.contract-test-spawn'
  const shim = 'data:text/javascript,export const spawn = globalThis[Symbol.for(' + JSON.stringify(symbol) + ')]'
  const hooks = registerHooks({
    resolve(specifier, context, next) {
      if (context.parentURL === prefix + 'cli-transport.ts' && specifier === 'node:child_process')
        return { url: shim, shortCircuit: true }
      if (context.parentURL?.startsWith(prefix) && specifier.startsWith('.') && !specifier.endsWith('.ts'))
        return next(specifier + '.ts', context)
      return next(specifier, context)
    },
    load(url, context, next) {
      if (url.startsWith(prefix) && url.endsWith('.ts'))
        return { format: 'module', source: stripTypeScriptTypes(readFileSync(fileURLToPath(url), 'utf8'), { mode: 'transform' }),
          shortCircuit: true }
      return next(url, context)
    }
  })
  const info = lstatSync(rootDir, { bigint: true })
  const authority = { home: signedHome, uid: process.getuid(), dev: String(info.dev), ino: String(info.ino),
    desktopPid: process.ppid, runtimeId: r1, release: '1.4.308' }
  let fixture
  globalThis[Symbol.for(symbol)] = (program, args, options) => {
    assert.equal(program, '/Applications/Orca.app/Contents/Helpers/Orca Agents.app/Contents/MacOS/Orca Agents')
    assert.deepEqual(args.slice(0, 2), ['--no-global-search-paths', '-e'])
    assert.equal(args[2], childCode())
    assert.ok(!args.join(' ').includes(privateText) && !Object.values(options.env).includes(privateText))
    const f = fixture
    const child = spawn(process.execPath, [...args.slice(0, 1), '--require', __filename, ...args.slice(1)], {
      ...options, env: { ...options.env, TMPDIR: process.env.TMPDIR }
    })
    f.children++
    child.once('close', () => { f.children-- })
    let inputDigest
    let killing = false
    const send = child.send.bind(child)
    child.send = (frame, callback) => {
      assert.ok(!JSON.stringify(frame).includes(privateText))
      const { fault, agent, turns, launched, reads, chats, missing, oldIds, waits, secondBinding } = f
      return send({ ...frame, flow: { fault, agent, turns, launched, reads, chats, missing, oldIds, waits, secondBinding } }, callback)
    }
    const end = child.stdin.end.bind(child.stdin)
    child.stdin.end = (body) => {
      const input = JSON.parse(body)
      if (input.method === 'send') {
        const { id, text } = input.values
        assert.equal(id, chat)
        assert.equal(Buffer.byteLength(text), privateBytes)
        assert.equal(text.split('\n')[1], privateText)
        f.writes++
        f.bytes += Buffer.byteLength(text)
        inputDigest = createHash('sha256').update(text).digest('hex')
        f.inputs.set(inputDigest, text)
        if (f.fault === 'lost-ipc-submit') {
          killing = true
          assert.equal(child.kill('SIGSTOP'), true)
        }
      } else assert.ok(!body.includes('"text"') && !body.includes(privateText))
      const result = end(body)
      if (killing) child.kill('SIGKILL')
      return result
    }
    const emit = child.emit.bind(child)
    child.emit = (event, payload, ...rest) => {
      if (event === 'message' && payload?.flowAssertion) {
        f.invalidCalls.push(payload.flowAssertion)
        return true
      }
      if (event !== 'message' || !payload?.flowObserved) return emit(event, payload, ...rest)
      const { method, id, bytes, digest } = payload.flowObserved
      f.calls.push(method)
      if (method === 'agent.launch' || method === 'agent.launchReplay') f.launched++
      if (method === 'bots.chats') f.chats++
      if (method === 'agent.show' || method === 'agent.read' || method === 'agent.send') assert.equal(id, ref)
      if (method === 'agent.read') f.reads++
      if (method === 'agent.wait') f.waits++
      if (method === 'agent.send') {
        assert.equal(digest, inputDigest)
        assert.equal(bytes, privateBytes)
        assert.ok(f.inputs.has(digest))
        f.sends++
        f.received += bytes
        f.turns.push(f.inputs.get(digest))
      }
      f.onCall?.(method)
      return true
    }
    return child
  }
  try {
    const { VerifiedCli } = await import(prefix + 'cli-transport.ts')
    const { LocalOrca } = await import(prefix + 'orca-cli.ts')
    const { fail } = await import(prefix + 'types.ts')
    const { fingerprints } = await import(prefix + 'private-session.ts')
    const { createWorker } = await import(prefix + 'worker.ts')
    const putFixture = (agent, fault, { missing = 0, oldIds = 'mixed', onCall, secondBinding = false } = {}) => {
      fixture = { agent, fault, missing, oldIds, onCall, secondBinding, turns: [], inputs: new Map(), calls: [], invalidCalls: [],
        launched: 0, reads: 0, chats: 0, waits: 0, writes: 0, sends: 0, bytes: 0, received: 0, children: 0 }
      return fixture
    }
    const counts = (f) => [f.launched, f.writes, f.sends, f.reads, f.waits, f.bytes, f.received]
    function makeAdapter(retired, claimed, invalidate) {
      const driver = new VerifiedCli(process.ppid, async () => {}, invalidate)
      // Keep the parent limiter, guards, transport and child intact while substituting only OS proof.
      driver.check = async (signal, guard) => {
        guard()
        if (signal.aborted) fail('stopped')
        return authority
      }
      return new LocalOrca(driver, retired, claimed)
    }
    const samples = await sessionMatrix({ agent, makeAdapter, putFixture, counts, fingerprints, authority, fail })
      .then((value) => ({ value }), (error) => ({ error }))
    const queued = await workerMatrix({ agent, makeAdapter, putFixture, counts, createWorker })
      .then((value) => ({ value }), (error) => ({ error }))
    for (const error of [samples.error, queued.error]) if (error) process.stderr.write(String(error.message) + '\n')
    assert.ok(samples.value && queued.value, agent + ' delivery regression failures')
    return { sessions: samples.value, worker: queued.value, privateBytes }
  } finally {
    delete globalThis[Symbol.for(symbol)]
    hooks.deregister()
  }
}

async function workerMatrix({ agent, makeAdapter, putFixture, counts, createWorker }) {
  const rejectedOwner = ['other-owner', 'unprovable-owner', 'malformed-owner']
  const queueScenarios = [
    ['launch-lost', [1, 0, 0, 0, 0], 1], ['after-launch-provider', [1, 0, 0, 0, 0], 1],
    ['stop-launch', [1, 0, 0, 0, 0], 1], ['nonempty-3', [1, 0, 0, 3, 0], 4],
    ['stop-final-proof', [1, 0, 0, 3, 0], 4], ['stop-after-send', [1, 1, 1, 3, 0], 4],
    ['stop-after-wait', [1, 1, 1, 3, 1], 4], ['stop-final-read', [1, 1, 1, 4, 1], 5],
    ['launch-error-envelope', [1, 0, 0, 0, 0], 1], ['truncated-1', [1, 0, 0, 1, 0], 2],
    ['paged-2', [1, 0, 0, 2, 0], 3], ['partial-3', [1, 0, 0, 3, 0], 4], ['truncated-4', [1, 1, 1, 4, 1], 5],
    ['after-launch-owner', [1, 0, 0, 0, 0], 1]
  ]
  const failures = []
  const summary = { agent, passed: 0, queued: 0, outgoing: 0, outgoingBytes: 0, totals: Array(7).fill(0) }
  for (const [name, expected, memberCalls] of [['group-history-two-turns', [1, 2, 2, 6, 2], 10],
    ...[...rejectedOwner, 'owner-after-selection'].map((name) => [name, [0, 0, 0, 0, 0], 0]), ...queueScenarios]) {
    const positive = name === 'group-history-two-turns'
    const ownerFault = rejectedOwner.includes(name) || name === 'owner-after-selection'
    let stop
    let stopped = false
    const f = putFixture(agent, ownerFault ? name : '', { secondBinding: positive, onCall(method) {
      if ((name === 'stop-launch' && method === 'agent.launchReplay') ||
          (name === 'stop-final-proof' && method === 'agent.read' && f.reads === 3) ||
          (name === 'stop-final-read' && method === 'agent.read' && f.reads === 4) ||
          (name === 'stop-after-send' && method === 'agent.send') ||
          (name === 'stop-after-wait' && method === 'agent.wait')) {
        stopped = true
        void stop()
      }
    } })
    const stored = new Map()
    const secrets = new Map()
    const handlers = new Map()
    const lines = new Map()
    const posts = []
    const writes = { storage: 0, secrets: 0, getMe: 0, webhook: 0, poll: 0, outgoing: [], afterStop: 0 }
    const now = 1800000000
    let invalidations = 0
    const retired = new Set()
    const orca = makeAdapter(retired, new Set(), () => { invalidations++ })
    const tap = async (op) => { (await op.before?.())?.(); op.guard() }
    const telegram = {
      async getMe(token, op) { await tap(op); writes.getMe++; return token.split(':')[0] },
      async assertNoWebhook(_, op) { await tap(op); writes.webhook++ },
      async poll(token, input, op) {
        await tap(op)
        writes.poll++
        if (!input.timeout) return { date: now, updates: [] }
        const wireId = token.split(':')[0]
        return new Promise((resolve) => {
          const abort = () => finish({ date: now, updates: [] })
          const finish = (page) => {
            op.signal.removeEventListener('abort', abort)
            lines.delete(wireId)
            resolve(page)
          }
          lines.set(wireId, finish)
          op.signal.addEventListener('abort', abort, { once: true })
          if (op.signal.aborted) abort()
        })
      },
      async sendText(binding, text, sequence, op) {
        await tap(op)
        if (stopped) writes.afterStop++
        writes.outgoing.push([binding.target.bot, binding.ownerId, sequence, text])
      },
      async sendDocument() { assert.fail('queue must never emit a document') }
    }
    const plugin = createWorker({ telegram, orca, retired, now: () => 0, wall: () => now * 1000 })
    const host = {
      storage: { get: async (key) => structuredClone(stored.get(key) ?? null),
        set: async (key, value) => { writes.storage++; stored.set(key, structuredClone(value)) }, onDidChange() {} },
      secrets: { get: async (key) => secrets.get(key) ?? null,
        set: async (key, value) => { writes.secrets++; secrets.set(key, value) }, delete: async (key) => { secrets.delete(key) } },
      settings: { get: async () => 'en', onDidChange() {} },
      panels: { handle: (key, handler) => handlers.set(key, handler), post: (_, snapshot) => posts.push(snapshot) },
      commands: { register() {} }
    }
    const call = (key, input, contributionId = 'telegram-private') => handlers.get('private.' + key)(input, {
      panel: { id: 'synthetic-panel', contributionId, surface: 'panel' }, signal: new AbortController().signal
    })
    const good = async (key, input) => {
      const response = await call(key, input)
      assert.equal(response.ok, true, key + ' ' + response.code)
      return response.value
    }
    const eventually = async (expect, stage) => {
      const deadline = performance.now() + 18000
      while (performance.now() < deadline) {
        if (await expect()) return
        await new Promise((done) => setTimeout(done, 5))
      }
      assert.fail('synthetic Worker deadline ' + stage)
    }
    const setup = async (target, user, wireId) => {
      const picked = await good('resolveBot', { bot: target.bot, folder: target.folder, agent })
      const { id } = await good('bind', { selection: picked.selection, ownerId: user, token: wireId + ':' + 'A'.repeat(25) })
      const reviewed = await good('review', { id })
      await good('start', { id, ticket: reviewed.ticket, ownerId: user })
      await eventually(() => lines.has(wireId), 'first waiting poll')
      return id
    }
    const enqueue = (...sequences) => {
      assert.ok(lines.has('123'))
      lines.get('123')({ date: now + 2, updates: sequences.map((sequence) => ({ update_id: sequence,
        message: { message_id: sequence, date: now + 1, from: { id: 321, is_bot: false },
          chat: { id: 321, type: 'private' }, text: privateText } })) })
    }
    try {
      await plugin.default(host)
      await good('preflight')
      assert.deepEqual(await call('resolveBot', { bot, folder, agent }, 'unrelated-panel'), { ok: false, code: 'denied' })
      if (ownerFault) {
        const snapshot = await good('state')
        const before = [writes.storage, writes.secrets, writes.getMe, writes.webhook, writes.poll]
        if (name === 'owner-after-selection') {
          const picked = await good('resolveBot', { bot, folder, agent })
          f.fault = 'other-owner'
          assert.deepEqual(await call('bind', { selection: picked.selection, ownerId: '321', token: '123:' + 'A'.repeat(25) }),
            { ok: false, code: 'rebind_required' })
        } else {
          assert.deepEqual(await call('resolveBot', { bot, folder, agent }), { ok: false, code: 'bot_folder' })
        }
        assert.deepEqual([writes.storage, writes.secrets, writes.getMe, writes.webhook, writes.poll], before)
        assert.deepEqual((await good('state')).bindings, snapshot.bindings)
        assert.equal((await good('state')).compatibility, 'ready')
      } else {
        const otherId = positive ? await setup(otherTarget, '321', '456') : undefined
        const id = await setup(target, '321', '123')
        stop = () => call('stop', { id })
        const storedForRun = [writes.storage, writes.secrets, writes.getMe, writes.webhook]
        f.fault = name
        if (positive) {
          enqueue(1)
          await eventually(() => writes.outgoing.length === 1 && lines.has('123'), 'first reply and fresh poll')
          assert.deepEqual(counts(f), [1, 1, 1, 4, 1, privateBytes, privateBytes])
          enqueue(2)
          await eventually(() => writes.outgoing.length === 2 && lines.has('123'), 'second reply and fresh poll')
          assert.deepEqual(writes.outgoing, [[botId, '321', 1, replyText], [botId, '321', 2, replyText]])
          assert.equal(f.inputs.size, 2)
          const state = await good('state')
          assert.equal(state.compatibility, 'ready')
          assert.equal(state.bindings.find((slot) => slot.id === otherId)?.state, 'listening')
          assert.equal(state.bindings.find((slot) => slot.id === id)?.hasSession, true)
          assert.equal(invalidations, 0)
          // Changing the directory ownership after a successful bind must fail re-review locally.
          await good('stop', { id })
          f.fault = 'other-owner'
          assert.deepEqual(await call('review', { id }), { ok: false, code: 'rebind_required' })
          assert.equal((await good('state')).compatibility, 'ready')
          assert.equal((await good('state')).bindings.find((slot) => slot.id === otherId)?.state, 'listening')
        } else {
          enqueue(1, 2)
          assert.ok(lines.size <= 1)
          await eventually(async () => {
            const current = (await good('state')).bindings.find((slot) => slot.id === id)
            return ['blocked', 'stopped'].includes(current?.state) && !current.hasSession && current.pendingCount === 0 &&
              !lines.has('123') && f.children === 0
          }, 'lost proof clears both jobs')
          assert.ok(posts.some((snapshot) => snapshot.bindings.some((slot) => slot.id === id && slot.pendingCount === 2)))
          assert.deepEqual(writes.outgoing, [])
          assert.equal(writes.afterStop, 0)
          summary.queued++
        }
        assert.deepEqual([writes.storage, writes.secrets, writes.getMe, writes.webhook], storedForRun)
      }
      const actual = counts(f)
      assert.deepEqual(f.invalidCalls, [])
      assert.deepEqual(actual, [...expected, expected[1] * privateBytes, expected[2] * privateBytes])
      assert.equal(f.chats, memberCalls)
      assert.equal(writes.outgoing.length, positive ? 2 : 0)
      summary.outgoing += writes.outgoing.length
      summary.outgoingBytes += writes.outgoing.reduce((sum, row) => sum + Buffer.byteLength(row[3]), 0)
      actual.forEach((value, i) => { summary.totals[i] += value })
      summary.passed++
    } catch (error) {
      const slots = posts.at(-1)?.bindings.map((slot) => [slot.state, slot.lastCode, slot.pendingCount]) ?? []
      failures.push(agent + '/' + name + ' observed ' + counts(f).join('/') + ' ' + error.message.split('\n')[0] +
        ' states=' + JSON.stringify(slots) + ' finalCalls=' + f.calls.slice(-10).join(','))
    } finally {
      plugin.deactivate()
      // All fake polls are abortable. Finish draining any issued child before changing fixtures.
      await eventually(() => f.children === 0 && !lines.size, 'cleanup')
    }
  }
  assert.deepEqual(failures, [], 'real Worker dispatch and authorization failures')
  return summary
}

async function repairContract() {
  const scenarios = [
    ['chats', target, 'group-history', 0, undefined],
    ['chats', { ...target, agent: 'claude' }, 'group-history', 0, undefined],
    ['chats', target, 'duplicate-group', 1, undefined],
    ['chats', target, 'forged-group', 1, undefined],
    ['chats', target, 'group-thread', 1, undefined],
    ['worktree', workspace, 'other-owner', 0, 'bot_folder'],
    ['worktree', workspace, 'unprovable-owner', 0, 'bot_folder'],
    ['worktree', workspace, 'malformed-owner', 0, 'bot_folder'],
    ['worktree', workspace, 'final-owner', 1, undefined],
    ['launch', { folderKey, agent: 'codex' }, 'launch-error-envelope', 1, undefined],
    ['launch', { folderKey, agent: 'claude' }, 'launch-error-envelope', 1, undefined],
    ['launch', { folderKey, agent: 'claude' }, 'launch-group-id', 1, undefined],
    ['show', { id: openGroup }, 'forged-destination', 1, undefined],
    ['read', { id: openGroup }, 'forged-destination', 1, undefined],
    ['send', { id: openGroup, text: wrapped(1) }, 'forged-destination', 1, undefined],
    ['read', { id: chat }, 'read-truncated', 1, undefined],
    ['read', { id: chat }, 'read-paged', 1, undefined],
    ['read', { id: chat }, 'read-explicit-complete', 0, undefined]
  ]
  const failures = []
  for (const [method, values, fixture, code, rejection] of scenarios) {
    try {
      const actual = await run(method, values, fixture)
      assert.equal(actual.code, code)
      assert.equal(actual.rejection, rejection)
      if (fixture === 'group-history') {
        const rows = actual.value.chats
        assert.deepEqual(rows.slice(1), history.map(({ id, home, closed }) => ({
          id: id.replace(/^orca_session_id:/, ''), home, closed
        })))
        assert.deepEqual(actual.methods, ['bots.list', 'bots.chats'])
      }
      if (fixture === 'forged-destination') assert.deepEqual(actual.methods, [])
    } catch {
      failures.push(method + ':' + fixture)
    }
  }
  assert.deepEqual(failures, [], 'targeted raw-contract failures')
  return scenarios.length
}

async function providerContract() {
  let count = 0
  const meta = { selector: bot, folder, agent: 'codex' }
  async function expect(method, values, fixture, outcome, methods) {
    const reply = await run(method, values, fixture)
    assert.equal(reply.code, outcome === 'hard' ? 1 : 0, fixture)
    if (outcome !== 'hard' && outcome !== 'ok' && outcome !== 'session') assert.equal(reply.rejection, outcome, fixture)
    else assert.equal(reply.rejection, undefined, fixture)
    if (outcome === 'session') assert.equal(reply.value, null, fixture)
    else if (outcome !== 'ok') assert.equal(reply.value, undefined, fixture)
    assert.deepEqual(reply.methods, methods, fixture)
    assert.equal(reply.textBytes, 0)
    count++
    return reply.value
  }
  for (const agent of ['claude', 'codex']) {
    for (const selector of [bot, botId]) {
      const observed = await expect('target', { ...meta, agent, selector }, '', 'ok', ['bots.list'])
      assert.deepEqual(observed, { ...target, agent })
    }
    for (const fault of ['history-missing', 'history-null', '']) {
      const shown = await expect('worktree', workspace, fault, 'ok', ['worktree.show'])
      assert.deepEqual(shown, { id: folderKey, path: targetPath, displayName: bot, hostId: 'local', environment: 'local', botOwned: true })
    }
    const reply = await expect('launch', { agent, folderKey }, '', 'ok', ['status.get', 'agent.launchReplay'])
    assert.deepEqual(reply, { kind: 'structured', sessionId: chat, worktreeId: folderKey })
  }
  const soft = {
    missing: 'bot_selection', 'missing-bot': 'bot_selection', 'same-id': 'bot_selection',
    'same-name': 'bot_selection', 'same-folder': 'bot_selection', 'same-folder-key': 'bot_selection',
    'id-name-collision': 'bot_selection', 'self-collision': 'bot_selection',
    disabled: 'bot_unavailable', paused: 'bot_unavailable', 'paused-missing': 'bot_unavailable',
    'paused-number': 'bot_unavailable', 'remote-host': 'bot_selection', 'unknown-agent': 'bot_provider',
    'missing-agent': 'bot_unavailable', 'missing-folder-key': 'bot_unavailable', 'dot-folder-key': 'bot_unavailable',
    'long-folder-key': 'bot_unavailable', 'other-provider': 'bot_provider'
  }
  for (const [fault, outcome] of Object.entries(soft)) {
    await expect('target', { ...meta, selector: fault === 'missing' ? 'Missing' : botId }, fault, outcome, ['bots.list'])
  }
  // A locked member check proves the same canonical ID before making the second call.
  await expect('chats', { ...target, agent: 'claude-extra' }, '', 'hard', [])
  for (const fault of ['list-meta', 'missing-list-meta', 'same-name', 'paused']) {
    await expect('chats', target, fault, soft[fault] || 'hard', ['bots.list'])
  }
  for (const fault of ['duplicate-members', 'bad-member', 'oversize-members', 'changed-member-owner', 'truncated-chats']) {
    await expect('chats', target, fault, 'hard', ['bots.list', 'bots.chats'])
  }
  const many = await expect('chats', target, 'max-members', 'ok', ['bots.list', 'bots.chats'])
  assert.equal(many.chats.length, 10000)
  for (const fault of ['list-meta', 'missing-list-meta', 'proof-after-drift', 'oversize-roster', 'sparse-roster',
    'nested-field', 'long-bot-name', 'reentrant']) {
    await expect('target', { ...meta, selector: botId }, fault, 'hard', ['bots.list'])
  }
  for (const [fault, selector] of [['max-roster', botId], ['max-folder-key', botId], ['max-bot-name', '甲'.repeat(64)]]) {
    await expect('target', { ...meta, selector }, fault, 'ok', ['bots.list'])
  }
  for (const [fault, outcome] of [['raw-remote', 'hard'], ['inner-owner', 'bot_folder'], ['display-mismatch', 'bot_folder'],
    ['selector-not-found', 'bot_folder'], ['selector-ambiguous', 'bot_folder']]) {
    await expect('worktree', workspace, fault, outcome, ['worktree.show'])
  }
  for (const selector of ['', 'x'.repeat(101), ' x ', '--all', '--', 'bad\n', 'a:b', 'a/b', 'a\x00', 'a\u200b', null, ['bad']]) {
    await expect('target', { ...meta, selector }, 'input', 'hard', [])
  }
  for (const value of ['a'.repeat(65), '../test', 'bad--word', 'UPPER']) {
    await expect('target', { ...meta, folder: value }, 'input', 'hard', [])
  }
  await expect('target', { ...meta, extra: 'duplicate' }, 'input', 'hard', [])
  await expect('target', { ...meta, selector: 'x'.repeat(100) }, 'valid-selector', 'bot_selection', ['bots.list'])
  await expect('target', { ...meta, folder: 'a'.repeat(64) }, 'valid-folder', 'bot_folder', ['bots.list'])
  for (const agent of ['codex', 'claude']) {
    const launch = { agent, folderKey }
    for (const fault of [0, 1, 2]) await expect('launch', launch, 'capability-' + fault, 'hard', ['status.get'])
    await expect('launch', launch, 'capability-3', 'hard', ['status.get', 'agent.launch'])
    for (const fault of ['bad-handle', 'prefixed-launch-id', 'bad-launch-receipt', 'launch-other-key',
      'missing-launch-receipt', 'explicit-replay', 'launch-meta', 'bad-launch-id', 'launch-lost']) {
      await expect('launch', launch, fault, 'hard', ['status.get', 'agent.launchReplay'])
    }
    for (const fault of ['unexpected-terminal', 'launch-warning']) {
      await expect('launch', launch, fault, 'session', ['status.get', 'agent.launchReplay'])
    }
  }
  await expect('show', { id: chat }, 'wrong-pane', 'session', ['agent.show'])
  return count
}

async function desktop() {
  mkdirSync(rootDir, { recursive: true, mode: 0o700 })
  mkdirSync(targetPath, { recursive: true, mode: 0o700 })
  mkdirSync(join(signedHome, '.orca', 'bots', otherTarget.folder), { recursive: true, mode: 0o700 })
  const finished = await Promise.all(['baseline', 'claude', 'codex'].map((name) => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--no-global-search-paths', __filename, 'worker', name], {
      env: env(), shell: false, stdio: ['ignore', 'ignore', 'inherit', 'ipc']
    })
    let result
    child.on('message', (value) => { result = value })
    child.on('close', (code) => resolve({ name, code, result }))
    child.on('error', reject)
  })))
  assert.deepEqual(finished.filter(({ code, result }) => code !== 0 || !result).map(({ name }) => name), [])
  const [legacy, ...flow] = finished.map(({ result }) => result)
  assert.equal(legacy.checks, 33)
  assert.equal(legacy.admitted, 2)
  assert.ok(legacy.extra > 0)
  console.log(JSON.stringify({ ok: true, ...legacy, flow, committedButSuppressed: 3, argvLeaks: 0 }))
}

if (require.main !== module) mockClient()
else if (process.argv[2] === 'worker') {
  const name = process.argv[3]
  assert.ok(['baseline', 'claude', 'codex'].includes(name))
  const work = name === 'baseline' ? worker() : parentContract(name).then((result) => process.send(result))
  work.then(() => process.disconnect(), (error) => { console.error(error.message); process.exit(1) })
} else desktop().catch((error) => { console.error(error.message); process.exitCode = 1 })
