import { lstat, realpath } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { canonicalBot, parseAgent, parseBot, parseFolder, parseFolderKey, randomTicket } from './private-state'
import { acceptedReceipt, CHAT_WINDOW_LIMIT, checkWait, fingerprints, hasPrefix, MIN_TURN_ENTRIES,
  parsePage, proveReply, sessionId, wrapPrompt, type Page } from './private-session'
import { delay } from './telegram-api'
import { codeOf, exact, fail, isTargetCode, record, type Agent, type BotSelection, type Guard, type VerifiedTarget } from './types'
import type { DesktopAuthority, CliDriver } from './cli-transport'

export type Session = { id: string; last: string[]; epoch?: string }

export interface OrcaAdapter {
  preflight(signal: AbortSignal, guard: Guard): Promise<DesktopAuthority>
  verify(authority: DesktopAuthority, signal: AbortSignal, guard: Guard): Promise<void>
  resolve(bot: string, folder: string, agent: Agent, authority: DesktopAuthority, signal: AbortSignal, guard: Guard): Promise<VerifiedTarget>
  verifyTarget(target: BotSelection, dirStamp: string | undefined, authority: DesktopAuthority,
    signal: AbortSignal, guard: Guard): Promise<VerifiedTarget>
  createEmpty(proof: VerifiedTarget, authority: DesktopAuthority, signal: AbortSignal, guard: Guard,
    authorizeInput: () => Promise<Guard>): Promise<Session>
  verifySession(proof: VerifiedTarget, session: Session, authority: DesktopAuthority, signal: AbortSignal, guard: Guard): Promise<void>
  page(proof: VerifiedTarget, session: Session, authority: DesktopAuthority, signal: AbortSignal, guard: Guard): Promise<Page>
  send(proof: VerifiedTarget, session: Session, before: Page, text: string, authority: DesktopAuthority,
    signal: AbortSignal, guard: Guard, authorizeInput: (nonce: string) => Promise<Guard>,
    resample?: boolean): Promise<{ final: Page; reply: string | null }>
}

type Member = { id: string; home: boolean; closed: boolean }
type Call = (method: string, values: Record<string, string>) => Promise<{ value: unknown; exit: number }>
const GROUP_MEMBER = /^(?:orca_session_id:)?(bot-group-member-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})(?![\s\S])/u

export class LocalOrca implements OrcaAdapter {
  constructor(private readonly cli: CliDriver, private readonly retired: Set<string>, private readonly claimed: Set<string>) {}

  preflight(signal: AbortSignal, guard: Guard) {
    return this.cli.preflight(signal, guard)
  }

  verify(authority: DesktopAuthority, signal: AbortSignal, guard: Guard) {
    return this.cli.verify(authority, signal, guard)
  }

  async resolve(bot: string, folder: string, agent: Agent, authority: DesktopAuthority,
    signal: AbortSignal, guard: Guard): Promise<VerifiedTarget> {
    parseBot(bot)
    parseFolder(folder)
    parseAgent(agent)
    const call = this.call(authority, signal, guard)
    const target = await this.metadata(call, bot, folder, agent)
    if (target.folder !== folder || target.agent !== agent) fail('review_required')
    const dirStamp = await this.directory(authority, folder, guard)
    await this.workspace(call, authority, target)
    if (await this.directory(authority, folder, guard) !== dirStamp) fail('bot_folder')
    return { target, dirStamp }
  }

  async verifyTarget(target: BotSelection, dirStamp: string | undefined, authority: DesktopAuthority,
    signal: AbortSignal, guard: Guard): Promise<VerifiedTarget> {
    const call = this.call(authority, signal, guard)
    const checked = await this.locked(target, dirStamp, authority, call, guard, async () => {
      const actual = await this.metadata(call, target.bot, target.folder, target.agent)
      if (actual.bot !== target.bot || actual.name !== target.name || actual.folder !== target.folder ||
          actual.folderKey !== target.folderKey || actual.agent !== target.agent) fail('rebind_required')
    })
    return { target, dirStamp: checked.stamp }
  }

