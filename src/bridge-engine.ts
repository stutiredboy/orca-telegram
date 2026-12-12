import type { OrcaWorkerApi } from 'orca/worker'
import { Outbox } from './file-outbox'
import { BindingStore, randomTicket } from './private-state'
import { CHAT_WINDOW_LIMIT, CHAT_WINDOW_WARNING, fingerprints, hasPrefix, MIN_TURN_ENTRIES, type Page } from './private-session'
import { syncDiff } from './sync-watcher'
import { acceptUpdate, outText, ownerId, tokenBotId, updateId, type AcceptedUpdate } from './telegram-input'
import { delay, type TelegramApi, type UpdatePage } from './telegram-api'
import { BridgeError, DEFAULT_LANGUAGE, codeOf, fail, languageOf, record, type Agent, type BindingCard, type BindingSecret,
  type BotSelection, type Code, type Guard, type Language, type Preview, type RunState, type Snapshot } from './types'
import type { OrcaAdapter, Session } from './orca-cli'
import type { DesktopAuthority } from './cli-transport'

type Caller = { panel: string; signal: AbortSignal }
type Generation = { authority: DesktopAuthority; cancel: AbortController }
type Operation = { signal: AbortSignal; guard: Guard }
type Flag = 'sync' | 'mirror' | 'upload'
type Job = () => Promise<void>
type Clock = { wall: number; monotonic: number }
type SyncWaiter = { resolve: () => void; reject: (error: unknown) => void }
type SyncPass = {
  session: Session; mode: AbortController; cancel: AbortController; waiters: Set<SyncWaiter>
  automatic: boolean; sampled: boolean; catchUp: boolean
}
type Run = {
  binding: BindingSecret; gen: Generation; cancel: AbortController; state: RunState; revision: string
  sync: boolean; mirror: boolean; upload: boolean; syncCancel: AbortController; fileCancel: AbortController
  outbox: Outbox; fileTickets: Map<string, string>; session?: Session; baseline: string[] | null
  chatWindow: Snapshot['bindings'][number]['chatWindow']
  offset?: number; messageHigh: number; timeHigh: number; floor: number; lastPoll: Clock; nonces: Set<string>
  queue: Job[]; working: boolean; polling?: Promise<void>
  cancelSyncTimer?: () => void; syncPass?: SyncPass; lastCode: Code | null
}
type Ticket<T> = { panel: string; gen: Generation; expires: number; value: T }

export type BridgeDeps = {
  telegram: TelegramApi
  orca: OrcaAdapter
  retired: Set<string>
  wall?: () => number
  now?: () => number
  wait?: typeof delay
  syncTimer?: (action: () => void, delayMs: number) => () => void
}

const MAX_PENDING = 8
const TICKET_MS = 60000
const POLL_GAP = 90000
const CLOCK_SKEW = 5000

export class BridgeEngine {
  private readonly store: BindingStore
  private readonly runs = new Map<string, Run>()
  private readonly failures = new Map<string, Code>()
  private readonly selection = new Map<string, Ticket<BotSelection>>()
  private readonly reviews = new Map<string, Ticket<BindingSecret>>()
  private control = new AbortController()
  private gen: Generation | undefined
  private checking: Promise<void> | undefined
  private language: Language = DEFAULT_LANGUAGE
  private compatibility: Snapshot['compatibility'] = 'unchecked'
  private revision = randomTicket()
  private lastCode: Code | null = null
  private dead = false
  private readonly wall: () => number
  private readonly now: () => number
  private readonly wait: typeof delay

  constructor(private readonly host: OrcaWorkerApi, private readonly deps: BridgeDeps) {
    this.store = new BindingStore(host.storage, host.secrets, () => this.invalidate('storage_failed'))
    this.wall = deps.wall ?? Date.now
    this.now = deps.now ?? (() => performance.now())
    this.wait = deps.wait ?? delay
  }

  async init(): Promise<void> {
    await this.store.init()
    await this.refreshLanguage()
  }

  async pulse(): Promise<void> {
    if (this.dead) fail('stopped')
    await this.store.verifyIndex()
  }

  indexChanged(key: string): void {
    this.store.onChange(key)
  }

  async refreshLanguage(): Promise<void> {
    try {
      this.language = languageOf(await this.host.settings.get('language'))
    } catch {
      this.language = DEFAULT_LANGUAGE
    }
    this.changed()
  }

