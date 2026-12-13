import { spawn, type ChildProcess } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { lstat, realpath, readFile } from 'node:fs/promises'
import { userInfo } from 'node:os'
import { join, resolve } from 'node:path'
import { BridgeError, fail, isTargetCode, record, type Guard, type TargetCode } from './types'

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
  'runtime/connection/local-runtime-send.js': '53884d1ba5b0cdfae4c0d114439645c7a1b7841cb0078389250df1f3b43472ed',
  'automations/automation-event-triggers-cli.js': 'b04da8427f991d93223956ed8e62055f7d03121fb24b086428e71b07dbf6b7c6',
  'arguments/flags.js': '053c473af04cdeea5ee497f87fda49cf37a19fde93906bb0218e65258d66634e',
  'workspace-selection/workspace-selector.js': '2cf5fe20aceebfb85997a4525fb811736a8d40a03ea3f886210b01c8cdca9dec',
  'workspace-selection/folder-workspace-selector.js': 'c204d1486617ad4663c034e95c6fe9aa49939835e617c6e3a69695ca5c02f469',
  'workspaces/worktree.js': '061633403162d6364f05f14ffe7b1c81009ce5d164b69860261c6749f5e0b73b',
  'workspaces/worktree-address-annotation.js': '78dcbbfcac42ff39fe8fd28bc9d2d4428ea9fffdba8a6cb757677e4091928a8c',
  'workspaces/workspace-address.js': '37151deb4935fa8e7dcc7f510a3700a23332f7e0e7be4cda7e44289c4fd1b763'
}

type Root = { home: string; uid: number; dev: string; ino: string }
export type DesktopAuthority = Readonly<Root & { desktopPid: number; runtimeId: string; release: string }>
type Reply = { value: unknown; exit: number }
type Refusal = { kind: 'target-denied'; method: string; code: TargetCode }
type ChildReply = Reply | Refusal
const METHODS: Readonly<Record<string, readonly string[]>> = {
  target: ['selector', 'folder', 'agent'], worktree: ['folderKey', 'folder', 'name'],
  chats: ['bot', 'name', 'folder', 'folderKey', 'agent'], launch: ['agent', 'folderKey'],
  show: ['id'], read: ['id'], send: ['id', 'text'], wait: ['requestId']
}
const PROOFS = new Set(['target', 'worktree', 'chats'])