  async createEmpty(proof: VerifiedTarget, authority: DesktopAuthority, signal: AbortSignal, guard: Guard,
    authorizeInput: () => Promise<Guard>): Promise<Session> {
    const { target } = proof
    const call = this.call(authority, signal, guard)
    let prior: Set<string> | undefined
    const launched = record((await this.cli.invokeLocal(authority, 'launch',
      { agent: target.agent, folderKey: target.folderKey }, signal, guard, async () => {
        prior = new Set((await this.checkedMembers(proof, authority, call, guard)).map((row) => row.id))
        return authorizeInput()
      })).value)
    const id = sessionId(launched?.sessionId)
    guard()
    if (launched?.kind !== 'structured' || launched.worktreeId !== target.folderKey || launched.warning !== undefined ||
        !prior || prior.has(id) ||
        this.claimed.has(id) || this.retired.has(id)) fail('unproven')
    this.claimed.add(id)
    try {
      for (let attempt = 0; attempt < 4; attempt++) {
        const result = await this.checkedMembers(proof, authority, call, guard)
        const member = result.find((row) => row.id === id)
        if (member) {
          if (member.home || member.closed) fail('unproven')
          await this.show(call, target, id)
          const empty = parsePage((await call('read', { id })).value, id, target.agent)
          if (empty.state === 'working' || empty.entries.length !== 0) fail('unproven')
          guard()
          return { id, last: [] }
        }
        if (attempt < 3) await delay(250, signal)
      }
      fail('unproven')
    } catch (error) {
      this.retired.add(id)
      throw error
    }
  }

  async verifySession(proof: VerifiedTarget, session: Session, authority: DesktopAuthority,
    signal: AbortSignal, guard: Guard): Promise<void> {
    const call = this.call(authority, signal, guard)
    await this.ensureSession(proof, authority, call, guard, session.id)
  }

  async page(proof: VerifiedTarget, session: Session, authority: DesktopAuthority, signal: AbortSignal, guard: Guard): Promise<Page> {
    await this.verifySession(proof, session, authority, signal, guard)
    return parsePage((await this.call(authority, signal, guard)('read', { id: session.id })).value, session.id, proof.target.agent)
  }

  async send(proof: VerifiedTarget, session: Session, before: Page, text: string, authority: DesktopAuthority,
    signal: AbortSignal, guard: Guard, authorizeInput: (nonce: string) => Promise<Guard>,
    resample = false): Promise<{ final: Page; reply: string | null }> {
    const call = this.call(authority, signal, guard)
    const cursor = fingerprints(before)
    const first = session.epoch === undefined
    if (!hasPrefix(session.last, cursor) || before.state === 'working' ||
        (before.entries.length && (first || before.state !== 'done'))) fail('unproven')
    if (CHAT_WINDOW_LIMIT - before.entries.length < MIN_TURN_ENTRIES) fail('new_chat_required')
    const nonce = randomTicket()
    const prompt = wrapPrompt(text, nonce)
    const admitted = await this.cli.invokeLocal(authority, 'send', { id: session.id, text: prompt }, signal,
      guard, async () => {
        await this.ensureSession(proof, authority, call, guard, session.id)
        if (first || resample) {
          const current = parsePage((await call('read', { id: session.id })).value, session.id, proof.target.agent)
          const actual = fingerprints(current)
          if (current.state === 'working' || current.state !== before.state && current.entries.length !== 0 ||
              actual.length !== cursor.length || !hasPrefix(cursor, actual)) fail('unproven')
        }
        return authorizeInput(nonce)
      })
    const receipt = acceptedReceipt(admitted.value, session.id)
    if (session.epoch !== undefined && session.epoch !== receipt.epoch) fail('unproven')
    session.epoch = receipt.epoch
    const deadline = performance.now() + 300000
    let done = false
    for (let i = 0; i < 5 && performance.now() < deadline; i++) {
      const waited = await call('wait', { requestId: receipt.requestId })
      done = checkWait(waited.value, session.id, receipt.requestId, waited.exit)
      if (done) break
    }
    if (!done) fail('unproven')
    for (let i = 0; i < 3; i++) {
      const final = await this.page(proof, session, authority, signal, guard)
      if (!hasPrefix(cursor, fingerprints(final))) fail('unproven')
      if (final.state === 'done' && final.entries.length > before.entries.length) {
        const reply = proveReply(cursor, final, prompt)
        guard()
        return { final, reply }
      }
      await delay(250, signal)
    }
    return fail('unproven')
  }

  private call(authority: DesktopAuthority, signal: AbortSignal, guard: Guard): Call {
    return (method, values) => this.cli.invokeLocal(authority, method, values, signal, guard)
  }

  private async directory(authority: DesktopAuthority, folder: string, guard: Guard): Promise<string> {
    if (!authority.home.startsWith('/') || resolve(authority.home) !== authority.home ||
        !Number.isSafeInteger(authority.uid) || authority.uid <= 0) fail('review_required')
    let path = authority.home
    const stamps = []
    for (const segment of ['', '.orca', 'bots', parseFolder(folder)]) {
      const code = segment === '' ? 'review_required' : 'bot_folder'
      path = join(path, segment)
      guard()
      try {
        const info = await lstat(path, { bigint: true })
        guard()
        if (!info.isDirectory() || info.uid !== BigInt(authority.uid) || (info.mode & 0o022n) ||
            await realpath(path) !== path) fail(code)
        stamps.push(String(info.dev) + ':' + String(info.ino))
      } catch { guard(); fail(code) }
      guard()
    }
    return stamps.join('/')
  }

