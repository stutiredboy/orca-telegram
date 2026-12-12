import { execFile } from 'node:child_process'
import { constants } from 'node:fs'
import { lstat, open, realpath, type BigStat, type FileHandle } from 'node:fs/promises'
import { join } from 'node:path'
import { randomTicket } from './private-state'
import { fail, type Guard } from './types'

const FOLLOW_NONE_DARWIN = 0x20000000
const MAX_SIZE = 8 * 1024 * 1024
const TTL = 60000
const fields = ['dev', 'ino', 'uid', 'mode', 'nlink', 'size', 'mtimeNs', 'ctimeNs'] as const

function fileName(value: unknown): string {
  if (typeof value !== 'string' || value.length < 1 || value.length > 120 ||
      value.startsWith('.') || value.trim() !== value ||
      /[\\/:%\p{C}]/u.test(value) || value.includes('[') || value.includes(']')) fail('invalid_input')
  return value
}

function same(a: BigStat, b: BigStat): boolean {
  return fields.every((field) => a[field] === b[field])
}

function checkAcl(path: string, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    execFile('/bin/ls', ['-lde', path], {
      cwd: '/', env: { PATH: '/usr/bin:/bin', LANG: 'C' },
      timeout: 2000, maxBuffer: 8192, signal
    }, (error, out) => {
      // Reject extended ACLs. Ordinary attributes alone can produce an '@' mode suffix.
      const lines = out.trimEnd().split('\n')
      if (error || lines.length !== 1 || !/^drwx------[@ ]/.test(lines[0])) {
        try { fail('invalid_input') } catch (refusal) { reject(refusal) }
      } else resolve()
    })
  })
}

type Ticket = {
  id: string; panel: string; name: string; root: BigStat; file: BigStat
  handle: FileHandle; expires: number; timer: ReturnType<typeof setTimeout>
  closing?: Promise<void>
}

export class Outbox {
  private ticket: Ticket | undefined
  private occupied = false
  private readonly confirmations = new Set<Ticket>()

  constructor(private readonly home: string, private readonly uid: number,
    private readonly clock = () => performance.now(), private readonly openFile: typeof open = open) {}

  async prepare(input: unknown, panel: string, guard: Guard, signal: AbortSignal): Promise<{ ticket: string; name: string; size: number; ttlMs: number }> {
    if (this.occupied || this.confirmations.size) fail('busy')
    this.occupied = true
    this.close()
    let handle: FileHandle | undefined
    try {
      const name = fileName(input)
      const dir = join(this.home, '.telegram-private-outbox')
      const path = join(dir, name)
      const root = await this.directory(dir, guard, signal)
      const before = await lstat(path, { bigint: true })
      this.checkFile(before)
      guard()
      if (process.platform !== 'darwin') fail('review_required')
      handle = await this.openFile(path, constants.O_RDONLY | constants.O_NONBLOCK | FOLLOW_NONE_DARWIN)
      const file = await handle.stat({ bigint: true })
      if (!same(file, before) || !same(root, await lstat(dir, { bigint: true }))) fail('invalid_input')
      guard()
      const id = randomTicket()
      const timer = setTimeout(() => {
        if (this.ticket === ticket) this.ticket = undefined
        this.retire(ticket)
      }, TTL)
      const ticket = { id, panel, name, root, file, handle, expires: this.clock() + TTL, timer }
      this.ticket = ticket
      handle = undefined
      return { ticket: id, name, size: Number(file.size), ttlMs: TTL }
    } catch {
      guard()
      return fail('invalid_input')
    } finally {
      this.occupied = false
      if (handle) await handle.close().catch(() => {})
    }
  }

  confirm(id: string, panel: string, guard: Guard, signal: AbortSignal,
    send: (bytes: Buffer, verify: () => Promise<Guard>) => Promise<void>,
    authorizeRead: () => Promise<Guard>, enqueue: (action: () => Promise<void>) => Promise<void>): Promise<void> {
    const ticket = this.ticket
    if (!ticket || ticket.id !== id || ticket.panel !== panel) fail('expired')
    this.ticket = undefined
    this.confirmations.add(ticket)
    return Promise.resolve().then(() => enqueue(() => this.readAndSend(ticket, guard, signal, send, authorizeRead)))
      .finally(() => this.retire(ticket))
  }

  cancel(id: string, panel: string): void {
    if (this.ticket?.id === id && this.ticket.panel === panel) this.close()
    for (const ticket of this.confirmations) {
      if (ticket.id === id && ticket.panel === panel) this.retire(ticket)
    }
  }

  close(): void {
    if (this.ticket) this.retire(this.ticket)
    this.ticket = undefined
    for (const ticket of this.confirmations) this.retire(ticket)
  }

  private async readAndSend(ticket: Ticket, guard: Guard, signal: AbortSignal,
    send: (bytes: Buffer, verify: () => Promise<Guard>) => Promise<void>, authorizeRead: () => Promise<Guard>): Promise<void> {
    this.ensure(ticket, guard)
    const size = Number(ticket.file.size)
    const buffer = Buffer.alloc(size + 1)
    const verify = async () => {
      this.ensure(ticket, guard)
      const dir = join(this.home, '.telegram-private-outbox')
      const path = join(dir, ticket.name)
      const root = await this.directory(dir, guard, signal)
      const file = await lstat(path, { bigint: true })
      const held = await ticket.handle.stat({ bigint: true })
      this.ensure(ticket, guard)
      if (!same(ticket.root, root) || !same(ticket.file, file) || !same(ticket.file, held)) fail('invalid_input')
      return () => this.ensure(ticket, guard)
    }
    try {
      await verify()
      const readGuard = await authorizeRead()
      let total = 0
      while (total < buffer.length) {
        this.ensure(ticket, guard)
        readGuard()
        const { bytesRead } = await ticket.handle.read(buffer, total, buffer.length - total, total)
        if (bytesRead === 0) break
        total += bytesRead
      }
      if (total !== size) fail('invalid_input')
      await verify()
      await send(buffer.subarray(0, size), verify)
    } finally {
      buffer.fill(0)
    }
  }

  private ensure(ticket: Ticket, guard: Guard): void {
    guard()
    if (!this.confirmations.has(ticket) || this.clock() >= ticket.expires) fail('expired')
  }

  private async directory(path: string, guard: Guard, signal: AbortSignal): Promise<BigStat> {
    guard()
    const base = await lstat(this.home, { bigint: true })
    const info = await lstat(path, { bigint: true })
    if (!base.isDirectory() || base.uid !== BigInt(this.uid) || (base.mode & 0o022n) ||
        !info.isDirectory() || info.uid !== BigInt(this.uid) || (info.mode & 0o7777n) !== 0o700n ||
        await realpath(path) !== path) fail('invalid_input')
    await checkAcl(path, signal)
    guard()
    if (!same(info, await lstat(path, { bigint: true }))) fail('invalid_input')
    guard()
    return info
  }

  private checkFile(file: BigStat): void {
    if (!file.isFile() || file.uid !== BigInt(this.uid) || (file.mode & 0o022n) ||
        file.nlink !== 1n || file.size < 1n || file.size > BigInt(MAX_SIZE)) fail('invalid_input')
  }

  private retire(ticket: Ticket): Promise<void> {
    clearTimeout(ticket.timer)
    this.confirmations.delete(ticket)
    ticket.closing ??= ticket.handle.close().catch(() => {})
    return ticket.closing
  }
}
