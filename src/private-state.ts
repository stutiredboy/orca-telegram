import { randomBytes, randomUUID } from 'node:crypto'
import type { OrcaWorkerApi } from 'orca/worker'
import { AGENTS, exact, fail, isTargetCode, BridgeError, type Agent, type BindingSecret, type BotSelection, type Guard } from './types'
import { ownerId, tokenBotId } from './telegram-input'

export const INDEX_KEY = 'private.index.v1'
export const SECRET_PREFIX = 'private.binding.v1.'
const MAX_SLOTS = 16

export type Phase = 'preparing' | 'ready' | 'deleting'
export type Slot = { id: string; phase: Phase }
type Index = { schema: 1; slots: Slot[] }

export function randomTicket(): string {
  return randomBytes(16).toString('hex')
}

export function slotId(value: unknown): string {
  if (typeof value !== 'string' || !/^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}(?![\s\S])/u.test(value)) fail('invalid_input')
  return value
}

export function parseAgent(value: unknown): Agent {
  const agent = AGENTS.find((choice) => choice === value)
  if (!agent) fail('invalid_input')
  return agent
}

export function parseBot(value: unknown): string {
  if (typeof value !== 'string' || value.length > 100 || value.trim() !== value || !value ||
      /[\p{C}\\/:]/u.test(value) || value.startsWith('--')) fail('invalid_input')
  return value
}

export function parseFolder(value: unknown): string {
  if (typeof value !== 'string' || value.length > 64 || !/^[a-z0-9]+(?:-[a-z0-9]+)*(?![\s\S])/u.test(value)) fail('invalid_input')
  return value
}

export function parseFolderKey(value: unknown): string {
  if (typeof value !== 'string' || !/^folder:[a-zA-Z0-9_.-]{1,128}(?![\s\S])/u.test(value)) fail('invalid_input')
  return value
}

export function canonicalBot(target: BotSelection): boolean {
  return /^[A-Za-z0-9][A-Za-z0-9_.-]{0,99}(?![\s\S])/u.test(target.bot) &&
    target.bot.toLowerCase() !== target.name.toLowerCase()
}

function conflicts(a: BotSelection, b: BotSelection): boolean {
  return a.name.toLowerCase() === b.name.toLowerCase() || a.folderKey === b.folderKey ||
    a.folder === b.folder || (canonicalBot(a) && canonicalBot(b) && a.bot === b.bot)
}

function phase(value: unknown): Phase {
  if (value !== 'preparing' && value !== 'ready' && value !== 'deleting') fail('storage_failed')
  return value
}

function parseIndex(value: unknown): Index {
  if (value === null) return { schema: 1, slots: [] }
  const index = exact(value, ['schema', 'slots'])
  if (index.schema !== 1 || !Array.isArray(index.slots) || index.slots.length > MAX_SLOTS) fail('storage_failed')
  const ids = new Set<string>()
  return {
    schema: 1,
    slots: index.slots.map((item: unknown) => {
      const entry = exact(item, ['id', 'phase'])
      const id = slotId(entry.id)
      if (ids.has(id)) fail('storage_failed')
      ids.add(id)
      return { id, phase: phase(entry.phase) }
    })
  }
}

function parseSecret(value: unknown, id: string): BindingSecret {
  if (typeof value !== 'string' || value.length > 2048) fail('storage_failed')
  const binding = exact(JSON.parse(value), ['schema', 'id', 'ownerId', 'tgBotId', 'target', 'token'])
  const owner = ownerId(binding.ownerId)
  const botId = ownerId(binding.tgBotId)
  const token = binding.token
  if (binding.schema !== 1 || binding.id !== id || !owner || !botId ||
      typeof token !== 'string' || tokenBotId(token) !== botId || botId === owner) fail('storage_failed')
  const target = exact(binding.target, ['bot', 'name', 'folder', 'folderKey', 'agent'])
  return {
    schema: 1, id, ownerId: owner, tgBotId: botId, token,
    target: { bot: parseBot(target.bot), name: parseBot(target.name), folder: parseFolder(target.folder),
      folderKey: parseFolderKey(target.folderKey), agent: parseAgent(target.agent) }
  }
}