  async setLanguage(language: Language): Promise<void> {
    await this.host.settings.set('language', language)
    this.language = language
    this.changed()
  }

  state(): Snapshot {
    return {
      revision: this.revision, language: this.language, compatibility: this.compatibility, lastCode: this.lastCode,
      bindings: this.store.slots.map((slot) => {
        const run = this.runs.get(slot.id)
        return {
          id: slot.id, state: run?.state ?? (slot.phase === 'ready' && !this.failures.has(slot.id) &&
            this.lastCode !== 'storage_failed' ? 'stopped' : 'blocked'),
          revision: run?.revision ?? '', verified: run?.state === 'verified',
          sync: run?.sync ?? false, mirror: run?.mirror ?? false, upload: run?.upload ?? false,
          hasSession: run?.session !== undefined, pendingCount: (run?.queue.length ?? 0) + (run?.working ? 1 : 0),
          chatWindow: run?.chatWindow ?? 'normal',
          lastCode: run?.lastCode ?? this.failures.get(slot.id) ?? (slot.phase !== 'ready' ? 'storage_failed' : null)
        }
      })
    }
  }

  async preflight(caller: Caller): Promise<void> {
    if (this.gen) {
      const op = this.operation(caller, this.gen)
      await this.verify(this.gen, op)
      return
    }
    if (this.checking) fail('busy')
    const op = this.operation(caller)
    const flight = (async () => {
      try {
        const authority = await this.deps.orca.preflight(op.signal, op.guard)
        op.guard()
        this.gen = { authority, cancel: new AbortController() }
        this.compatibility = 'ready'
        this.lastCode = null
        this.changed()
      } catch (error) {
        op.guard()
        this.invalidate(codeOf(error, 'review_required'))
        throw error
      }
    })()
    this.checking = flight
    try {
      await flight
    } finally {
      if (this.checking === flight) this.checking = undefined
    }
  }

  async resolveBot(bot: string, folder: string, agent: Agent, caller: Caller): Promise<{ selection: string; bot: string; folder: string; agent: Agent }> {
    const gen = this.current()
    const op = this.operation(caller, gen)
    const target = await this.deps.orca.resolve(bot, folder, agent, gen.authority, op.signal, op.guard)
    op.guard()
    const selection = this.issue(this.selection, target, gen, caller.panel)
    return { selection, bot: target.name, folder: target.folder, agent: target.agent }
  }

  async bind(selection: string, owner: string, token: string, caller: Caller): Promise<{ id: string }> {
    const gen = this.current()
    const op = this.operation(caller, gen)
    const target = this.consume(this.selection, selection, gen, caller.panel)
    const botId = tokenBotId(token)
    if (!ownerId(owner) || !botId || botId === owner) fail('invalid_input')
    await this.verify(gen, op)
    await this.store.checkOwner(owner, op.guard)
    if (await this.deps.telegram.getMe(token, op) !== botId) fail('review_required')
    op.guard()
    await this.deps.telegram.assertNoWebhook(token, op)
    await this.verify(gen, op)
    const id = await this.store.bind(target, owner, botId, token, op.guard)
    op.guard()
    this.changed()
    return { id }
  }

  async review(id: string, caller: Caller): Promise<BindingCard> {
    if (this.failures.get(id) === 'storage_failed') fail('storage_failed')
    const gen = this.current()
    const op = this.operation(caller, gen)
    await this.verify(gen, op)
    const binding = await this.store.read(id, op.guard)
    op.guard()
    await this.verifyTarget(binding, gen, op)
    const current = await this.store.read(id, op.guard)
    if (JSON.stringify(binding) !== JSON.stringify(current)) fail('review_required')
    op.guard()
    const ticket = this.issue(this.reviews, binding, gen, caller.panel)
    const { target, ownerId, tgBotId } = binding
    return { id, bot: target.name, folder: target.folder, agent: target.agent, ownerId, tgBotId, ticket }
  }

  async start(id: string, ticket: string, owner: string, caller: Caller): Promise<void> {
    const gen = this.current()
    const op = this.operation(caller, gen)
    const expected = this.consume(this.reviews, ticket, gen, caller.panel)
    if (expected.id !== id || expected.ownerId !== owner || this.runs.has(id)) fail('denied')
    await this.verify(gen, op)
    const current = await this.store.read(id, op.guard)
    if (JSON.stringify(expected) !== JSON.stringify(current)) fail('review_required')
    await this.admit(current, gen, op)
  }

