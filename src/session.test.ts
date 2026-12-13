import { assert, test } from 'orca/testing'
import { acceptedReceipt, checkWait, fingerprints, parsePage, proveReply, sessionId, wrapPrompt, type Page } from './private-session'
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { LocalOrca } from './orca-cli'
import type { CliDriver, DesktopAuthority } from './cli-transport'
import { fail } from './types'

const id = 'sample-session-1'
const requestId = 'sample-request-1'
const empty: Page = { entries: [], state: undefined }
const a = wrapPrompt('你好\n--sample :-) ', '1'.repeat(32))
const b = wrapPrompt('你好\n--sample :-) ', '2'.repeat(32))
const msg = (role: 'user' | 'assistant', text: string) => ({ kind: 'message' as const, role, text })
const before: Page = { entries: [msg('user', a), msg('assistant', '首轮')], state: 'done' }

test('reply proof verifies first and repeated turns with exact markers and prefix', () => {
  assert.equal(proveReply(fingerprints(empty), before, a), '首轮')
  const next: Page = { entries: [...before.entries, msg('user', b),
    { kind: 'tool', name: 'fake', state: 'completed' }, msg('assistant', 'Second 🙂')], state: 'done' }
  assert.equal(proveReply(fingerprints(before), next, b), 'Second 🙂')
  assert.equal(proveReply([], { ...before, entries: [msg('user', a), msg('assistant', ' no_reply ')] }, a), null)
  assert.ok(a !== b)
})

test('reply proof rejects missing user, concurrency, in-flight tools and multiple assistant messages', () => {
  const beforeHashes = fingerprints(before)
  for (const entries of [
    [msg('user', b), msg('assistant', 'changed history')],
    [...before.entries, msg('assistant', 'without a user')],
    [...before.entries, msg('user', a), msg('assistant', 'replay')],
    [...before.entries, msg('user', b), msg('user', 'concurrent'), msg('assistant', 'latest')],
    [...before.entries, msg('user', b), msg('assistant', 'process'), msg('assistant', 'final')],
    [...before.entries, msg('user', b), { kind: 'tool' as const, name: 'fake', state: 'running' }, msg('assistant', 'final')],
    [...before.entries, msg('user', b), { kind: 'unknown' as const }, msg('assistant', 'final')],
    []
  ]) assert.throws(() => proveReply(beforeHashes, { entries, state: 'done' }, b))
  assert.throws(() => proveReply([], { ...before, state: undefined }, a))
})

test('agent read accepts a successful empty page and rejects malformed or incomplete pages', () => {
  const wire = { orcaSessionId: id, kind: 'chat', source: 'chat', agent: 'codex', limited: false, entries: [] }
  assert.deepEqual(parsePage(wire, id, 'codex'), empty)
  assert.deepEqual(parsePage({ ...wire, truncated: false, hasMore: false }, id, 'codex'), empty)
  for (const value of [
    { ...wire, limited: true }, { ...wire, limited: undefined }, { ...wire, source: 'transcript' },
    { ...wire, orcaSessionId: 'other' }, { ...wire, agent: 'claude' }, { ...wire, entries: undefined },
    { ...wire, truncated: true }, { ...wire, hasMore: true, nextCursor: 'synthetic-cursor' },
    { ...wire, partial: true, missingPages: 1 }, { ...wire, error: { code: 'synthetic-fault' } },
    { ...wire, entries: [{ ...msg('assistant', 'shortened'), shortened: true }] },
    { ...wire, entries: [{ ...msg('assistant', 'with tools'), tools: [] }] },
    { ...wire, entries: [{ kind: 'approval', text: 'Pending', pending: true }] }
  ]) assert.throws(() => parsePage(value, id, 'codex'))
  assert.equal(sessionId('orca_session_id:' + id), id)
  assert.throws(() => sessionId('orca_session_id:orca_session_id:' + id))
  const group = 'bot-group-member-10000000-0000-4000-8000-000000000031'
  assert.throws(() => sessionId(group))
  assert.throws(() => sessionId('orca_session_id:' + group))
})