const WORD = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}(?![\s\S])/u
function validValue(key: string, value: unknown): boolean {
  if (typeof value !== 'string' || !value || value.includes('\x00')) return false
  switch (key) {
    case 'selector': case 'name':
      return value.length <= (key === 'name' ? 64 : 100) && value.trim() === value &&
        !/[\p{C}\\/:]/u.test(value) && !value.startsWith('--')
    case 'bot': return value.length <= 100 && WORD.test(value)
    case 'folder': return value.length <= 64 && /^[a-z0-9]+(?:-[a-z0-9]+)*(?![\s\S])/u.test(value)
    case 'folderKey':
      return /^folder:[A-Za-z0-9_.-]{1,128}(?![\s\S])/u.test(value) && !['folder:.', 'folder:..'].includes(value)
    case 'id': return WORD.test(value) && !value.startsWith('bot-group-')
    case 'requestId': return WORD.test(value)
    case 'agent': return value === 'codex' || value === 'claude'
    case 'text': return value.length <= 17000
    default: return false
  }
}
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
const { createHash } = require('node:crypto')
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
    target: ['selector', 'folder', 'agent'], worktree: ['folderKey', 'folder', 'name'],
    chats: ['bot', 'name', 'folder', 'folderKey', 'agent'], launch: ['agent', 'folderKey'],
    show: ['id'], read: ['id'], send: ['id', 'text'], wait: ['requestId']
  }
  check(Object.hasOwn(shapes, method) && exact(input, shapes[method]) &&
    shapes[method].every(key => inputValid(key, input[key])))
  const ref = 'orca_session_id:' + input.id
  switch (method) {
    case 'target': return ['automations', 'trigger-options', '--bot=' + input.selector, ...local]
    case 'worktree': return ['worktree', 'show', '--worktree=' + input.folderKey, ...local]
    case 'chats': return ['bot', 'chats', '--bot=' + input.bot, '--all', ...local]
    case 'launch': return ['agent', 'launch', '--agent=' + input.agent, '--worktree=' + input.folderKey, '--surface=chat', ...local]
    case 'show': return ['agent', 'show', ref, ...local]
    case 'read': return ['agent', 'read', ref, '--limit', '100', ...local]
    case 'send': return ['agent', 'send', '--id', ref, '--text=' + input.text, ...local]
    case 'wait': return ['agent', 'wait', input.requestId, '--timeout', '60', ...local]
  }
}
const word = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}(?![\s\S])/u
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}(?![\s\S])/u
const groupMember = /^bot-group-member-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}(?![\s\S])/u
const operationId = /^[0-9]{13}-[0-9a-f]{12}4[0-9a-f]{3}[89ab][0-9a-f]{15}(?![\s\S])/u
function object(value) {
  return value !== null && typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype
}
function exact(value, keys) {
  return object(value) && Reflect.ownKeys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key))
}
function bounded(value, max) {
  return typeof value === 'string' && value.length > 0 && value.length <= max
}
function inputValid(key, value) {
  if (!bounded(value, key === 'text' ? 17000 : 135) || value.includes('\x00')) return false
  switch (key) {
    case 'selector': case 'name':
      return value.length <= (key === 'name' ? 64 : 100) && value.trim() === value &&
        !/[\p{C}\\/:]/u.test(value) && !value.startsWith('--')
    case 'bot': return value.length <= 100 && word.test(value)
    case 'folder': return value.length <= 64 && /^[a-z0-9]+(?:-[a-z0-9]+)*(?![\s\S])/u.test(value)
    case 'folderKey':
      return /^folder:[A-Za-z0-9_.-]{1,128}(?![\s\S])/u.test(value) && !['folder:.', 'folder:..'].includes(value)
    case 'id': return word.test(value) && !value.startsWith('bot-group-')
    case 'requestId': return word.test(value)
    case 'agent': return value === 'codex' || value === 'claude'
    case 'text': return true
    default: return false
  }
}
function complete(row) {
  return object(row) && !Object.hasOwn(row, 'error') &&
    !['truncated', 'limited', 'hasMore', 'nextCursor', 'nextPage', 'incomplete', 'partial', 'missingPages']
    .some(key => Object.hasOwn(row, key) && row[key] !== false)
}
function envelope(value, id) {
  return object(value) && bounded(value.id, 128) && object(value._meta) && value._meta.runtimeId === id
}
function roster(result, selector, input, refuse) {
  check(complete(result) && typeof result.botsEnabled === 'boolean' &&
    Array.isArray(result.bots) && result.bots.length <= 4096)
  if (!result.botsEnabled) refuse('bot_unavailable')
  const folded = selector.toLowerCase()
  let match, ambiguous = false, missingTarget = false
  for (const bot of result.bots) {
    check(object(bot) && bounded(bot.id, 256) && bounded(bot.name, 64) &&
      !bot.id.includes('\x00') && !bot.name.includes('\x00'))
    const selected = bot.id === selector || bot.name.toLowerCase() === folded
    if (!bounded(bot.folder, 256) || !bounded(bot.folderWorkspaceId, 256)) {
      check(selected)
      missingTarget = true
    } else {
      check(!bot.folder.includes('\x00') && !bot.folderWorkspaceId.includes('\x00'))
    }
    if (!selected) continue
    if (match) ambiguous = true
    match = bot
  }
  if (ambiguous) refuse('bot_selection')
  if (missingTarget) refuse('bot_unavailable')
  if (!match) refuse('bot_selection')
  const name = match.name.toLowerCase()
  const id = match.id.toLowerCase()
  if (name === id) refuse('bot_selection')
  for (const row of result.bots) {
    if (row === match) continue
    const otherName = row.name.toLowerCase()
    if (row.id === match.id || otherName === name || otherName === id || row.id.toLowerCase() === name ||
        row.folder === match.folder || row.folderWorkspaceId === match.folderWorkspaceId) refuse('bot_selection')
  }
  const folderKey = 'folder:' + match.folderWorkspaceId
  if (!complete(match) || !inputValid('bot', match.id) || !inputValid('name', match.name) ||
      !inputValid('folder', match.folder) || !inputValid('folderKey', folderKey) ||
      !bounded(match.hostId, 128) || match.paused !== false || !bounded(match.agent, 64)) refuse('bot_unavailable')
  if (match.hostId !== 'local' || match.runtimeOwnerEnvironmentId !== undefined || match.connectionId != null)
    refuse('bot_selection')
  if (match.folder !== input.folder) refuse('bot_folder')
  if (match.agent !== input.agent) refuse('bot_provider')
  if (input.bot !== undefined && (match.id !== input.bot || match.name !== input.name || folderKey !== input.folderKey))
    refuse('rebind_required')
  return { bot: match.id, name: match.name, folder: match.folder, folderKey, agent: match.agent }
}
function workspace(result, input, home, final, refuse) {
  check(complete(result) && object(result.worktree))
  const row = result.worktree
  const path = join(home, '.orca', 'bots', input.folder)
  check(complete(row) && row.runtimeOwnerEnvironmentId === undefined && row.connectionId == null &&
    row.crossStoreLineage == null && row.addressUnavailable === undefined &&
    (row.environment === undefined || row.environment?.id === 'local') &&
    (row.address === undefined || (row.address?.environment === 'local' && row.address?.worktree === input.folderKey)) &&
    (row.parent === undefined || row.parent === null || row.parent.environment?.id === 'local'))
  if (final) check(row.environment?.id === 'local' && row.address?.environment === 'local' &&
    row.address?.worktree === input.folderKey)
  // W proves the selected home by its key and path. It cannot authenticate a separate installation's ownership claim.
  if (result.botOwned !== true || row.botOwned === false || Object.hasOwn(row, 'botOwner') || row.id !== input.folderKey ||
      row.path !== path || row.displayName !== input.name || row.hostId !== 'local' ||
      (row.isArchived !== undefined && row.isArchived !== false)) refuse('bot_folder')
  return { id: row.id, path: row.path, displayName: row.displayName, hostId: row.hostId, environment: 'local', botOwned: true }
}
function members(result, input) {
  check(complete(result) && result.bot === input.name && Array.isArray(result.chats) && result.chats.length <= 10000)
  const seen = new Set()
  const chats = []
  for (const row of result.chats) {
    check(object(row) && bounded(row.id, 144) && typeof row.home === 'boolean' && typeof row.closed === 'boolean')
    const id = row.id.startsWith('orca_session_id:') ? row.id.slice(16) : row.id
    // Only member history can contain a group member. The command argument validator never permits one.
    check((inputValid('id', id) || groupMember.test(id)) && !seen.has(id))
    seen.add(id)
    chats.push({ id, home: row.home, closed: row.closed })
  }
  return { bot: result.bot, chats }
}
function sameProjection(a, b) {
  return JSON.stringify(a) === JSON.stringify(b)
}
async function observe(method, input, args, frame, id) {
  const { RuntimeClient } = require(root + '/runtime/client.js')
  const { RuntimeRpcFailureError } = require(root + '/runtime/connection/types.js')
  const prototype = RuntimeClient.prototype
  const descriptor = Object.getOwnPropertyDescriptor(prototype, 'call')
  check(descriptor?.configurable === true && descriptor.writable === true && typeof descriptor.value === 'function')
  let client, projection, responseId, refusal, failedEnvelope
  let calls = 0, active = false, broken = false
  const refuse = code => { refusal = code; throw Error('target_denied') }
  const invalid = () => { broken = true; check(false) }
  const guard = async function (...args) {
    if (broken || refusal || active || (client && client !== this) || Object.getPrototypeOf(this) !== prototype ||
        this.isRemote !== false || this.environmentSelector !== null) invalid()
    const [name, params] = args
    const first = calls === 0
    if (method === 'worktree') {
      if (!first || name !== 'worktree.show' || args.length !== 2 || !exact(params, ['worktree', 'matchFolderWorkspaces']) ||
          params.worktree !== input.folderKey || params.matchFolderWorkspaces !== true) invalid()
    } else if (first) {
      if (name !== 'bots.list' || args.length !== 1) invalid()
    } else if (method !== 'chats' || calls !== 1 || !projection || name !== 'bots.chats' || args.length !== 2 ||
        !exact(params, ['botId', 'all']) || params.botId !== input.bot || params.all !== true) invalid()
    client = this
    calls++
    active = true
    try {
      let response
      try { response = await Reflect.apply(descriptor.value, this, args) } catch (error) {
        if (method === 'worktree' && error instanceof RuntimeRpcFailureError && envelope(error.response, id) &&
            error.response.ok === false && ['selector_not_found', 'selector_ambiguous'].includes(error.response.error?.code)) {
          refusal = 'bot_folder'
          failedEnvelope = { id: error.response.id, code: error.response.error.code }
        } else broken = true
        throw error
      }
      check(envelope(response, id) && response.ok === true && complete(response))
      responseId = response.id
      if (method === 'worktree') projection = workspace(response.result, input, frame.home, false, refuse)
      else if (first) projection = roster(response.result, input.selector ?? input.bot, input, refuse)
      else projection = members(response.result, input)
      return response
    } catch (error) {
      if (!refusal) broken = true
      throw error
    } finally {
      active = false
    }
  }
  Object.defineProperty(prototype, 'call', { ...descriptor, value: guard })
  let raw
  try {
    check(prototype.call === guard)
    raw = await capture(args)
    check(prototype.call === guard)
  } finally {
    Object.defineProperty(prototype, 'call', descriptor)
    const restored = Object.getOwnPropertyDescriptor(prototype, 'call')
    check(restored?.value === descriptor.value && restored.configurable === descriptor.configurable &&
      restored.enumerable === descriptor.enumerable && restored.writable === descriptor.writable)
  }
  const response = JSON.parse(raw.text)
  check(!active && !broken)
  if (refusal) {
    check(calls === 1 && raw.exit === 1 && response.ok === false)
    if (failedEnvelope) check(envelope(response, id) && response.id === failedEnvelope.id &&
      response.error?.code === failedEnvelope.code)
    else check(response.id === 'local' && response._meta?.runtimeId === null &&
      response.error?.code === 'runtime_error' && response.error.message === 'target_denied')
    return { kind: 'target-denied', method, code: refusal }
  }
  check(raw.exit === 0 && response.ok === true && complete(response) &&
    calls === (method === 'chats' ? 2 : 1) && projection)
  if (method === 'target') check(response.id === 'local' && response._meta?.runtimeId === 'local' &&
    object(response.result?.events) && Array.isArray(response.result?.connected) && typeof response.result?.guide === 'string')
  else {
    check(envelope(response, id) && response.id === responseId)
    const final = method === 'worktree' ? workspace(response.result, input, frame.home, true, () => check(false)) :
      members(response.result, input)
    check(sameProjection(final, projection))
  }
  return { value: projection, exit: 0 }
}
function select(row, keys) {
  check(row && typeof row === 'object' && !Array.isArray(row))
  return Object.fromEntries(keys.filter(key => Object.hasOwn(row, key)).map(key => [key, row[key]]))
}
function project(method, result, values, responseId) {
  switch (method) {
    case 'launch': {
      check(complete(result) && typeof responseId === 'string' && uuid.test(responseId))
      if (result?.outcome?.kind === 'terminal' || result?.warning !== undefined) return null
      check(exact(result, ['worktreeId', 'outcome', 'receipt', 'operationId']) &&
        typeof result.operationId === 'string' &&
        operationId.test(result.operationId) && result.worktreeId === values.folderKey)
      const { outcome, receipt } = result
      check(exact(outcome, ['kind', 'sessionId', 'handle', ...(Object.hasOwn(outcome, 'tabId') ? ['tabId'] : [])]) &&
        outcome.kind === 'structured' && typeof outcome.sessionId === 'string' && uuid.test(outcome.sessionId) &&
        outcome.handle === 'structured-agent-session-' + outcome.sessionId &&
        (outcome.tabId === undefined || outcome.tabId === outcome.handle))
      check(exact(receipt, ['mode', 'preferred', 'reason', 'detail']) && receipt.mode === 'structured' &&
        receipt.preferred === 'structured' && receipt.reason === 'requested' && bounded(receipt.detail, 1024))
      return { kind: outcome.kind, sessionId: outcome.sessionId, worktreeId: result.worktreeId }
    }
    case 'show': {
      const h = createHash('sha256').update(values.id, 'utf8').digest('hex')
      const leaf = [h.slice(0, 8), h.slice(8, 12), '4' + h.slice(13, 16),
        'a' + h.slice(17, 20), h.slice(20, 32)].join('-')
      if (!Array.isArray(result.places) || result.places.length !== 1 ||
          result.places[0]?.paneKey !== 'structured-agent-session-' + values.id + ':' + leaf) return null
      return { ...select(result, ['kind', 'orcaSessionId']), places: result.places.map(row =>
        select(row, ['kind', 'orcaSessionId', 'agent', 'worktreeId', 'hostId'])) }
    }
    case 'read':
      check(complete(result))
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
    ['worktree show', ['worktree']], ['bot chats', ['bot', 'all']], ['automations trigger-options', ['bot']],
    ['agent launch', ['agent', 'worktree', 'surface']],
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
    check(exact(input, ['permit', 'method', 'values']) && input.permit === frame.permit)
    const args = argsFor(input.method, input.values)
    if (['target', 'worktree', 'chats'].includes(input.method)) {
      const response = await observe(input.method, input.values, args, frame, id)
      await parseDesktopStatus(frame)
      verify(frame)
      write(JSON.stringify(response), () => process.exit(0))
      return
    }
    const raw = await capture(args)
    verify(frame)
    const response = JSON.parse(raw.text)
    check((raw.exit === 0 || (input.method === 'wait' && raw.exit === 2 && response.result?.status === 'timed_out')) &&
      envelope(response, id) && response.ok === true && complete(response))
    const value = project(input.method, response.result, input.values, response.id)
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
  timeout: number; signal: AbortSignal; frame?: object; admit?: (signal: AbortSignal) => Promise<{ body: string; guard: Guard }>
}

class AdmissionRefusal extends Error {
  constructor(readonly refusal: BridgeError) { super(refusal.code) }
}

async function collect(options: ProcessOptions): Promise<string> {
  if (options.signal.aborted) fail('stopped')
  return new Promise((resolve, reject) => {
    let child: ChildProcess | undefined
    let closed = false
    let done = false
    let received = false
    let written = false
    let readyTimer: ReturnType<typeof setTimeout> | undefined
    const admission = new AbortController()
    let outSize = 0
    let errSize = 0
    const stdout: Buffer[] = []
    const finish = (ok: boolean, error?: unknown) => {
      if (done) return
      done = true
      clearTimeout(timer)
      clearTimeout(readyTimer)
      admission.abort()
      options.signal.removeEventListener('abort', abort)
      if (ok) resolve(Buffer.concat(stdout).toString('utf8'))
      else {
        const failure = error instanceof AdmissionRefusal ? error :
          new BridgeError(options.signal.aborted ? 'stopped' : 'review_required')
        if (child && !closed) {
          child.on('close', () => reject(failure))
          child.stdin.destroy()
          child.kill('SIGKILL')
        } else reject(failure)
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
      child.on('close', (status) => {
        closed = true
        finish(status === 0 && (!options.admit || written))
      })
      if (options.frame) {
        child.on('message', (message) => {
          const response = record(message)
          if (received || response?.ready !== true || Reflect.ownKeys(response).length !== 1 || !options.admit) {
            finish(false)
            return
          }
          received = true
          const deadline = performance.now() + 5900
          readyTimer = setTimeout(abort, 5900)
          void options.admit(admission.signal).then(({ body, guard }) => {
            guard()
            if (done || !child?.connected || performance.now() >= deadline) return finish(false)
            clearTimeout(readyTimer)
            written = true
            child.stdin.end(body)
          }).catch((error: unknown) => finish(false, error))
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
  private writeGuard: Guard | undefined
  private readonly admissionSignals = new WeakMap<Guard, AbortSignal>()

  constructor(private readonly desktopPid: number, private readonly checkHost: () => Promise<void>,
    private readonly invalidate: () => void) {}

  async preflight(signal: AbortSignal, guard: Guard): Promise<DesktopAuthority> {
    return this.checked(async () => {
      const root = await this.check(signal, guard)
      const reply = await this.child(root, signal, { mode: 'preflight' })
      if (!sameRoot(root, await this.check(signal, guard)) || !('value' in reply) ||
          typeof reply.value !== 'string') fail('review_required')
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
      if (!('value' in reply) || reply.value !== authority.runtimeId) fail('review_required')
    }, signal, guard)
  }

  async invokeLocal(authority: DesktopAuthority, method: string, values: Record<string, string>,
    signal: AbortSignal, guard: Guard, authorizeInput?: () => Promise<Guard>): Promise<Reply> {
    const writing = method === 'launch' || method === 'send'
    if (!Object.hasOwn(METHODS, method) || writing !== (authorizeInput !== undefined) ||
        Object.getPrototypeOf(values) !== Object.prototype || Reflect.ownKeys(values).length !== METHODS[method].length ||
        !METHODS[method].every((key) => Object.hasOwn(values, key) && validValue(key, values[key]))) fail('invalid_input')
    const nested = this.admissionSignals.get(guard)
    if (nested && writing) fail('busy')
    if (nested) signal = AbortSignal.any([signal, nested])
    if (writing && (this.writeGuard || this.children > 2)) fail('busy')
    const permit = randomBytes(16).toString('hex')
    const body = JSON.stringify({ method, values, permit })
    if (Buffer.byteLength(body) > 65536) fail('invalid_input')
    if (writing) this.writeGuard = guard
    let reply: ChildReply
    try {
      reply = await this.checked(async () => {
        const root = await this.check(signal, guard)
        if (!sameRoot(root, authority) || authority.desktopPid !== this.desktopPid ||
            authority.release !== RELEASE) fail('review_required')
        const stamp = this.stamp
        const result = await this.child(root, signal, { mode: 'invoke', runtimeId: authority.runtimeId, permit }, async (readySignal) => {
          if (!sameRoot(root, await this.check(signal, guard)) || stamp !== this.stamp) fail('review_required')
          let checkInput: Guard | undefined
          if (readySignal.aborted) fail('stopped')
          if (authorizeInput) {
            this.admissionSignals.set(guard, readySignal)
            try {
              checkInput = await authorizeInput()
            } catch (error) {
              throw this.admissionError(error)
            } finally {
              this.admissionSignals.delete(guard)
            }
            if (readySignal.aborted || !sameRoot(root, await this.check(readySignal, guard)) || stamp !== this.stamp)
              fail('review_required')
          }
          return { body, guard: () => {
            guard()
            try { checkInput?.() } catch (error) { throw this.admissionError(error) }
          } }
        }, method === 'wait' ? 74000 : 30000, method, !!nested || writing)
        guard()
        if (PROOFS.has(method) && (!sameRoot(root, await this.check(signal, guard)) || stamp !== this.stamp)) fail('review_required')
        guard()
        return result
      }, signal, guard)
    } finally {
      if (writing) this.writeGuard = undefined
    }
    if ('kind' in reply) fail(reply.code)
    return reply
  }

  private admissionError(error: unknown): unknown {
    return error instanceof BridgeError && (isTargetCode(error.code) ||
      ['stopped', 'expired', 'busy', 'unproven', 'new_chat_required'].includes(error.code))
      ? new AdmissionRefusal(error) : error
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
        await this.process({ program: '/usr/bin/codesign', args: ['--verify', '--strict', '-R=' + SIGNATURE, target],
          env: this.env(root), signal, timeout: 10000 }, this.writeGuard === guard || this.admissionSignals.has(guard))
      }
      this.stamp = stamp
      this.signaturesAt = performance.now()
    }
    guard()
    if (!process.connected || process.ppid !== this.desktopPid) fail('review_required')
    return root
  }

  private async child(root: Root, signal: AbortSignal, frame: object,
    admit?: ProcessOptions['admit'], timeout = 12000, method?: string, reserved = false): Promise<ChildReply> {
    const raw = await this.process({ program: HELPER, args: ['--no-global-search-paths', '-e', CLI_CHILD],
      env: this.env(root), timeout, signal, frame: { ...frame, ...root, desktopPid: this.desktopPid, parent: process.pid }, admit }, reserved)
    const response = record(JSON.parse(raw))
    if (response?.kind === 'target-denied' && method && PROOFS.has(method) && response.method === method &&
        Reflect.ownKeys(response).length === 3 && isTargetCode(response.code)) {
      return { kind: 'target-denied', method, code: response.code }
    }
    if (!response || Reflect.ownKeys(response).length !== 2 || !Object.hasOwn(response, 'value') ||
        (response.exit !== 0 && !(method === 'wait' && response.exit === 2))) fail('review_required')
    return { value: response.value, exit: response.exit }
  }

  private async process(options: ProcessOptions, reserved: boolean): Promise<string> {
    if (this.children >= (this.writeGuard && !reserved ? 2 : 4)) fail('busy')
    this.children++
    try {
      return await collect(options)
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
      if (error instanceof AdmissionRefusal) throw error.refusal
      if (error instanceof BridgeError && error.code === 'busy') throw error
      this.invalidate()
      return fail('review_required')
    }
  }
}