  private async metadata(call: Call, selector: string, folder: string, agent: Agent): Promise<BotSelection> {
    const reply = (await call('target', { selector, folder, agent })).value
    try {
      const row = exact(reply, ['bot', 'name', 'folder', 'folderKey', 'agent'])
      const target = { bot: parseBot(row.bot), name: parseBot(row.name), folder: parseFolder(row.folder),
        folderKey: parseFolderKey(row.folderKey), agent: parseAgent(row.agent) }
      if (!canonicalBot(target) || target.name.length > 64 || ['folder:.', 'folder:..'].includes(target.folderKey))
        fail('review_required')
      return target
    } catch { return fail('review_required') }
  }

  private async workspace(call: Call, authority: DesktopAuthority, target: BotSelection): Promise<void> {
    const { folder, name, folderKey } = target
    const row = record((await call('worktree', { folderKey, folder, name })).value)
    if (row?.path !== join(authority.home, '.orca', 'bots', folder) || row.id !== folderKey ||
        row.displayName !== name || row.hostId !== 'local' || row.environment !== 'local' || row.botOwned !== true)
      fail('review_required')
  }

  private async locked<T>(target: BotSelection, dirStamp: string | undefined, authority: DesktopAuthority,
    call: Call, guard: Guard, read: () => Promise<T>): Promise<{ value: T; stamp: string }> {
    if (!canonicalBot(target) || target.name.length > 64 || ['folder:.', 'folder:..'].includes(target.folderKey))
      fail('rebind_required')
    try {
      const stamp = await this.directory(authority, target.folder, guard)
      if (dirStamp !== undefined && dirStamp !== stamp) fail('rebind_required')
      await this.workspace(call, authority, target)
      const value = await read()
      if (await this.directory(authority, target.folder, guard) !== stamp) fail('rebind_required')
      return { value, stamp }
    } catch (error) {
      const code = codeOf(error, 'review_required')
      if (isTargetCode(code) && code !== 'bot_unavailable') fail('rebind_required')
      throw error
    }
  }

  private async ensureSession(proof: VerifiedTarget, authority: DesktopAuthority, call: Call, guard: Guard, id: string): Promise<void> {
    if (!this.claimed.has(id) || this.retired.has(id)) fail('unproven')
    const result = await this.checkedMembers(proof, authority, call, guard)
    const member = result.find((row) => row.id === id)
    if (!member || member.home || member.closed) fail('unproven')
    await this.show(call, proof.target, id)
  }

  private async checkedMembers(proof: VerifiedTarget, authority: DesktopAuthority, call: Call, guard: Guard): Promise<Member[]> {
    const { target, dirStamp } = proof
    return (await this.locked(target, dirStamp, authority, call, guard, () => this.members(call, target))).value
  }

  private async members(call: Call, target: BotSelection): Promise<Member[]> {
    const listing = record((await call('chats', { ...target })).value)
    if (!listing || Reflect.ownKeys(listing).length !== 2 || listing.bot !== target.name ||
        !Array.isArray(listing.chats) || listing.chats.length > 10000) fail('unproven')
    const seen = new Set<string>()
    const chats = Array.from(listing.chats, (item: unknown) => {
      const row = record(item)
      if (!row || Reflect.ownKeys(row).length !== 3 || typeof row.home !== 'boolean' ||
          typeof row.closed !== 'boolean') fail('unproven')
      const group = typeof row.id === 'string' ? GROUP_MEMBER.exec(row.id) : null
      const id = group ? group[1] : sessionId(row.id)
      if (seen.has(id)) fail('unproven')
      seen.add(id)
      return { id, home: row.home, closed: row.closed }
    })
    return chats
  }

  private async show(call: Call, target: BotSelection, id: string): Promise<void> {
    const shown = record((await call('show', { id })).value)
    if (shown?.kind !== 'chat' || sessionId(shown.orcaSessionId) !== id ||
        !Array.isArray(shown.places) || shown.places.length !== 1) fail('unproven')
    const place = record(shown.places[0])
    if (place?.kind !== 'chat' || sessionId(place.orcaSessionId) !== id || place.agent !== target.agent ||
        place.worktreeId !== target.folderKey || place.hostId !== 'local') fail('unproven')
  }
}
