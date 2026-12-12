import { lstat, realpath } from 'node:fs/promises'
import { join } from 'node:path'
import { parseAgent, parseBot, parseFolder, parseFolderKey, randomTicket } from './private-state'
import { acceptedReceipt, CHAT_WINDOW_LIMIT, checkWait, fingerprints, hasPrefix, MIN_TURN_ENTRIES,
  parsePage, proveReply, sessionId, wrapPrompt, type Page } from './private-session'
import { delay } from './telegram-api'
import { fail, record, type Agent, type BotSelection, type Guard } from './types'
import type { DesktopAuthority, CliDriver } from './cli-transport'

export type Session = { id: string; last: string[]; epoch?: string }

export interface OrcaAdapter {
  preflight(signal: AbortSignal, guard: Guard): Promise<DesktopAuthority>
  verify(authority: DesktopAuthority, signal: AbortSignal, guard: Guard): Promise<void>
  resolve(bot: string, folder: string, agent: Agent, authority: DesktopAuthority, signal: AbortSignal, guard: Guard): Promise<BotSelection>
  createEmpty(target: BotSelection, authority: DesktopAuthority, signal: AbortSignal, guard: Guard): Promise<Session>
  page(target: BotSelection, session: Session, authority: DesktopAuthority, signal: AbortSignal, guard: Guard): Promise<Page>
  send(target: BotSelection, session: Session, before: Page, text: string, authority: DesktopAuthority,
    signal: AbortSignal, guard: Guard, authorizeInput: (nonce: string) => Promise<Guard>): Promise<{ final: Page; reply: string | null }>
}

type Member = { id: string; home: boolean; closed: boolean }
type Call = (method: string, values: Record<string, string>) => Promise<{ value: unknown; exit: number }>

export class LocalOrca implements OrcaAdapter {
  constructor(private readonly cli: CliDriver, private readonly retired: Set<string>, private readonly claimed: Set<string>) {}

  preflight(signal: AbortSignal, guard: Guard) {
    return this.cli.preflight(signal, guard)
  }

  verify(authority: DesktopAuthority, signal: AbortSignal, guard: Guard) {
    return this.cli.verify(authority, signal, guard)
  }

  async resolve(bot: string, folder: string, agent: Agent, authority: DesktopAuthority, signal: AbortSignal, guard: Guard): Promise<BotSelection> {
    parseBot(bot)
    parseFolder(folder)
    parseAgent(agent)
    const path = join(authority.home, '.orca', 'bots', folder)
    try {
      if (!(await lstat(path)).isDirectory() || await realpath(path) !== path) fail('review_required')
    } catch {
      fail('review_required')
    }
    guard()
    const call = this.call(authority, signal, guard)
    const work = record((await call('worktree', { selector: 'path:' + path })).value)
    if (work?.path !== path || work.hostId !== 'local' || work.environment !== 'local' ||
        (work.createdWithAgent !== undefined && work.createdWithAgent !== agent)) fail('review_required')
    const folderKey = parseFolderKey(work.id)
    const listing = await this.members(call, bot)
    return { bot, folder, name: listing.bot, folderKey, agent }
  }

  async createEmpty(target: BotSelection, authority: DesktopAuthority, signal: AbortSignal, guard: Guard): Promise<Session> {
    const resolved = await this.resolve(target.bot, target.folder, target.agent, authority, signal, guard)
    if (resolved.folderKey !== target.folderKey || resolved.name !== target.name) fail('review_required')
    const call = this.call(authority, signal, guard)
    const prior = await this.members(call, target.bot)
    const launched = record((await call('launch', { agent: target.agent, folderKey: target.folderKey })).value)
    const id = sessionId(launched?.sessionId)
    if (launched?.kind !== 'structured' || launched.worktreeId !== target.folderKey || launched.warning !== undefined ||
        prior.bot !== target.name || prior.chats.some((member) => member.id === id) ||
        this.claimed.has(id) || this.retired.has(id)) fail('unproven')
    this.claimed.add(id)
    try {
      for (let attempt = 0; attempt < 4; attempt++) {
        const result = await this.members(call, target.bot)
        if (result.bot !== target.name) fail('unproven')
        const member = result.chats.find((row) => row.id === id)
        if (member) {
          if (member.home || member.closed) fail('unproven')
          await this.show(call, target, id)
          const empty = parsePage((await call('read', { id })).value, id, target.agent)
          if (empty.state === 'working' || empty.entries.length !== 0) fail('unproven')
          guard()
          return { id, last: [] }
        }
        await delay(250, signal)
      }
      fail('unproven')
    } catch (error) {
      this.retired.add(id)
      throw error
    }
  }

  async page(target: BotSelection, session: Session, authority: DesktopAuthority, signal: AbortSignal, guard: Guard): Promise<Page> {
    const call = this.call(authority, signal, guard)
    await this.ensureSession(call, target, session.id)
    return parsePage((await call('read', { id: session.id })).value, session.id, target.agent)
  }

  async send(target: BotSelection, session: Session, before: Page, text: string, authority: DesktopAuthority,
    signal: AbortSignal, guard: Guard, authorizeInput: (nonce: string) => Promise<Guard>): Promise<{ final: Page; reply: string | null }> {
    const call = this.call(authority, signal, guard)
    const cursor = fingerprints(before)
    if (!hasPrefix(session.last, cursor) || before.state === 'working' ||
        (before.entries.length && before.state !== 'done')) fail('unproven')
    if (CHAT_WINDOW_LIMIT - before.entries.length < MIN_TURN_ENTRIES) fail('new_chat_required')
    const nonce = randomTicket()
    const prompt = wrapPrompt(text, nonce)
    await this.ensureSession(call, target, session.id)
    const admitted = await this.cli.invokeLocal(authority, 'send', { id: session.id, text: prompt }, signal,
      guard, () => authorizeInput(nonce))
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
      const final = await this.page(target, session, authority, signal, guard)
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

  private async ensureSession(call: Call, target: BotSelection, id: string): Promise<void> {
    const result = await this.members(call, target.bot)
    const member = result.chats.find((row) => row.id === id)
    if (result.bot !== target.name || !member || member.home || member.closed || this.retired.has(id)) fail('unproven')
    await this.show(call, target, id)
  }

  private async members(call: Call, bot: string): Promise<{ bot: string; chats: Member[] }> {
    const listing = record((await call('chats', { bot })).value)
    if (!listing || !Array.isArray(listing.chats) || listing.chats.length > 10000) fail('unproven')
    const seen = new Set<string>()
    const chats = listing.chats.map((item: unknown) => {
      const row = record(item)
      const id = sessionId(row?.id)
      if (!row || typeof row.home !== 'boolean' || typeof row.closed !== 'boolean' || seen.has(id)) fail('unproven')
      seen.add(id)
      return { id, home: row.home, closed: row.closed }
    })
    return { bot: parseBot(listing.bot), chats }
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