  stop(id: string): void {
    this.cancelControls()
    const run = this.runs.get(id)
    if (run) this.retire(run)
    if (this.failures.get(id) !== 'storage_failed') this.failures.delete(id)
    this.changed()
  }

  stopAll(): void {
    this.cancelControls()
    this.dropRuns()
    for (const [id, code] of this.failures) if (code !== 'storage_failed') this.failures.delete(id)
    this.changed()
  }

  async revoke(id: string): Promise<void> {
    this.stop(id)
    this.failures.set(id, 'storage_failed')
    this.changed()
    try {
      await this.store.revoke(id)
      this.failures.delete(id)
    } finally {
      this.changed()
    }
  }

  async resetChat(id: string, revision: string, caller: Caller): Promise<void> {
    const prior = this.runFor(id, revision)
    this.stop(id)
    const op = this.operation(caller, prior.gen)
    await this.verify(prior.gen, op)
    const binding = await this.store.read(id, op.guard)
    if (JSON.stringify(binding) !== JSON.stringify(prior.binding)) fail('review_required')
    await this.admit(binding, prior.gen, op)
  }

  async setFlag(id: string, revision: string, flag: Flag, on: boolean, caller: Caller): Promise<void> {
    const run = this.runFor(id, revision)
    if (on && (run.state !== 'verified' || (flag !== 'upload' && !run.session) ||
        (flag === 'mirror' && !run.sync))) fail('denied')
    if (on) {
      const authorized = await this.authorize(run, this.runOperation(run, undefined, caller))
      authorized()
      this.runFor(id, revision)
    }
    if (flag === 'upload') {
      run.upload = on
      run.fileCancel.abort()
      run.fileCancel = new AbortController()
      run.outbox.close()
      run.fileTickets.clear()
    } else {
      run[flag] = on
      if (!run.sync) run.mirror = false
      const old = run.syncCancel
      run.syncCancel = new AbortController()
      run.syncPass = undefined
      old.abort()
      run.baseline = null
      this.schedule(run, 0)
    }
    run.revision = randomTicket()
    this.changed()
  }

  async syncNow(id: string, revision: string, caller: Caller): Promise<void> {
    const run = this.runFor(id, revision)
    if (!run.sync || !run.session) fail('denied')
    const op = this.runOperation(run, run.syncCancel, caller)
    op.guard()
    const session = run.session
    const pass = this.requestSync(run, session, false)
    const needsLaterSample = pass.sampled && !pass.catchUp
    await this.waitSync(pass, op)
    if (needsLaterSample) {
      op.guard()
      await this.waitSync(this.requestSync(run, session, false, true), op)
    }
  }

  async sendText(id: string, revision: string, input: string, caller: Caller): Promise<void> {
    const run = this.runFor(id, revision)
    const op = this.runOperation(run, undefined, caller)
    const text = outText(input, run.binding.token, run.nonces)
    await this.enqueue(run, async () => {
      await this.forwardText(run, text, undefined, op)
    })
  }

  async prepareFile(id: string, revision: string, name: string, caller: Caller): Promise<Preview> {
    const run = this.runFor(id, revision)
    if (!run.upload) fail('denied')
    const op = this.runOperation(run, run.fileCancel, caller)
    const authorized = await this.authorize(run, op)
    authorized()
    const preview = await run.outbox.prepare(name, caller.panel, op.guard, op.signal)
    op.guard()
    run.fileTickets.clear()
    run.fileTickets.set(preview.ticket, caller.panel)
    return { ...preview, bot: run.binding.target.name, ownerId: run.binding.ownerId, tgBotId: run.binding.tgBotId }
  }

