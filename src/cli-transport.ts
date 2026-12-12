import { spawn, type ChildProcess } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { lstat, realpath, readFile } from 'node:fs/promises'
import { userInfo } from 'node:os'
import { join, resolve } from 'node:path'
import { BridgeError, fail, record, type Guard } from './types'

const APP = '/Applications/Orca.app'
const CONTENTS = APP + '/Contents'
const DESKTOP = CONTENTS + '/MacOS/Orca'
const HELPER = CONTENTS + '/Helpers/Orca Agents.app/Contents/MacOS/Orca Agents'
const CLI = CONTENTS + '/Resources/app.asar.unpacked/out/cli'
const SIGNATURE = 'anchor apple generic and identifier "com.stablyai.orca" and certificate leaf[subject.OU] = "6CX3WHS9HZ"'
const RELEASE = '1.4.308'
const DIGESTS = {
  'index.js': 'db7dbc835a24d808e6825abca798aa67576b5ec2ce476d9b3c2a770f7534120f',
  'cli-main.js': 'eb8f3adcbd5707d774b41951732b1c4d8810da836601834790042df543032c7b',
  'arguments/args.js': 'c28413c393c04f85603736f594f34ceadadb6fd63ba5b7e3b9ab6143580a2d8a',
  'agents/agent-launch-request.js': 'b9188e80b56a757e4e76f87ca1f4f7e02b621003aadafa51c9906b2b69f16d38',
  'agents/agent-send-wait.js': 'f913e4bc13aa64cf4fc6bbd2a0cff87b842ad8b7678970892428571d4d657743',
  'agents/agent-conversations.js': 'dd10ec456e5167f310fb4ca266efb062dc4a35b316d67692fcc753837f37a731',
  'bots/bot.js': '7b40abeb4340d3e71cea983b70cb3fd0d57daf787ddaedc11a3411e84baa8a08',
  'runtime/status/status.js': '2b9d1374b46e7eabfeda3cd707a06454eca741e874368d66ea7ce1a724655eb8',
  'runtime/commands/cli-lifecycle-handlers.js': '18e62c2c1c4d487101635061eeb958a1d04c0a2d0e894ba95c8d6ea068a93df7',
  'runtime/client.js': 'b203a31cc222799b416befa3828bb924b8fe75f219eaa783da9b33615c3c63f0',
  'runtime/profile/metadata.js': '16a87468d6151d6e0730deffd8f60fa330c252394cac782eb303062ab13479b4',
  'runtime/connection/local-runtime-send.js': '53884d1ba5b0cdfae4c0d114439645c7a1b7841cb0078389250df1f3b43472ed'
}

type Root = { home: string; uid: number; dev: string; ino: string }
export type DesktopAuthority = Readonly<Root & { desktopPid: number; runtimeId: string; release: string }>
type Reply = { value: unknown; exit: number }
export interface CliDriver {
  preflight(signal: AbortSignal, guard: Guard): Promise<DesktopAuthority>
  verify(authority: DesktopAuthority, signal: AbortSignal, guard: Guard): Promise<void>
  invokeLocal(authority: DesktopAuthority, method: string, values: Record<string, string>, signal: AbortSignal,
    guard: Guard, authorizeInput?: () => Promise<Guard>): Promise<Reply>
}

export function verifyCodeDigest(bytes: Uint8Array, expected: string): void {
  if (createHash('sha256').update(bytes).digest('hex') !== expected) fail('review_required')
}

export async function verifyDesktopRoot(home: string, uid: number, injected: string | undefined): Promise<Root> {
  if (!Number.isSafeInteger(uid) || uid <= 0 || !home.startsWith('/') || resolve(home) !== home) fail('review_required')
  const normal = join(home, 'Library', 'Application Support', 'orca')
  const alias = join(home, 'Library', 'Application Support', 'Orca')
  if (injected !== normal && injected !== alias) fail('review_required')
  let path = home
  for (const segment of ['', 'Library', 'Application Support', 'orca']) {
    path = join(path, segment)
    const info = await lstat(path, { bigint: true })
    const canonical = await realpath(path)
    if (!info.isDirectory() || info.uid !== BigInt(uid) || (info.mode & 0o022n) ||
        (canonical !== path && !(path === normal && canonical === alias))) fail('review_required')
  }
  const info = await lstat(normal, { bigint: true })
  if (injected === alias) {
    const alternate = await lstat(alias, { bigint: true })
    if (!alternate.isDirectory() || info.dev !== alternate.dev || info.ino !== alternate.ino ||
        await realpath(normal) !== await realpath(alias)) fail('review_required')
  }
  return { home, uid, dev: String(info.dev), ino: String(info.ino) }
}

