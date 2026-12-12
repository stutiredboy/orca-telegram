'use strict'

// Run only inside the documented isolated, network- and home-denied test environment.
const assert = require('node:assert/strict')
const { spawn } = require('node:child_process')
const { lstatSync, mkdirSync, readFileSync, realpathSync } = require('node:fs')
const { join, resolve } = require('node:path')
const os = require('node:os')

const cli = '/Applications/Orca.app/Contents/Resources/app.asar.unpacked/out/cli'
const r1 = '00000000-0000-4000-8000-000000000001'
const r2 = '00000000-0000-4000-8000-000000000002'
const chat = '10000000-0000-4000-8000-000000000001'
const folderKey = 'folder:fixture'
const ref = 'orca_session_id:' + chat
const req = '20000000-0000-4000-8000-000000000001'
const plain = '--你好🙂\n"a quoted value" $HOME \u0027single quotes\u0027'
const hint = 'fixture-only-error-text'
const bot = 'Example Bot'
const consent = 'a'.repeat(32)
const signedHome = process.env.HOME
const rootDir = join(signedHome, 'Library', 'Application Support', 'orca')
const targetPath = join(signedHome, '.orca', 'bots', 'fixture')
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
      const fixture = frame.fixture
      const shadow = fixture === 'before-drift' || (fixture === 'after-drift' && sent)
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
    async call(method, params) {
      process.send({ observed: method })
      assert.equal(process.argv.join(' ').includes(plain), false)
      assert.ok(!Object.values(process.env).includes(plain))
      const turn = frame.turn
      switch (method) {
        case 'worktree.show':
          assert.equal(params.matchFolderWorkspaces, true)
          assert.ok([folderKey, 'path:' + targetPath].includes(params.worktree))
          return envelope({ worktree: { id: folderKey, path: targetPath, hostId: 'local', createdWithAgent: 'codex' } })
        case 'bots.list': return envelope({ bots: [{ id: 'example-bot', name: bot }] })
        case 'bots.chats':
          assert.equal(params.botId, 'example-bot')
          assert.equal(params.all, true)
          return envelope({ bot, chats: frame.fresh ? [] : [row()] })
        case 'status.get':
          return envelope({ capabilities: ['agent.launch.v2', 'agent.launch.surface.v1',
            'agent.launch.local-presentation.v1', 'agent.launch.replay-required.v1'] })
        case 'agent.launchReplay':
          assert.equal(Object.hasOwn(params, 'prompt'), false)
          assert.equal(params.target.worktree, folderKey)
          assert.equal(params.agent, 'codex')
          assert.equal(params.surface, 'chat')
          return envelope({ outcome: { kind: 'structured', sessionId: chat }, worktreeId: folderKey })
        case 'agent.show':
          assert.equal(params.id, ref)
          return envelope({ kind: 'chat', orcaSessionId: chat, places: [{ kind: 'chat', orcaSessionId: chat,
            worktreeId: folderKey, agent: 'codex', hostId: 'local', title: hint }] })
        case 'agent.read': {
          assert.equal(params.id, ref)
          assert.equal(params.limit, 100)
          const entries = []
          for (let i = 1; i <= turn; i++) entries.push(entry('user', wrapped(i)), entry('assistant', 'Final ' + i))
          return envelope({ kind: 'chat', orcaSessionId: chat, agent: 'codex', source: 'chat',
            limited: false, entries, ...(entries.length ? { state: 'done' } : {}) })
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
  require.cache[key] = { loaded: true, exports: { RuntimeClient: Fake } }
  assert.equal(require(key).RuntimeClient, Fake)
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
  let out = '', err = '', ready = 0, writes = 0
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
  })
  child.send({ mode: method === 'preflight' ? 'preflight' : 'invoke', parent: process.pid + (fixture === 'bad-parent' ? 1 : 0),
    desktopPid: process.ppid, uid: process.getuid(), home: signedHome, dev: String(info.dev),
    ino: fixture === 'bad-root' ? '0' : String(info.ino), runtimeId: r1, permit: consent, fixture, turn, fresh })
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
        resolve({ code, ready, writes, methods, value: out ? JSON.parse(out).value : undefined })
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
  assert.equal((await good('worktree', { selector: 'path:' + targetPath })).id, folderKey)
  assert.deepEqual((await good('chats', { bot }, 0, true)).chats, [])
  assert.equal((await good('launch', { agent: 'codex', folderKey })).sessionId, chat)
  assert.deepEqual((await good('chats', { bot })).chats, [{ id: chat, home: false, closed: false }])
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
  process.send({ checks, admitted })
}

function desktop() {
  mkdirSync(rootDir, { recursive: true, mode: 0o700 })
  const child = spawn(process.execPath, ['--no-global-search-paths', __filename, 'worker'], {
    env: env(), shell: false, stdio: ['ignore', 'ignore', 'inherit', 'ipc']
  })
  let result
  child.on('message', (value) => { result = value })
  child.on('close', (code) => {
    assert.equal(code, 0)
    assert.deepEqual(result, { checks: 33, admitted: 2 })
    console.log(JSON.stringify({ ok: true, ...result, committedButSuppressed: 3, argvLeaks: 0 }))
  })
}

if (require.main !== module) mockClient()
else if (process.argv[2] === 'worker') worker().then(() => process.disconnect(), (error) => {
  console.error(error.message)
  process.exit(1)
})
else desktop()