  async confirmFile(ticket: string, caller: Caller): Promise<void> {
    const run = [...this.runs.values()].find((run) => run.fileTickets.get(ticket) === caller.panel)
    if (!run || !run.upload) fail('expired')
    const op = this.runOperation(run, run.fileCancel, caller)
    const confirmation = run.outbox.confirm(ticket, caller.panel, op.guard, op.signal, async (bytes, check) => {
      await this.deliver(run, () => this.deps.telegram.sendDocument(run.binding, bytes, {
        ...op, before: async () => {
          await this.verify(run.gen, op)
          const file = await check()
          const credentials = await this.checkCredentials(run, op)
          return () => {
            credentials()
            file()
          }
        }
      }))
    }, () => this.authorize(run, op), (action) => this.enqueue(run, action))
    try {
      await confirmation
    } finally {
      run.fileTickets.delete(ticket)
    }
  }

  cancelFile(ticket: string, caller: Caller): void {
    for (const run of this.runs.values()) {
      if (run.fileTickets.get(ticket) !== caller.panel) continue
      run.fileTickets.delete(ticket)
      run.outbox.cancel(ticket, caller.panel)
    }
  }

  invalidate(code: Code = 'review_required'): void {
    const gen = this.gen
    this.gen = undefined
    this.compatibility = 'review_required'
    this.lastCode = code
    this.cancelControls()
    this.dropRuns()
    gen?.cancel.abort()
    this.changed()
  }

  dispose(): void {
    this.dead = true
    this.invalidate('stopped')
  }

  private current(): Generation {
    if (!this.gen || this.dead) fail('review_required')
    return this.gen
  }

  private operation(caller: Caller, gen?: Generation): Operation {
    const control = this.control
    const signals = [control.signal, caller.signal]
    if (gen) signals.push(gen.cancel.signal)
    const signal = AbortSignal.any(signals)
    return { signal, guard: () => {
      if (signal.aborted || this.dead || control !== this.control || (gen && this.gen !== gen)) fail('stopped')
    } }
  }

  private runOperation(run: Run, mode?: AbortController, caller?: Caller, needsOwner = true): Operation {
    const signals = [run.cancel.signal, run.gen.cancel.signal]
    if (mode) signals.push(mode.signal)
    if (caller) signals.push(caller.signal)
    const signal = AbortSignal.any(signals)
    return { signal, guard: () => {
      if (signal.aborted || this.dead || this.gen !== run.gen || this.runs.get(run.binding.id) !== run ||
        (needsOwner && run.state !== 'verified')) fail('stopped')
    } }
  }

  private runFor(id: string, revision: string): Run {
    const run = this.runs.get(id)
    if (!run || run.revision !== revision) fail('stopped')
    return run
  }

  private async verify(gen: Generation, op: Operation): Promise<void> {
    op.guard()
    try {
      await this.deps.orca.verify(gen.authority, op.signal, op.guard)
      op.guard()
    } catch (error) {
      if (!op.signal.aborted && codeOf(error, 'review_required') !== 'busy' && this.gen === gen) this.invalidate()
      throw error
    }
  }

  private async verifyTarget(binding: BindingSecret, gen: Generation, op: Operation): Promise<void> {
    const { target } = binding
    const checked = await this.deps.orca.resolve(target.bot, target.folder, target.agent, gen.authority, op.signal, op.guard)
    op.guard()
    if (checked.bot !== target.bot || checked.name !== target.name || checked.folder !== target.folder ||
        checked.folderKey !== target.folderKey || checked.agent !== target.agent) fail('review_required')
  }

  private async authorize(run: Run, op: Operation): Promise<Guard> {
    await this.verify(run.gen, op)
    return this.checkCredentials(run, op)
  }

  private async checkCredentials(run: Run, op: Operation): Promise<Guard> {
    op.guard()
    const lease = this.store.lease()
    let binding: BindingSecret
    try {
      binding = await this.store.read(run.binding.id, op.guard)
    } catch (error) {
      if (!op.signal.aborted) this.block(run, 'storage_failed')
      throw error
    }
    op.guard()
    lease()
    if (JSON.stringify(binding) !== JSON.stringify(run.binding)) {
      this.block(run, 'review_required')
      fail('stopped')
    }
    return () => {
      op.guard()
      lease()
    }
  }

  private delivery(run: Run, op: Operation): Operation & { before: () => Promise<Guard> } {
    return { ...op, before: () => this.authorize(run, op) }
  }

  private async deliver<T>(run: Run, action: () => Promise<T>): Promise<T> {
    try {
      return await action()
    } catch (error) {
      const code = codeOf(error, 'transport_failed')
      if (code === 'review_required' || code === 'poll_conflict' || code === 'proxy_conflict') this.block(run, code)
      throw error
    }
  }