export class BindingStore {
  private index: Index = { schema: 1, slots: [] }
  private indexExists = false
  private wanted: Index | null = null
  private writes: Promise<void> = Promise.resolve()
  private failed = false
  private checking: Promise<void> = Promise.resolve()
  private revision = 0

  constructor(
    private readonly storage: OrcaWorkerApi['storage'],
    private readonly secrets: OrcaWorkerApi['secrets'],
    private readonly invalidate: () => void
  ) {}

  get slots(): readonly Slot[] {
    return this.index.slots
  }

  get healthy(): boolean {
    return !this.failed
  }

  async init(): Promise<void> {
    try {
      const loaded = await this.storage.get(INDEX_KEY)
      this.index = parseIndex(loaded)
      this.indexExists = loaded !== null
    } catch {
      this.freeze()
    }
  }

  onChange(key: string): void {
    if (key !== INDEX_KEY || this.failed) return
    this.revision++
    const expected = this.wanted || (this.indexExists ? this.index : null)
    this.checking = this.checking.then(async () => {
      try {
        const current = await this.storage.get(INDEX_KEY)
        if ((current === null && expected === null) ||
            (current !== null && expected !== null && this.same(parseIndex(current), expected)) ||
            (current !== null && this.wanted !== null && this.same(parseIndex(current), this.wanted))) return
        this.freeze()
      } catch {
        this.freeze()
      }
    })
  }

  async ensure(): Promise<void> {
    await this.checking
    if (this.failed) fail('storage_failed')
  }

  async verifyIndex(): Promise<void> {
    await this.ensure()
    try {
      const current = await this.storage.get(INDEX_KEY)
      if (current === null) {
        if (!this.indexExists) return
      } else {
        const checked = parseIndex(current)
        if ((this.indexExists && this.same(checked, this.index)) ||
            (this.wanted && this.same(checked, this.wanted))) return
      }
    } catch {}
    this.freeze()
    fail('storage_failed')
  }

  async read(id: string, guard: Guard): Promise<BindingSecret> {
    await this.writes
    guard()
    const entries = await this.readReady(guard, id)
    guard()
    const binding = entries.find((entry) => entry.id === id)
    if (!binding) fail('storage_failed')
    if (entries.some((entry) => entry !== binding && conflicts(entry.target, binding.target))) fail('rebind_required')
    return binding
  }

  async checkOwner(owner: string, guard: Guard, botId?: string, target?: BotSelection): Promise<void> {
    await this.writes
    guard()
    if ((await this.readReady(guard)).some((binding) => binding.ownerId !== owner ||
      binding.tgBotId === botId || (target && conflicts(binding.target, target)))) fail('denied')
    guard()
  }

  lease(): Guard {
    const revision = this.revision
    return () => {
      if (this.failed || this.wanted || revision !== this.revision) fail('storage_failed')
    }
  }

  private async readReady(guard: Guard, last?: string): Promise<BindingSecret[]> {
    await this.verifyIndex()
    guard()
    const snapshot = this.index
    const revision = this.revision
    if (this.wanted || snapshot.slots.some((slot) => slot.phase !== 'ready')) fail('storage_failed')
    const entries: BindingSecret[] = []
    const readEntry = async (id: string) => {
      guard()
      try {
        const raw = await this.secrets.get(SECRET_PREFIX + id)
        guard()
        entries.push(parseSecret(raw, id))
      } catch {
        guard()
        this.invalidate()
        return fail('storage_failed')
      }
    }
    for (const slot of snapshot.slots) {
      if (slot.id !== last) await readEntry(slot.id)
    }
    await this.verifyIndex()
    if (last !== undefined && snapshot.slots.some((slot) => slot.id === last)) await readEntry(last)
    guard()
    if (this.wanted || snapshot !== this.index || revision !== this.revision) fail('storage_failed')
    const owners = new Set(entries.map((entry) => entry.ownerId))
    const telegramBots = new Set(entries.map((entry) => entry.tgBotId))
    const orcaBots = new Set(entries.map((entry) => entry.target.name))
    const folders = new Set(entries.map((entry) => entry.target.folderKey))
    if (owners.size > 1 || [telegramBots, orcaBots, folders].some((unique) => unique.size !== entries.length)) {
      guard()
      this.invalidate()
      return fail('storage_failed')
    }
    return entries
  }