// The program is fixed. The parent releases stdin only after an independent IPC handshake.
export const CLI_CHILD = String.raw`
const { lstatSync } = require('node:fs')
const { userInfo, homedir } = require('node:os')
const { join } = require('node:path')
const root = '/Applications/Orca.app/Contents/Resources/app.asar.unpacked/out/cli'
const version = '1.4.308'
const local = ['--environment', 'local', '--json']
const write = process.stdout.write.bind(process.stdout)
let used = false
function check(value) {
  if (!value) throw Error('review_required')
}
function verify(frame) {
  check(process.connected && process.ppid === frame.parent && process.getuid() === frame.uid &&
    process.geteuid() === frame.uid && userInfo().homedir === frame.home && homedir() === frame.home)
  const dir = lstatSync(join(frame.home, 'Library', 'Application Support', 'orca'), { bigint: true })
  check(dir.isDirectory() && String(dir.dev) === frame.dev && String(dir.ino) === frame.ino)
}
function argsFor(method, input) {
  const shapes = {
    worktree: ['selector'], chats: ['bot'], launch: ['agent', 'folderKey'],
    show: ['id'], read: ['id'], send: ['id', 'text'], wait: ['requestId']
  }
  check(input && Object.getPrototypeOf(input) === Object.prototype && Object.hasOwn(shapes, method) &&
    Object.keys(input).length === shapes[method].length &&
    shapes[method].every(key => typeof input[key] === 'string' && !input[key].includes('\x00')))
  const ref = 'orca_session_id:' + input.id
  switch (method) {
    case 'worktree': return ['worktree', 'show', '--worktree=' + input.selector, ...local]
    case 'chats': return ['bot', 'chats', '--bot=' + input.bot, '--all', ...local]
    case 'launch': return ['agent', 'launch', '--agent=' + input.agent, '--worktree=' + input.folderKey, '--surface=chat', ...local]
    case 'show': return ['agent', 'show', ref, ...local]
    case 'read': return ['agent', 'read', ref, '--limit', '100', ...local]
    case 'send': return ['agent', 'send', '--id', ref, '--text=' + input.text, ...local]
    case 'wait': return ['agent', 'wait', input.requestId, '--timeout', '60', ...local]
  }
}
function select(row, keys) {
  check(row && typeof row === 'object' && !Array.isArray(row))
  return Object.fromEntries(keys.filter(key => Object.hasOwn(row, key)).map(key => [key, row[key]]))
}
function project(method, result) {
  switch (method) {
    case 'worktree':
      return { ...select(result.worktree, ['path', 'hostId', 'id', 'createdWithAgent']),
        environment: result.worktree.environment?.id }
    case 'chats':
      return { bot: result.bot, chats: result.chats.map(row => select(row, ['id', 'home', 'closed'])) }
    case 'launch':
      return { ...select(result.outcome, ['kind', 'sessionId']), worktreeId: result.worktreeId,
        warning: result.warning === undefined ? undefined : true }
    case 'show':
      return { ...select(result, ['kind', 'orcaSessionId']), places: result.places.map(row =>
        select(row, ['kind', 'orcaSessionId', 'agent', 'worktreeId', 'hostId'])) }
    case 'read':
      return { ...select(result, ['orcaSessionId', 'kind', 'source', 'agent', 'limited', 'state']),
        entries: result.entries.map(row => {
          const allowed = ['kind', 'role', 'text', 'name', 'state', 'shortened', 'pending', 'tools']
          if (Object.keys(row).some(key => !allowed.includes(key))) return { kind: 'unknown' }
          return { ...select(row, allowed.slice(0, 7)), tools: row.tools === undefined ? undefined : true }
        }) }
    case 'send':
      return { status: result.status, receipt: { ...select(result.receipt,
        ['v', 'kind', 'orcaSessionId', 'requestId', 'delivery']), chat: select(result.receipt.chat, ['sessionId', 'epoch']) } }
    case 'wait':
      return select(result, ['requestId', 'orcaSessionId', 'status', 'outcome', 'turn'])
  }
}
async function capture(args) {
  const out = process.stdout.write, err = process.stderr.write
  const chunks = []
  let outLength = 0, errLength = 0
  process.stdout.write = value => {
    const chunk = Buffer.from(value)
    outLength += chunk.length
    check(outLength <= 4 * 1024 * 1024)
    chunks.push(chunk)
    return true
  }
  process.stderr.write = value => {
    errLength += Buffer.byteLength(value)
    check(errLength <= 65536)
    return true
  }
  process.exitCode = 0
  try {
    await require(root + '/index.js').main(args, '/')
    return { text: Buffer.concat(chunks).toString('utf8'), exit: process.exitCode ?? 0 }
  } finally {
    process.exitCode = 0
    process.stdout.write = out
    process.stderr.write = err
  }
}
async function parseDesktopStatus(frame) {
  const raw = await capture(['status', ...local])
  const envelope = JSON.parse(raw.text)
  const r = envelope.result
  const id = r?.runtime?.runtimeId
  check(raw.exit === 0 && envelope.id === 'local-status' && envelope.ok === true &&
    r.target.kind === 'local' && Object.keys(r.target).length === 1 && r.caller === undefined &&
    r.app.running === true && r.app.pid === frame.desktopPid && !r.app.restarting &&
    r.app.desktopWindowStatus === 'available' && r.runtime.reachable === true &&
    r.runtime.state === 'ready' && r.runtime.connectionState === 'connected' && r.graph.state === 'ready' &&
    r.runtime.appVersion === version && typeof id === 'string' &&
    /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i.test(id) &&
    id === envelope._meta?.runtimeId && (frame.runtimeId === undefined || frame.runtimeId === id))
  return id
}
async function preflight() {
  const result = await capture(['--version'])
  check(result.exit === 0 && result.text === version + '\n')
  const context = await capture(['agent-context', ...local])
  const schema = JSON.parse(context.text)
  const commands = new Map(schema.commands.map(row => [row.path.join(' '), row]))
  check(context.exit === 0 && commands.has('status'))
  for (const [command, names] of [
    ['worktree show', ['worktree']], ['bot chats', ['bot', 'all']], ['agent launch', ['agent', 'worktree', 'surface']],
    ['agent show', ['id']], ['agent read', ['id', 'limit']], ['agent send', ['id', 'text']], ['agent wait', ['request-id', 'timeout']]
  ]) {
    const flags = commands.get(command).flags
    check(names.every(name => flags.includes(name)))
  }
}
async function readFrame() {
  const chunks = []
  let length = 0
  for await (const chunk of process.stdin) {
    length += chunk.length
    check(length <= 65536)
    chunks.push(chunk)
  }
  check(length > 0)
  return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)))
}
process.on('disconnect', () => process.exit(1))
process.on('uncaughtException', () => process.exit(1))
process.on('unhandledRejection', () => process.exit(1))
process.on('message', async frame => {
  try {
    check(!used)
    used = true
    verify(frame)
    if (frame.mode === 'preflight') await preflight()
    const id = await parseDesktopStatus(frame)
    verify(frame)
    if (frame.mode !== 'invoke') {
      write(JSON.stringify({ value: id, exit: 0 }), () => process.exit(0))
      return
    }
    process.send({ ready: true })
    const leash = setInterval(() => {
      if (!process.connected || process.ppid !== frame.parent) process.exit(1)
    }, 100)
    leash.unref()
    const deadline = setTimeout(() => process.exit(1), 6000)
    const input = await readFrame()
    clearTimeout(deadline)
    verify(frame)
    check(input.permit === frame.permit)
    const raw = await capture(argsFor(input.method, input.values))
    verify(frame)
    const response = JSON.parse(raw.text)
    check((raw.exit === 0 || (input.method === 'wait' && raw.exit === 2)) &&
      response.ok === true && response._meta?.runtimeId === id)
    const value = project(input.method, response.result)
    if (['launch', 'send', 'wait'].includes(input.method)) await parseDesktopStatus(frame)
    verify(frame)
    write(JSON.stringify({ value, exit: raw.exit }), () => process.exit(0))
  } catch {
    process.exit(1)
  }
})
`