  private async forwardText(run: Run, text: string, replyTo: number | undefined, op: Operation): Promise<void> {
    outText(text, run.binding.token, run.nonces)
    await this.deliver(run, () => this.deps.telegram.sendText(run.binding, text, replyTo, this.delivery(run, op)))
  }

  private issue<T>(map: Map<string, Ticket<T>>, value: T, gen: Generation, panel: string): string {
    for (const [key, ticket] of map) {
      if (ticket.expires <= this.now() || ticket.panel === panel) map.delete(key)
    }
    if (map.size >= 32) fail('busy')
    const id = randomTicket()
    map.set(id, { value, panel, gen, expires: this.now() + TICKET_MS })
    return id
  }

  private consume<T>(map: Map<string, Ticket<T>>, id: string, gen: Generation, panel: string): T {
    const ticket = map.get(id)
    if (!ticket || ticket.panel !== panel || ticket.gen !== gen) fail('expired')
    map.delete(id)
    if (ticket.expires <= this.now()) fail('expired')
    return ticket.value
  }

  private cancelControls(): void {
    const previous = this.control
    this.control = new AbortController()
    this.selection.clear()
    this.reviews.clear()
    this.checking = undefined
    previous.abort()
  }

  private async admit(binding: BindingSecret, gen: Generation, control: Operation): Promise<void> {
    control.guard()
    if (this.runs.has(binding.id)) fail('busy')
    const run: Run = {
      binding, gen, state: 'verifying', revision: randomTicket(),
      cancel: new AbortController(), syncCancel: new AbortController(), fileCancel: new AbortController(),
      sync: false, mirror: false, upload: false, baseline: null,
      outbox: new Outbox(gen.authority.home, gen.authority.uid, this.now), fileTickets: new Map(),
      floor: 0, timeHigh: 0, messageHigh: 0, lastPoll: this.clock(), nonces: new Set(),
      working: false, queue: [], chatWindow: 'normal', lastCode: null
    }
    this.runs.set(binding.id, run)
    this.failures.delete(binding.id)
    this.changed()
    const active = this.runOperation(run, undefined, undefined, false)
    const op: Operation = { signal: AbortSignal.any([active.signal, control.signal]), guard: () => {
      active.guard()
      control.guard()
    } }
    try {
      await this.verifyTarget(binding, gen, op)
      await this.verify(gen, op)
      const authority = this.delivery(run, op)
      if (await this.deliver(run, () => this.deps.telegram.getMe(binding.token, authority)) !== binding.tgBotId) {
        fail('review_required')
      }
      op.guard()
      await this.deliver(run, () => this.deps.telegram.assertNoWebhook(binding.token, authority))
      const current = await this.checkCredentials(run, op)
      current()
      op.guard()
      run.state = 'draining'
      this.changed()
      run.polling = this.poll(run, active).catch((error: unknown) => this.block(run, codeOf(error, 'transport_failed')))
    } catch (error) {
      this.block(run, codeOf(error, 'review_required'))
      throw error
    }
  }