  bind(target: BotSelection, owner: string, botId: string, token: string, guard: Guard,
    verifyTarget: () => Promise<void>): Promise<string> {
    return this.write(async () => {
      await this.ensure()
      guard()
      if (this.slots.length >= MAX_SLOTS) fail('busy')
      for (const entry of await this.readReady(guard)) {
        if (entry.ownerId !== owner || entry.tgBotId === botId || conflicts(entry.target, target)) fail('denied')
      }
      const id = randomUUID()
      const key = SECRET_PREFIX + id
      if (!canonicalBot(target) || target.name.length > 64 || ['folder:.', 'folder:..'].includes(target.folderKey)) fail('invalid_input')
      const data: BindingSecret = { schema: 1, id, ownerId: owner, tgBotId: botId, token,
        target: { bot: target.bot, name: target.name, folder: target.folder, folderKey: target.folderKey, agent: target.agent } }
      const raw = JSON.stringify(data)
      if (Buffer.byteLength(raw) > 2048) fail('invalid_input')
      parseSecret(raw, id)
      await verifyTarget()
      guard()
      try {
        await this.setSlot(id, 'preparing')
        guard()
        await verifyTarget()
        guard()
        await this.secrets.set(key, raw)
        guard()
        const reread = await this.secrets.get(key)
        guard()
        if (reread !== raw) fail('storage_failed')
        await verifyTarget()
        guard()
        await this.setSlot(id, 'ready')
        guard()
        await verifyTarget()
        guard()
        return id
      } catch (error) {
        try { await this.cleanup(id) } catch { this.freeze(); fail('storage_failed') }
        guard()
        if (error instanceof BridgeError && (isTargetCode(error.code) || error.code === 'expired' ||
          error.code === 'stopped' || error.code === 'busy' || error.code === 'review_required')) throw error
        return fail('storage_failed')
      }
    })
  }

  revoke(id: string): Promise<void> {
    return this.write(async () => {
      if (!this.slots.some((slot) => slot.id === id)) fail('invalid_input')
      await this.cleanup(id)
    })
  }

  private async cleanup(id: string): Promise<void> {
    let marked = false
    try {
      await this.setSlot(id, 'deleting')
      marked = true
    } catch {
      // The requested slot is still known even if the index write cannot be confirmed.
    }
    try {
      await this.secrets.delete(SECRET_PREFIX + id)
      if (await this.secrets.get(SECRET_PREFIX + id) !== null) fail('storage_failed')
      if (!marked) fail('storage_failed')
      await this.setSlot(id, null)
    } catch {
      fail('storage_failed')
    }
  }

  private write<T>(action: () => Promise<T>): Promise<T> {
    this.revision++
    const next = this.writes.then(action)
    this.writes = next.then(() => {}, () => {})
    return next
  }

  private async setSlot(id: string, phase: Phase | null): Promise<void> {
    if (this.failed) fail('storage_failed')
    const slots = this.index.slots.filter((slot) => slot.id !== id)
    if (phase) slots.push({ id, phase })
    const next: Index = { schema: 1, slots }
    this.wanted = next
    try {
      await this.storage.set(INDEX_KEY, next)
      const reread = await this.storage.get(INDEX_KEY)
      if (reread === null || !this.same(parseIndex(reread), next)) fail('storage_failed')
      this.index = next
      this.indexExists = true
    } finally {
      this.wanted = null
    }
  }

  private same(a: Index, b: Index): boolean {
    return JSON.stringify(a) === JSON.stringify(b)
  }

  private freeze(): void {
    if (this.failed) return
    this.failed = true
    this.invalidate()
  }
}
