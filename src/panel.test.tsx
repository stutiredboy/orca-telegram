import { assert, mockHost, mount, test } from 'orca/testing'
import * as panel from './panel'
import type { Snapshot } from './types'

const id = '00000000-0000-4000-8000-000000000001'
const revision = 'a'.repeat(32)
const key = 'b'.repeat(32)
const specimen = '123:' + 'A'.repeat(26)
const fresh: Snapshot = { bindings: [], language: 'en', compatibility: 'unchecked', lastCode: null, revision }

test('the English panel needs preflight and clears a failed token form', async () => {
  const bodies: unknown[] = []
  const host = mockHost({ requests: {
    'private.state': { ok: true, value: fresh },
    'private.preflight': { ok: true, value: null },
    'private.resolveBot': { ok: true, value: { selection: key, bot: 'Example bot', folder: 'sample', agent: 'codex' } },
    'private.bind': (body) => { bodies.push(body); return { ok: false, code: 'storage_failed' } },
    'private.stopAll': { ok: true, value: null }
  } })
  const view = await mount(panel, { host, panelId: 'telegram-private' })
  assert.ok(view.find({ text: 'Check Orca compatibility' }))
  assert.equal(view.find({ label: 'Telegram Bot token' }), null)
  await view.press({ text: 'Check Orca compatibility' })
  await view.post('private.changed', { ...fresh, compatibility: 'ready' })
  await view.type({ label: 'Orca Bot name or ID' }, 'Example bot')
  await view.type({ label: 'Bot folder name' }, 'sample')
  await view.press({ text: 'Check the Bot and folder' })
  const field = view.find({ label: 'Telegram Bot token' })
  assert.ok(field)
  assert.equal(field.props.type, 'password')
  await view.type({ label: 'Your Telegram User ID' }, '12345')
  await view.type({ label: 'Telegram Bot token' }, specimen)
  assert.equal(JSON.stringify(view.tree()).includes(specimen), false)
  await view.press({ text: 'Verify and save binding' })
  assert.equal(bodies.length, 1)
  assert.equal(view.find({ label: 'Telegram Bot token' }), null)
  assert.equal(JSON.stringify(view.tree()).includes(specimen), false)
  assert.deepEqual(view.persisted.storage, {})
  await view.press({ text: 'Check the Bot and folder' })
  assert.ok(view.find({ label: 'Telegram Bot token' }))
  assert.equal(JSON.stringify(view.tree()).includes(specimen), false)
  await view.press({ text: 'Stop all' })
  assert.equal(view.find({ label: 'Telegram Bot token' }), null)
  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.warnings, [])
  await view.unmount()
})

test('the Chinese panel displays verification, review and local file cancellation without legacy controls', async () => {
  const snapshot: Snapshot = {
    ...fresh, language: 'zh', compatibility: 'ready',
    bindings: [{ id, revision, state: 'verified', verified: true, sync: true, mirror: false, upload: true,
      hasSession: true, chatWindow: 'normal', pendingCount: 0, lastCode: null }]
  }
  const calls: string[] = []
  const host = mockHost({ requests: {
    'private.state': { ok: true, value: snapshot },
    'private.prepareFile': { ok: true, value: { ticket: key, name: 'sample.bin', size: 8, ttlMs: 60000,
      bot: 'Example bot', ownerId: '12345', tgBotId: '123' } },
    'private.cancelFile': ({ ticket }) => { calls.push(ticket); return { ok: true, value: null } },
    'private.revoke': () => { calls.push('removed'); return { ok: true, value: null } }
  } })
  const view = await mount(panel, { host, panelId: 'telegram-private' })
  await view.select({ label: '绑定' }, id)
  assert.ok(view.find({ label: '允许逐次确认的文件发送' }))
  assert.ok(view.find({ label: '同时镜像 Orca 提问' }))
  assert.equal(view.find({ label: '切换会话' }), null)
  await view.type({ label: '发件箱文件名' }, 'sample.bin')
  await view.press({ text: '核对文件' })
  assert.ok(view.find({ text: '发送此文件' }))
  await view.press({ text: '取消' })
  assert.deepEqual(calls, [key])
  assert.equal(view.find({ text: '发送此文件' }), null)
  await view.post('private.changed', { ...snapshot, compatibility: 'review_required',
    bindings: snapshot.bindings.map((binding) => ({ ...binding, state: 'blocked', verified: false })) })
  assert.ok(view.find({ text: 'Orca 兼容性需复核' }))
  await view.press({ text: '移除绑定和密钥' })
  await view.press({ text: '确认移除' })
  assert.deepEqual(calls, [key, 'removed'])
  assert.deepEqual(view.errors, [])
  await view.unmount()
})