  private async poll(run: Run, op: Operation): Promise<void> {
    let seed: UpdatePage | undefined
    const started = this.clock()
    const checkBudget = (clock: Clock) => {
      if (this.elapsed(started, clock) >= 60000) fail('backlog_limit')
    }
    for (let i = 0; i < 30; i++) {
      op.guard()
      const page = await this.pollPage(run, op, 0, 100, checkBudget)
      op.guard()
      this.checkClock(run, page.date, checkBudget)
      if (!page.updates.length) {
        seed = page
        break
      }
      const ids = this.batch(page, run.offset)
      const current = await this.checkCredentials(run, op)
      current()
      this.checkClock(run, page.date, checkBudget)
      for (const id of ids.keys()) run.offset = Math.max(run.offset ?? 0, id + 1)
    }
    if (!seed) fail('backlog_limit')
    run.floor = seed.date
    await this.wait(1000, op.signal)
    op.guard()
    const current = await this.checkCredentials(run, op)
    current()
    this.checkPollGap(run, checkBudget)
    run.state = 'listening'
    this.changed()
    let errors = 0
    while (!op.signal.aborted) {
      op.guard()
      this.checkPollGap(run)
      const capacity = MAX_PENDING - run.queue.length
      if (capacity <= 0) {
        await this.wait(150, op.signal)
        continue
      }
      try {
        const page = await this.pollPage(run, op, 25, Math.min(20, capacity))
        op.guard()
        this.checkClock(run, page.date)
        const ids = this.batch(page, run.offset)
        errors = 0
        if (ids.size) {
          const current = await this.checkCredentials(run, op)
          current()
          this.checkClock(run, page.date)
        }
        for (const id of [...ids.keys()].sort((a, b) => a - b)) {
          op.guard()
          const accepted = acceptUpdate(ids.get(id), run.binding.ownerId, run.floor, page.date)
          if (!accepted || accepted.messageId <= run.messageHigh) {
            run.offset = id + 1
            continue
          }
          if (run.queue.length >= MAX_PENDING) break
          run.offset = id + 1
          run.messageHigh = accepted.messageId
          run.state = 'verified'
          const work = this.runOperation(run)
          void this.enqueue(run, () => this.dispatchText(run, accepted, work)).catch((error: unknown) => {
            if (this.runs.get(run.binding.id) !== run) return
            run.lastCode = codeOf(error, 'unproven')
            this.changed()
          })
        }
      } catch (error) {
        op.guard()
        const code = codeOf(error, 'transport_failed')
        if (code === 'poll_conflict' || code === 'review_required' || code === 'proxy_conflict' || ++errors >= 5) throw error
        await this.wait(Math.min(30000, 1000 * 2 ** (errors - 1)), op.signal)
      }
    }
  }

  private batch(page: UpdatePage, offset = 0): Map<number, unknown> {
    const ids = new Map<number, unknown>()
    for (const value of page.updates) {
      const id = updateId(record(value)?.update_id)
      if (id === null) fail('transport_failed')
      if (id < offset) continue
      if (!ids.has(id)) ids.set(id, value)
      else if (JSON.stringify(ids.get(id)) !== JSON.stringify(value)) ids.set(id, null)
    }
    return ids
  }

  private async pollPage(run: Run, op: Operation, timeout: 0 | 25, limit: number, budget?: (clock: Clock) => void): Promise<UpdatePage> {
    this.checkPollGap(run, budget)
    return this.deliver(run, () => this.deps.telegram.poll(run.binding.token, { offset: run.offset, timeout, limit }, {
      ...op, before: async () => {
        const credentials = await this.authorize(run, op)
        return () => {
          credentials()
          this.checkPollGap(run, budget)
        }
      }
    }))
  }

  private clock(): Clock {
    return { wall: this.wall(), monotonic: this.now() }
  }

  private elapsed(from: Clock, to: Clock): number {
    const wall = to.wall - from.wall
    const monotonic = to.monotonic - from.monotonic
    if (!Number.isFinite(wall) || !Number.isFinite(monotonic) || wall < 0 || monotonic < 0 ||
        Math.abs(wall - monotonic) > CLOCK_SKEW) fail('review_required')
    return Math.max(wall, monotonic)
  }

  private checkPollGap(run: Run, budget?: (clock: Clock) => void): Clock {
    const clock = this.clock()
    if (this.elapsed(run.lastPoll, clock) > POLL_GAP) fail('review_required')
    budget?.(clock)
    return clock
  }

  private checkClock(run: Run, date: number, budget?: (clock: Clock) => void): void {
    const clock = this.checkPollGap(run, budget)
    if (!Number.isSafeInteger(date) || date <= 0 || Math.abs(Math.floor(clock.wall / 1000) - date) > 60 ||
        date < run.timeHigh) fail('review_required')
    run.lastPoll = clock
    run.timeHigh = date
  }

  private enqueue(run: Run, action: Job, signal?: AbortSignal): Promise<void> {
    if (run.queue.length >= MAX_PENDING) fail('busy')
    const promise = new Promise<void>((resolve, reject) => {
      const remove = () => {
        const index = run.queue.indexOf(work)
        if (index < 0) return
        run.queue.splice(index, 1)
        reject(new BridgeError('stopped'))
        this.changed()
      }
      const work = async () => {
        signal?.removeEventListener('abort', remove)
        try {
          if (run.cancel.signal.aborted || signal?.aborted) fail('stopped')
          await action()
          resolve()
        } catch (error) {
          reject(error)
        }
      }
      run.queue.push(work)
      signal?.addEventListener('abort', remove, { once: true })
      if (signal?.aborted) remove()
    })
    this.pump(run)
    this.changed()
    return promise
  }