type ProcessOptions = {
  program: string; args: string[]; env: Record<string, string>
  timeout: number; signal: AbortSignal; frame?: object; admit?: () => Promise<{ body: string; guard: Guard }>
}

async function collect(options: ProcessOptions): Promise<string> {
  if (options.signal.aborted) fail('stopped')
  return new Promise((resolve, reject) => {
    let child: ChildProcess
    let done = false
    let received = false
    let outSize = 0
    let errSize = 0
    const stdout: Buffer[] = []
    const finish = (ok: boolean) => {
      if (done) return
      done = true
      clearTimeout(timer)
      options.signal.removeEventListener('abort', abort)
      if (ok) resolve(Buffer.concat(stdout).toString('utf8'))
      else {
        child?.stdin.destroy()
        child?.kill('SIGKILL')
        reject(new BridgeError(options.signal.aborted ? 'stopped' : 'review_required'))
      }
    }
    const abort = () => finish(false)
    const timer = setTimeout(abort, options.timeout)
    options.signal.addEventListener('abort', abort, { once: true })
    try {
      child = spawn(options.program, options.args, {
        shell: false, cwd: '/', env: options.env,
        stdio: options.frame ? ['pipe', 'pipe', 'pipe', 'ipc'] : ['pipe', 'pipe', 'pipe']
      })
      child.stdout.on('data', (buffer) => {
        outSize += buffer.length
        if (outSize > 4 * 1024 * 1024) finish(false)
        else stdout.push(buffer)
      })
      child.stderr.on('data', (buffer) => {
        errSize += buffer.length
        if (errSize > 65536) finish(false)
      })
      child.stdin.on('error', abort)
      child.on('error', abort)
      child.on('close', (status) => finish(status === 0 && (!options.admit || received)))
      if (options.frame) {
        child.on('message', (message) => {
          if (received || record(message)?.ready !== true || !options.admit) {
            finish(false)
            return
          }
          received = true
          void options.admit().then(({ body, guard }) => {
            guard()
            if (!done && child.connected) child.stdin.end(body)
            else finish(false)
          }).catch(abort)
        })
        child.send(options.frame, (error) => { if (error) finish(false) })
      } else {
        child.stdin.end()
      }
    } catch {
      finish(false)
    }
  })
}