test('a lost recheck clears drafts and requires fresh credentials after reconnect', async () => {
  const ready: Snapshot = { ...fresh, compatibility: 'ready' }
  let failRecheck = true
  let saves = 0
  const host = mockHost({ requests: {
    'private.state': { ok: true, value: ready },
    'private.preflight': () => {
      if (failRecheck) throw Error('synthetic disconnected panel')
      return { ok: true, value: null }
    },
    'private.resolveBot': { ok: true, value: { selection: key, bot: 'Example bot', folder: 'sample', agent: 'codex' } },
    'private.bind': () => { saves++; return { ok: true, value: { id } } }
  } })
  const view = await mount(panel, { host, panelId: 'telegram-private' })
  try {
    await view.press({ text: 'Check the Bot and folder' })
    await view.type({ label: 'Your Telegram User ID' }, '12345')
    await view.type({ label: 'Telegram Bot token' }, specimen)
    await view.press({ text: 'Check compatibility again' })
    assert.equal(view.find({ label: 'Telegram Bot token' }), null)
    assert.equal(JSON.stringify(view.tree()).includes(specimen), false)

    failRecheck = false
    await view.press({ text: 'Check Orca compatibility' })
    await view.press({ text: 'Check the Bot and folder' })
    await view.press({ text: 'Verify and save binding' })
    assert.equal(saves, 0)
    await view.press({ text: 'Check the Bot and folder' })
    await view.type({ label: 'Your Telegram User ID' }, '12345')
    await view.type({ label: 'Telegram Bot token' }, specimen)
    await view.press({ text: 'Verify and save binding' })
    assert.equal(saves, 1)
  } finally { await view.unmount() }
})

const otherId = '00000000-0000-4000-8000-000000000002'

function active(language: 'en' | 'zh', chatWindow: Snapshot['bindings'][number]['chatWindow'] = 'normal'): Snapshot {
  const binding = { id, revision, state: 'verified' as const, verified: true, sync: false, mirror: false,
    upload: true, hasSession: true, chatWindow, pendingCount: 0, lastCode: null }
  return { ...fresh, language, compatibility: 'ready', bindings: [binding, { ...binding, id: otherId, chatWindow: 'normal' }] }
}

test('each language warns only on the selected chat and offers the existing reset', async () => {
  for (const language of ['en', 'zh'] as const) {
    const english = language === 'en'
    const snapshot = active(language, 'near')
    const host = mockHost({ requests: { 'private.state': { ok: true, value: snapshot } } })
    const view = await mount(panel, { host, panelId: 'telegram-private' })
    const binding = { label: english ? 'Binding' : '绑定' }
    const near = { text: english ? /nearing the 100-entry history limit/ : /接近 100 项历史记录/ }
    const full = { text: english ? /no room for another complete turn/ : /已无法容纳一轮完整问答/ }
    try {
      await view.select(binding, id)
      assert.ok(view.find(near))
      assert.ok(view.find({ text: english ? 'Start a new dedicated chat' : '新开专用会话' }))
      await view.select(binding, otherId)
      assert.equal(view.find(near), null)
      await view.select(binding, id)
      await view.post('private.changed', { ...snapshot, bindings: [
        { ...snapshot.bindings[0], chatWindow: 'full' }, snapshot.bindings[1]
      ] })
      assert.equal(view.find(near), null)
      assert.ok(view.find(full))
      await view.press({ text: english ? 'Start a new dedicated chat' : '新开专用会话' })
      assert.ok(view.find({ text: english ? 'Confirm new chat' : '确认新开' }))
      await view.post('private.changed', { ...snapshot, bindings: [
        { ...snapshot.bindings[0], state: 'stopped', verified: false, hasSession: false, chatWindow: 'normal' }, snapshot.bindings[1]
      ] })
      assert.equal(view.find(full), null)
    } finally { await view.unmount() }
  }
})