  private pump(run: Run): void {
    if (run.working) return
    const work = run.queue.shift()
    if (!work) return
    run.working = true
    void work().finally(() => {
      run.working = false
      if (this.runs.get(run.binding.id) === run) this.changed()
      this.pump(run)
    }).catch(() => {})
  }

  private async dispatchText(run: Run, update: AcceptedUpdate, op: Operation): Promise<void> {
    if (update.kind === 'help') {
      const help = this.language === 'zh' ?
        '已确认本人私聊。发送普通文字开始对话。' : 'Your private chat is verified. Send plain text to start a conversation.'
      await this.forwardText(run, help, update.messageId, op)
      return
    }
    let reply: string | null
    try {
      const authorized = await this.authorize(run, op)
      authorized()
      const { orca } = this.deps
      const { binding, gen } = run
      if (!run.session) {
        const created = await orca.createEmpty(binding.target, gen.authority, op.signal, op.guard)
        op.guard()
        run.session = created
      }
      const session = run.session
      const before = await orca.page(binding.target, session, gen.authority, op.signal, op.guard)
      op.guard()
      if (before.state === 'working' || (before.entries.length && before.state !== 'done') ||
          !hasPrefix(session.last, fingerprints(before))) fail('unproven')
      this.observeChatWindow(run, before)
      if (run.chatWindow === 'full') return
      const mirror = run.sync ? this.runOperation(run, run.syncCancel) : undefined
      const syncLease = run.syncCancel
      if (mirror && before.state === 'done') {
        await this.processSyncPage(run, before, mirror).catch(() => {})
      }
      op.guard()
      const sendAllowed = await this.authorize(run, op)
      sendAllowed()
      const result = await orca.send(binding.target, session, before, update.text, gen.authority, op.signal, op.guard,
        async (nonce) => {
          const credentials = await this.checkCredentials(run, op)
          return () => {
            credentials()
            run.nonces.add(nonce)
          }
        })
      op.guard()
      session.last = fingerprints(result.final)
      this.observeChatWindow(run, result.final)
      if (run.sync && run.syncCancel === syncLease) run.baseline = session.last
      reply = result.reply
    } catch (error) {
      this.block(run, 'new_chat_required')
      throw error
    }
    this.schedule(run)
    this.changed()
    if (reply !== null) await this.forwardText(run, reply, update.messageId, op)
  }

  private observeChatWindow(run: Run, page: Page): void {
    const size = page.entries.length
    const next = CHAT_WINDOW_LIMIT - size < MIN_TURN_ENTRIES ? 'full' : size >= CHAT_WINDOW_WARNING ? 'near' : 'normal'
    if (run.chatWindow === next) return
    run.chatWindow = next
    this.changed()
  }

  private async sync(run: Run, session: Session, op: Operation, sampled: () => void): Promise<void> {
    op.guard()
    if (!run.sync || run.session !== session) fail('denied')
    const authorized = await this.authorize(run, op)
    authorized()
    let page: Awaited<ReturnType<OrcaAdapter['page']>>
    try {
      page = await this.deps.orca.page(run.binding.target, session, run.gen.authority, op.signal, op.guard)
    } catch (error) {
      if (!op.signal.aborted && codeOf(error, 'unproven') !== 'busy') this.block(run, 'new_chat_required')
      throw error
    }
    op.guard()
    sampled()
    if (page.state === 'done') await this.processSyncPage(run, page, op)
  }

  private async processSyncPage(run: Run, page: Awaited<ReturnType<OrcaAdapter['page']>>, op: Operation): Promise<void> {
    op.guard()
    if (!run.session || !hasPrefix(run.session.last, fingerprints(page))) {
      this.block(run, 'new_chat_required')
      fail('unproven')
    }
    this.observeChatWindow(run, page)
    const diff = syncDiff(run.baseline, page, run.mirror)
    run.baseline = diff.next
    const text = diff.messages.map((item) => outText(item, run.binding.token, run.nonces))
    for (const item of text) {
      await this.forwardText(run, item, undefined, op)
      op.guard()
    }
  }