test('admission and wait prove the same submitted, successful, exclusive request', () => {
  const receipt = { v: 1, kind: 'chat', delivery: 'admitted_submitted', orcaSessionId: id, requestId,
    chat: { sessionId: id, epoch: 'fixture-epoch' } }
  assert.deepEqual(acceptedReceipt({ status: 'accepted', receipt }, id), { requestId, epoch: 'fixture-epoch' })
  for (const value of [
    { status: 'accepted', requestId }, { status: 'refused', receipt },
    { status: 'accepted', receipt: { ...receipt, delivery: 'admitted_queued' } },
    { status: 'accepted', receipt: { ...receipt, kind: 'terminal' } },
    { status: 'accepted', receipt: { ...receipt, chat: { ...receipt.chat, sessionId: 'elsewhere' } } }
  ]) assert.throws(() => acceptedReceipt(value, id))
  const wait = { requestId, orcaSessionId: id, status: 'done', turn: 'own', outcome: 'success' }
  assert.equal(checkWait(wait, id, requestId, 0), true)
  assert.equal(checkWait({ ...wait, status: 'timed_out' }, id, requestId, 2), false)
  for (const value of [
    { ...wait, turn: 'shared' }, { ...wait, status: 'unproven' }, { ...wait, status: 'fenced' },
    { ...wait, status: 'refused' }, { ...wait, outcome: 'failure' }, { ...wait, requestId: 'other' }
  ]) assert.throws(() => checkWait(value, id, requestId, 0))
  assert.throws(() => checkWait(wait, id, requestId, 1))
  assert.throws(() => checkWait(wait, id, requestId, 2))
})

