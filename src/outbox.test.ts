import { assert, test } from 'orca/testing'
import { chmod, link, mkdir, mkdtemp, open, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Outbox } from './file-outbox'
import { execFile } from 'node:child_process'
import { fail } from './types'

async function fixture<T>(run: (outbox: Outbox, dir: string, clock: { now: number }) => Promise<T>,
  openFile = open): Promise<T> {
  const home = await realpath(await mkdtemp(join(tmpdir(), 'outbox-fixture-')))
  const dir = join(home, '.telegram-private-outbox')
  await mkdir(dir, { mode: 0o700 })
  const clock = { now: 0 }
  const outbox = new Outbox(home, process.getuid(), () => clock.now, openFile)
  try {
    return await run(outbox, dir, clock)
  } finally {
    outbox.close()
    await rm(home, { recursive: true, force: true })
  }
}

const signal = new AbortController().signal
const guard = () => {}
const permit = async () => guard
const immediately = (action: () => Promise<void>) => action()

test('outbox sends exact held bytes once after local preview and confirmation', async () => {
  await fixture(async (outbox, dir) => {
    const content = Buffer.from([0, 128, 255, 42])
    await writeFile(join(dir, 'sample.bin'), content, { mode: 0o600 })
    let uploads = 0
    const preview = await outbox.prepare('sample.bin', 'panel-a', guard, signal)
    assert.equal(uploads, 0)
    assert.equal(preview.name, 'sample.bin')
    assert.equal(preview.size, 4)
    const send = async (bytes: Buffer, checked: () => Promise<() => void>) => {
      const valid = await checked()
      valid()
      uploads++
      assert.deepEqual(bytes, content)
    }
    assert.throws(() => outbox.confirm(preview.ticket, 'panel-b', guard, signal, send, permit, immediately))
    const confirmed = outbox.confirm(preview.ticket, 'panel-a', guard, signal, send, permit, immediately)
    assert.throws(() => outbox.confirm(preview.ticket, 'panel-a', guard, signal, send, permit, immediately))
    await confirmed
    assert.equal(uploads, 1)
  })
})

test('outbox refuses traversal, links, writable or special types and invalid length', async () => {
  await fixture(async (outbox, dir) => {
    const first = join(dir, 'source.bin')
    await writeFile(first, 'fixture', { mode: 0o600 })
    await symlink(first, join(dir, 'symbolic.bin'))
    await link(first, join(dir, 'hard.bin'))
    await mkdir(join(dir, 'subdir'))
    await writeFile(join(dir, 'empty.bin'), '')
    await writeFile(join(dir, 'large.bin'), Buffer.alloc(8 * 1024 * 1024 + 1))
    await writeFile(join(dir, 'writable.bin'), 'fixture')
    await chmod(join(dir, 'writable.bin'), 0o666)
    await new Promise<void>((resolve, reject) => {
      execFile('/usr/bin/mkfifo', [join(dir, 'fixture-pipe')], {
        cwd: '/', env: { PATH: '/usr/bin:/bin' }, timeout: 2000, maxBuffer: 1024
      }, (error) => error ? reject(error) : resolve())
    })
    for (const name of ['../hidden', '/sample', 'subdir', 'a/b', 'a\\b', 'a%2fb', '.hidden',
      'a\u202eb', 'source.bin', 'symbolic.bin', 'hard.bin', 'empty.bin', 'large.bin', 'writable.bin', 'fixture-pipe']) {
      await assert.rejects(() => outbox.prepare(name, 'panel-a', guard, signal))
    }
    const alias = new Outbox(dir, process.getuid())
    await symlink(dir, join(dir, '.telegram-private-outbox'))
    await assert.rejects(() => alias.prepare('source.bin', 'panel-a', guard, signal))
    alias.close()
  })
})