  private async waitSync(pass: SyncPass, op: Operation): Promise<void> {
    op.guard()
    if (pass.waiters.size >= MAX_PENDING) fail('busy')
    await new Promise<void>((resolve, reject) => {
      const leave = () => {
        pass.waiters.delete(waiter)
        op.signal.removeEventListener('abort', abort)
      }
      const waiter: SyncWaiter = {
        resolve: () => { leave(); resolve() },
        reject: (error) => { leave(); reject(error) }
      }
      const abort = () => {
        waiter.reject(new BridgeError('stopped'))
        if (!pass.automatic && pass.waiters.size === 0) pass.cancel.abort()
      }
      pass.waiters.add(waiter)
      op.signal.addEventListener('abort', abort, { once: true })
    })
    op.guard()
  }

  private requestSync(run: Run, session: Session, automatic: boolean, catchUp = false): SyncPass {
    const mode = run.syncCancel
    const current = run.syncPass
    if (current?.session === session && current.mode === mode && !current.cancel.signal.aborted) {
      current.automatic ||= automatic
      current.catchUp ||= catchUp
      return current
    }
    const cancel = new AbortController()
    const active = this.runOperation(run, mode)
    const signal = AbortSignal.any([active.signal, cancel.signal])
    const op = { signal, guard: () => {
      active.guard()
      if (signal.aborted || run.session !== session) fail('stopped')
    } }
    const result = this.enqueue(run, () => this.sync(run, session, op, () => { pass.sampled = true }), signal)
    const pass: SyncPass = { session, mode, cancel, waiters: new Set(), automatic, sampled: false, catchUp }
    run.syncPass = pass
    const finish = (settle: (waiter: SyncWaiter) => void, error?: unknown) => {
      if (run.syncPass === pass && this.runs.get(run.binding.id) === run) {
        run.syncPass = undefined
        if (error && pass.automatic && !signal.aborted) run.lastCode = codeOf(error, 'unproven')
        this.schedule(run)
        this.changed()
      }
      for (const waiter of pass.waiters) settle(waiter)
    }
    void result.then(() => finish((waiter) => waiter.resolve()),
      (error: unknown) => finish((waiter) => waiter.reject(error), error)).catch(() => {})
    return pass
  }

  private schedule(run: Run, ms = 15000): void {
    run.cancelSyncTimer?.()
    run.cancelSyncTimer = undefined
    const { session, syncCancel: mode } = run
    if (!run.sync || !session || run.state !== 'verified' || run.cancel.signal.aborted || run.syncPass) return
    const tick = () => {
      if (run.cancelSyncTimer !== cancel || this.runs.get(run.binding.id) !== run ||
          run.syncCancel !== mode || run.session !== session || !run.sync) return
      run.cancelSyncTimer = undefined
      try {
        this.requestSync(run, session, true)
      } catch (error) {
        run.lastCode = codeOf(error, 'unproven')
        this.schedule(run)
        this.changed()
      }
    }
    const timer = this.deps.syncTimer ?? ((action, delayMs) => {
      const handle = setTimeout(action, delayMs)
      return () => clearTimeout(handle)
    })
    const cancel = timer(tick, ms)
    run.cancelSyncTimer = cancel
  }

  private dropRuns(): void {
    const retired = [...this.runs.values()]
    this.runs.clear()
    for (const run of retired) this.clean(run)
  }

  private retire(run: Run): void {
    this.runs.delete(run.binding.id)
    this.clean(run)
  }

  private clean(run: Run): void {
    run.cancel.abort()
    run.syncCancel.abort()
    run.fileCancel.abort()
    run.cancelSyncTimer?.()
    run.cancelSyncTimer = undefined
    run.syncPass = undefined
    if (run.session) this.deps.retired.add(run.session.id)
    run.session = undefined
    run.baseline = null
    run.offset = undefined
    run.nonces.clear()
    run.fileTickets.clear()
    run.outbox.close()
    for (const action of run.queue.splice(0)) void action().catch(() => {})
  }

  private block(run: Run, error: Code): void {
    if (this.runs.get(run.binding.id) !== run) return
    this.retire(run)
    this.failures.set(run.binding.id, error)
    this.changed()
  }

  private changed(): void {
    if (this.dead) return
    this.revision = randomTicket()
    try {
      this.host.panels.post('private.changed', this.state())
    } catch {}
  }
}