function sameRoot(a: Root, b: Root): boolean {
  return a.home === b.home && a.uid === b.uid && a.ino === b.ino && a.dev === b.dev
}

export class VerifiedCli implements CliDriver {
  private stamp = ''
  private signaturesAt = 0
  private children = 0

  constructor(private readonly desktopPid: number, private readonly checkHost: () => Promise<void>,
    private readonly invalidate: () => void) {}

  async preflight(signal: AbortSignal, guard: Guard): Promise<DesktopAuthority> {
    return this.checked(async () => {
      const root = await this.check(signal, guard)
      const reply = await this.child(root, signal, { mode: 'preflight' })
      if (!sameRoot(root, await this.check(signal, guard)) || typeof reply.value !== 'string') fail('review_required')
      return Object.freeze({ ...root, desktopPid: this.desktopPid, runtimeId: reply.value, release: RELEASE })
    }, signal, guard)
  }

  async verify(authority: DesktopAuthority, signal: AbortSignal, guard: Guard): Promise<void> {
    await this.checked(async () => {
      const root = await this.check(signal, guard)
      if (!sameRoot(root, authority) || authority.desktopPid !== this.desktopPid ||
          authority.release !== RELEASE) fail('review_required')
      const reply = await this.child(root, signal, { mode: 'verify', runtimeId: authority.runtimeId })
      guard()
      if (reply.value !== authority.runtimeId) fail('review_required')
    }, signal, guard)
  }