test('replacement, same-size rewrite, expiry and cancellation make no upload', async () => {
  await fixture(async (outbox, dir, clock) => {
    const source = join(dir, 'example.bin')
    const send = async () => { assert.fail('forbidden upload') }
    await writeFile(source, 'old', { mode: 0o600 })
    const replaced = await outbox.prepare('example.bin', 'panel', guard, signal)
    await rename(source, join(dir, 'backup.bin'))
    await writeFile(source, 'new', { mode: 0o600 })
    await assert.rejects(() => outbox.confirm(replaced.ticket, 'panel', guard, signal, send, permit, immediately))
    const edited = await outbox.prepare('example.bin', 'panel', guard, signal)
    await writeFile(source, '123')
    await assert.rejects(() => outbox.confirm(edited.ticket, 'panel', guard, signal, send, permit, immediately))
    const expired = await outbox.prepare('example.bin', 'panel', guard, signal)
    clock.now = 60001
    await assert.rejects(() => outbox.confirm(expired.ticket, 'panel', guard, signal, send, permit, immediately), /expired/)
    const cancelled = await outbox.prepare('example.bin', 'panel', guard, signal)
    outbox.cancel(cancelled.ticket, 'panel')
    assert.throws(() => outbox.confirm(cancelled.ticket, 'panel', guard, signal, send, permit, immediately))
  })
})

test('a file replaced after reading or a confirmation cancelled in flight cannot be committed', async () => {
  await fixture(async (outbox, dir) => {
    const path = join(dir, 'sample.bin')
    await writeFile(path, 'old')
    const replacement = await outbox.prepare('sample.bin', 'panel', guard, signal)
    let submits = 0
    await assert.rejects(() => outbox.confirm(replacement.ticket, 'panel', guard, signal, async (_bytes, verify) => {
      await rename(path, join(dir, 'backup.bin'))
      await writeFile(path, 'new')
      await verify()
      submits++
    }, permit, immediately))
    const cancellation = await outbox.prepare('sample.bin', 'panel', guard, signal)
    await assert.rejects(() => outbox.confirm(cancellation.ticket, 'panel', guard, signal, async (_bytes, verify) => {
      outbox.cancel(cancellation.ticket, 'panel')
      await verify()
      submits++
    }, permit, immediately), /expired/)
    assert.equal(submits, 0)
  })
})

test('outbox checks the confirmation grant before reading file contents', async () => {
  let reads = 0
  let uploads = 0
  await fixture(async (outbox, dir) => {
    await writeFile(join(dir, 'example.bin'), 'fixture')
    const send = async () => { uploads++ }
    const first = await outbox.prepare('example.bin', 'panel', guard, signal)
    assert.equal(reads, 0)
    await assert.rejects(() => outbox.confirm(first.ticket, 'panel', guard, signal, send,
      async () => fail('stopped'), immediately), /stopped/)
    assert.equal(reads, 0)
    assert.equal(uploads, 0)
    const next = await outbox.prepare('example.bin', 'panel', guard, signal)
    await outbox.confirm(next.ticket, 'panel', guard, signal, send, permit, immediately)
    assert.ok(reads > 0)
    assert.equal(uploads, 1)
  }, async (path, flags) => {
    const handle = await open(path, flags)
    return {
      stat: (options) => handle.stat(options),
      close: () => handle.close(),
      read: (...args) => {
        reads++
        return handle.read(...args)
      }
    }
  })
})

test('the exact expiry boundary prevents queued or newly clicked confirmations', async () => {
  await fixture(async (outbox, dir, clock) => {
    await writeFile(join(dir, 'sample.bin'), 'fixture')
    let uploads = 0
    const send = async () => { uploads++ }
    const first = await outbox.prepare('sample.bin', 'panel', guard, signal)
    let next: (() => void) | undefined
    const queued = outbox.confirm(first.ticket, 'panel', guard, signal, send, permit, (action) =>
      new Promise<void>((resolve, reject) => { next = () => { void action().then(resolve, reject) } }))
    await Promise.resolve()
    assert.ok(next)
    clock.now = 60000
    next()
    await assert.rejects(() => queued, /expired/)
    assert.equal(uploads, 0)
    assert.throws(() => outbox.confirm(first.ticket, 'panel', guard, signal, send, permit, immediately), /expired/)

    const second = await outbox.prepare('sample.bin', 'panel', guard, signal)
    clock.now += 60000
    await assert.rejects(() => outbox.confirm(second.ticket, 'panel', guard, signal, send, permit, immediately), /expired/)
    const third = await outbox.prepare('sample.bin', 'panel', guard, signal)
    clock.now += 59999
    await outbox.confirm(third.ticket, 'panel', guard, signal, send, permit, immediately)
    assert.throws(() => outbox.confirm(third.ticket, 'panel', guard, signal, send, permit, immediately), /expired/)
    assert.equal(uploads, 1)
  })
})