test('the file countdown decreases in both languages and expires the correct ticket', async () => {
  for (const language of ['en', 'zh'] as const) {
    const english = language === 'en'
    const cancelled: string[] = []
    let confirmations = 0
    const host = mockHost({ requests: {
      'private.state': { ok: true, value: active(language) },
      'private.prepareFile': { ok: true, value: { ticket: key, name: 'sample.bin', size: 8, ttlMs: 1400,
        bot: 'Example bot', ownerId: '12345', tgBotId: '123' } },
      'private.cancelFile': ({ ticket }) => { cancelled.push(ticket); return { ok: true, value: null } },
      'private.confirmFile': () => { confirmations++; return { ok: true, value: null } }
    } })
    const view = await mount(panel, { host, panelId: 'telegram-private' })
    const confirm = { text: english ? 'Send this file' : '发送此文件' }
    try {
      await view.select({ label: english ? 'Binding' : '绑定' }, id)
      await view.type({ label: english ? 'Outbox filename' : '发件箱文件名' }, 'sample.bin')
      await view.press({ text: english ? 'Review file' : '核对文件' })
      assert.ok(view.find({ text: english ? '2 seconds remaining' : '剩余 2 秒' }))
      const one = { text: english ? '1 second remaining' : '剩余 1 秒' }
      for (let tries = 0; !view.find(one) && tries < 120; tries++) {
        await new Promise((resolve) => setTimeout(resolve, 10))
        await view.settled()
      }
      assert.ok(view.find(one))
      assert.ok(view.find(confirm))
      for (let tries = 0; view.find(confirm) && tries < 180; tries++) {
        await new Promise((resolve) => setTimeout(resolve, 10))
        await view.settled()
      }
      assert.equal(view.find(confirm), null)
      assert.equal(view.find(one), null)
      assert.deepEqual(cancelled, [key])
      assert.equal(confirmations, 0)
    } finally { await view.unmount() }
  }
})

test('file previews respect the exact deadline and clear on replacement, switch, revoke and unmount', async () => {
  const snapshot = active('en')
  const cancelled: string[] = []
  const confirmed: string[] = []
  const keys = ['a', 'b', 'c', 'd', 'e', 'f'].map((value) => value.repeat(32))
  const descriptor = Object.getOwnPropertyDescriptor(performance, 'now')
  let used = 0
  let clock = 0
  const host = mockHost({ requests: {
    'private.state': { ok: true, value: snapshot },
    'private.prepareFile': () => ({ ok: true, value: { ticket: keys[used++], name: 'sample.bin', size: 8, ttlMs: 60000,
      bot: 'Example bot', ownerId: '12345', tgBotId: '123' } }),
    'private.cancelFile': ({ ticket }) => { cancelled.push(ticket); return { ok: true, value: null } },
    'private.confirmFile': ({ ticket }) => { confirmed.push(ticket); return { ok: true, value: null } }
  } })
  Object.defineProperty(performance, 'now', { value: () => clock, configurable: true })
  const view = await mount(panel, { host, panelId: 'telegram-private' })
  const confirm = { text: 'Send this file' }
  const binding = { label: 'Binding' }
  const prepare = async () => {
    await view.type({ label: 'Outbox filename' }, 'sample.bin')
    await view.press({ text: 'Review file' })
    assert.ok(view.find(confirm))
  }
  try {
    await view.select(binding, id)
    await prepare()
    clock += 60000
    await view.press(confirm)
    assert.equal(view.find(confirm), null)
    assert.deepEqual(confirmed, [])
    assert.deepEqual(cancelled, [keys[0]])

    await prepare()
    await prepare()
    assert.deepEqual(cancelled, keys.slice(0, 2))
    await view.press(confirm)
    assert.deepEqual(confirmed, [keys[2]])
    assert.equal(view.find(confirm), null)

    await prepare()
    await view.select(binding, otherId)
    assert.equal(view.find(confirm), null)
    await prepare()
    await view.post('private.changed', { ...snapshot, bindings: [snapshot.bindings[0], { ...snapshot.bindings[1], upload: false }] })
    assert.equal(view.find(confirm), null)
    assert.deepEqual(cancelled, [keys[0], keys[1], keys[3], keys[4]])

    await view.select(binding, id)
    await prepare()
  } finally {
    await view.unmount()
    await new Promise((resolve) => setTimeout(resolve, 0))
    if (descriptor) Object.defineProperty(performance, 'now', descriptor)
    else Reflect.deleteProperty(performance, 'now')
  }
  assert.deepEqual(cancelled, [keys[0], keys[1], keys[3], keys[4], keys[5]])
  assert.deepEqual(confirmed, [keys[2]])
})