test('dedicated CLI adapter creates, checks and reuses only its own fresh structured session', async () => {
  const home = await realpath(await mkdtemp(join(tmpdir(), 'session-fixture-')))
  const path = join(home, '.orca', 'bots', 'fixture')
  await mkdir(path, { recursive: true })
  const authority: DesktopAuthority = { home, uid: process.getuid(), ino: '1', dev: '1', desktopPid: 2,
    runtimeId: 'fixture-runtime', release: '1.4.308' }
  const target = { bot: 'fixture-id', name: 'Example', folder: 'fixture', folderKey: 'folder:fixture', agent: 'codex' as const }
  const signal = new AbortController().signal
  const guard = () => {}
  let mode = 'positive'
  let created = false
  let sends = 0
  let sequence: Page['entries'] = []
  const reply = (value: unknown, exit = 0) => ({ value, exit })
  const cli: CliDriver = {
    async preflight() { return authority }, async verify() {},
    async invokeLocal(_authority, method, values, _signal, _guard, authorizeInput) {
      switch (method) {
        case 'target': return reply(target)
        case 'worktree': return reply({ id: target.folderKey, path, environment: 'local', hostId: 'local',
          displayName: target.name, botOwned: true })
        case 'chats': return reply({ bot: target.name, chats: created || mode === 'old-id' ?
          [{ id, home: mode === 'home', closed: mode === 'closed' }] : [],
          ...(mode === 'truncated-members' ? { truncated: true } : {}) })
        case 'launch':
          assert.equal(values.folderKey, target.folderKey)
          assert.equal(Object.hasOwn(values, 'text'), false)
          assert.ok(authorizeInput)
          ;(await authorizeInput())()
          created = true
          return reply({ kind: mode === 'terminal' ? 'terminal' : 'structured', sessionId: id,
            worktreeId: mode === 'wrong-folder' ? 'folder:other' : target.folderKey })
        case 'show': return reply({ kind: 'chat', orcaSessionId: id, places: [{ kind: 'chat', agent: 'codex',
          hostId: mode === 'wrong-host' ? 'ssh:fixture' : 'local', worktreeId: target.folderKey, orcaSessionId: id }] })
        case 'read': return reply({ kind: 'chat', source: 'chat', agent: 'codex', orcaSessionId: id,
          limited: mode === 'limited' || (mode === 'tool-overflow' && sequence.length > 100),
          entries: sequence, state: sequence.length ? 'done' : undefined })
        case 'send': {
          assert.ok(authorizeInput)
          const authorized = await authorizeInput()
          authorized()
          sends++
          sequence = [...sequence, msg('user', values.text)]
          if (mode === 'tool-overflow') sequence.push({ kind: 'tool', name: 'sample', state: 'completed' })
          sequence.push(msg('assistant', 'Confirmed ' + sends))
          return reply({ status: 'accepted', receipt: { v: 1, kind: 'chat', orcaSessionId: id,
            requestId, delivery: 'admitted_submitted', chat: { sessionId: id, epoch: 'fixture-epoch' } } })
        }
        case 'wait': return reply({ requestId, orcaSessionId: id, status: 'done', outcome: 'success', turn: 'own' })
        default: return assert.fail('unexpected synthetic command')
      }
    }
  }
  const adapter = () => new LocalOrca(cli, new Set(), new Set())
  try {
    const proof = await adapter().resolve(target.name, target.folder, target.agent, authority, signal, guard)
    for (const refused of ['old-id', 'home', 'closed', 'terminal', 'wrong-folder', 'wrong-host', 'limited', 'truncated-members']) {
      mode = refused
      created = false
      await assert.rejects(() => adapter().createEmpty(proof, authority, signal, guard, async () => guard))
      assert.equal(sends, 0)
    }
    mode = 'positive'
    created = false
    const valid = adapter()
    const session = await valid.createEmpty(proof, authority, signal, guard, async () => guard)
    await assert.rejects(() => valid.send(proof, session, empty, 'Same question', authority, signal, guard,
      async () => fail('stopped')), /stopped/)
    assert.equal(sends, 0)
    const nonces = new Set<string>()
    for (const count of [1, 2]) {
      const before = await valid.page(proof, session, authority, signal, guard)
      const result = await valid.send(proof, session, before, 'Same question', authority, signal, guard,
        async (nonce) => () => { nonces.add(nonce) })
      assert.equal(result.reply, 'Confirmed ' + count)
      session.last = fingerprints(result.final)
    }
    assert.equal(sends, 2)
    assert.equal(nonces.size, 2)
    const authorize = async (nonce: string) => () => { nonces.add(nonce) }
    for (let count = 3; count <= 50; count++) {
      const previous = await valid.page(proof, session, authority, signal, guard)
      const result = await valid.send(proof, session, previous, 'Same question', authority, signal, guard, authorize)
      assert.equal(result.reply, 'Confirmed ' + count)
      session.last = fingerprints(result.final)
    }
    const full = await valid.page(proof, session, authority, signal, guard)
    assert.equal(full.entries.length, 100)
    assert.equal(nonces.size, 50)
    await assert.rejects(() => valid.send(proof, session, full, 'Blocked', authority, signal, guard, authorize), /new_chat_required/)
    assert.equal(sends, 50)
    sequence = [...full.entries, msg('assistant', 'Oversize page')]
    await assert.rejects(() => valid.page(proof, session, authority, signal, guard), /unproven/)
    for (const count of [99, 98]) {
      sequence = full.entries.slice(0, count)
      const shorter = await valid.page(proof, session, authority, signal, guard)
      // Model a newly verified history prefix at a different window occupancy.
      const holder = { ...session, last: fingerprints(shorter) }
      if (count === 98) mode = 'tool-overflow'
      await assert.rejects(() => valid.send(proof, holder, shorter, 'Window boundary', authority, signal, guard, authorize),
        count === 99 ? /new_chat_required/ : /unproven/)
      assert.equal(sends, count === 99 ? 50 : 51)
    }
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})