  async invokeLocal(authority: DesktopAuthority, method: string, values: Record<string, string>,
    signal: AbortSignal, guard: Guard, authorizeInput?: () => Promise<Guard>): Promise<Reply> {
    if ((method === 'send') !== (authorizeInput !== undefined)) fail('invalid_input')
    const permit = randomBytes(16).toString('hex')
    const body = JSON.stringify({ method, values, permit })
    if (Buffer.byteLength(body) > 65536) fail('invalid_input')
    return this.checked(async () => {
      const root = await this.check(signal, guard)
      if (!sameRoot(root, authority) || authority.desktopPid !== this.desktopPid ||
          authority.release !== RELEASE) fail('review_required')
      const stamp = this.stamp
      const result = await this.child(root, signal, { mode: 'invoke', runtimeId: authority.runtimeId, permit }, async () => {
        if (!sameRoot(root, await this.check(signal, guard)) || stamp !== this.stamp) fail('review_required')
        const checkInput = await authorizeInput?.()
        return { body, guard: () => {
          guard()
          checkInput?.()
        } }
      }, method === 'wait' ? 74000 : 30000)
      guard()
      return result
    }, signal, guard)
  }

  private async check(signal: AbortSignal, guard: Guard): Promise<Root> {
    guard()
    if (process.platform !== 'darwin' || !process.connected || process.ppid !== this.desktopPid ||
        !Number.isSafeInteger(this.desktopPid) || this.desktopPid <= 1) fail('review_required')
    const os = userInfo()
    if (os.uid !== process.getuid() || os.uid !== process.geteuid()) fail('review_required')
    const root = await verifyDesktopRoot(os.homedir, os.uid, process.env.ORCA_USER_DATA_PATH)
    await this.checkHost()
    const files: string[] = []
    for (const path of [APP, DESKTOP, HELPER, ...Object.keys(DIGESTS).map((name) => join(CLI, name))]) {
      guard()
      const info = await lstat(path, { bigint: true })
      if ((path === APP ? !info.isDirectory() : !info.isFile()) ||
          (info.uid !== 0n && info.uid !== BigInt(os.uid)) || (info.mode & 0o022n) ||
          await realpath(path) !== path) fail('review_required')
      files.push([info.dev, info.ino, info.mtimeNs, info.ctimeNs, info.mode, info.uid, info.size].join(':'))
    }
    for (const [path, expected] of Object.entries(DIGESTS)) {
      guard()
      verifyCodeDigest(await readFile(join(CLI, path)), expected)
    }
    const stamp = files.join('|')
    if (this.stamp && this.stamp !== stamp) {
      this.stamp = ''
      fail('review_required')
    }
    if (!this.stamp || performance.now() - this.signaturesAt > 30000) {
      for (const target of [APP, HELPER]) {
        guard()
        await collect({ program: '/usr/bin/codesign', args: ['--verify', '--strict', '-R=' + SIGNATURE, target],
          env: this.env(root), signal, timeout: 10000 })
      }
      this.stamp = stamp
      this.signaturesAt = performance.now()
    }
    guard()
    if (!process.connected || process.ppid !== this.desktopPid) fail('review_required')
    return root
  }

  private async child(root: Root, signal: AbortSignal, frame: object,
    admit?: ProcessOptions['admit'], timeout = 12000): Promise<Reply> {
    if (this.children >= 4) fail('busy')
    this.children++
    try {
      const raw = await collect({ program: HELPER, args: ['--no-global-search-paths', '-e', CLI_CHILD],
        env: this.env(root), timeout, signal, frame: { ...frame, ...root, desktopPid: this.desktopPid, parent: process.pid }, admit })
      const response = record(JSON.parse(raw))
      if (!response || !Object.hasOwn(response, 'value') || typeof response.exit !== 'number') fail('review_required')
      return { value: response.value, exit: response.exit }
    } finally {
      this.children--
    }
  }

  private env(root: Root): Record<string, string> {
    return { HOME: root.home, PATH: '/usr/bin:/bin', LANG: 'en_US.UTF-8' }
  }

  private async checked<T>(action: () => Promise<T>, signal: AbortSignal, guard: Guard): Promise<T> {
    try {
      return await action()
    } catch (error) {
      if (signal.aborted) fail('stopped')
      guard()
      if (error instanceof BridgeError && error.code === 'busy') throw error
      this.invalidate()
      return fail('review_required')
    }
  }
}
