import { assert, mockHost, mount, test } from 'orca/testing'
import * as panel from './panel'
import type { Code, Snapshot } from './types'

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
  await view.select({ label: 'Native chat provider' }, 'codex')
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
    await view.select({ label: 'Native chat provider' }, 'codex')
    await view.press({ text: 'Check the Bot and folder' })
    await view.type({ label: 'Your Telegram User ID' }, '12345')
    await view.type({ label: 'Telegram Bot token' }, specimen)
    await view.press({ text: 'Check compatibility again' })
    assert.equal(view.find({ label: 'Telegram Bot token' }), null)
    assert.equal(JSON.stringify(view.tree()).includes(specimen), false)

    failRecheck = false
    await view.press({ text: 'Check Orca compatibility' })
    await view.select({ label: 'Native chat provider' }, 'codex')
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

function runningPanelState(language: 'en' | 'zh'): Snapshot {
  const initial = active(language)
  return { ...initial, sequence: 1, bindings: initial.bindings.map((binding) => ({ ...binding, runStartedAt: 1 })) }
}

async function openResetPanel(initial: Snapshot, select: { label: string }, newChat: { text: string }, confirm: { text: string }) {
  // The testing runtime keeps one active panel bridge per JS realm.
  const module = 'node:worker_threads'
  const { Worker } = await import(module) as { Worker: new (source: string, options: { eval: true; workerData: object }) => {
    on(event: 'message', fn: (message: { error?: string; reset?: { id: string; revision: string } }) => void): void
    on(event: 'error', fn: (error: Error) => void): void
    postMessage(update: Snapshot | 'close'): void
    terminate(): Promise<number>
  } }
  const thread = new Worker(String.raw`
    const { parentPort, workerData } = require('node:worker_threads')
    const reply = (error) => parentPort.postMessage(error ? { error: error.message } : {})
    import(workerData.register).then(() => Promise.all([import(workerData.testing), import(workerData.panel)]))
      .then(async ([{ mount, mockHost }, panel]) => {
        const host = mockHost({ requests: {
          'private.state': { ok: true, value: workerData.initial },
          'private.resetChat': (body) => { parentPort.postMessage({ reset: body }); return { ok: true, value: null } }
        } })
        const view = await mount(panel, { host, panelId: 'telegram-private' })
        await view.select(workerData.select, workerData.initial.bindings[0].id)
        parentPort.on('message', async (update) => {
          try {
            if (update === 'close') await view.unmount()
            else {
              await view.post('private.changed', update)
              await view.press(workerData.newChat)
              await view.press(workerData.confirm)
            }
            reply()
          } catch (error) { reply(error) }
        })
        reply()
      }).catch(reply)
  `, { eval: true, workerData: { initial, select, newChat, confirm, testing: import.meta.resolve('orca/testing'),
    panel: new URL('./panel.tsx', import.meta.url).href,
    register: new URL('./orca-test-register.mjs', import.meta.resolve('orca/testing')).href } })
  const resets: Array<{ id: string; revision: string }> = []
  let resolve = () => {}
  let reject = (_error: Error) => {}
  const idle = () => new Promise<void>((done, fail) => { resolve = done; reject = fail })
  thread.on('message', (message) => {
    if (message.reset) resets.push(message.reset)
    else if (message.error) reject(Error(message.error))
    else resolve()
  })
  thread.on('error', (error) => reject(error))
  try { await idle() }
  catch (error) { await thread.terminate(); throw error }
  const perform = (update: Snapshot | 'close') => {
    const result = idle()
    thread.postMessage(update)
    return result
  }
  return { resets, reset: (update: Snapshot) => perform(update),
    async close() { try { await perform('close') } finally { await thread.terminate() } } }
}

for (const language of ['en', 'zh'] as const) {
  const en = language === 'en'
  const binding = { label: en ? 'Binding' : '绑定' }
  const manual = { label: en ? 'Private text' : '私聊文本' }
  const newChat = { text: en ? 'Start a new dedicated chat' : '新开专用会话' }
  const confirm = { text: en ? 'Confirm new chat' : '确认新开' }
  const warning = { text: en ? /A new chat skips pending updates/ : /新开会话会跳过积压更新/ }

  for (const delivery of ['same panel', 'ordered', 'coalesced'] as const) {
    test(`a new dedicated chat clears the rendered ${language} draft and confirmation with ${delivery} updates`, async () => {
      let current = runningPanelState(language)
      const resets: Array<{ id: string; revision: string }> = []
      const host = mockHost({ requests: {
        'private.state': { ok: true, value: current },
        'private.resetChat': (body) => { resets.push(body); return { ok: true, value: null } }
      } })
      const view = await mount(panel, { host, panelId: 'telegram-private' })
      let other: Awaited<ReturnType<typeof openResetPanel>> | undefined
      try {
        await view.select(binding, id)
        if (delivery !== 'same panel') other = await openResetPanel(current, binding, newChat, confirm)
        for (const draft of ['First fixture draft', 'Second fixture draft']) {
          await view.type(manual, draft, { replace: true })
          assert.equal(view.valueOf(manual), draft)
          await view.press(newChat)
          assert.ok(view.find(confirm))
          assert.ok(view.find(warning))
          const prior = current.bindings[0]
          const requests = other?.resets ?? resets
          const before = requests.length
          if (other) await other.reset(current)
          else await view.press(confirm)
          assert.deepEqual(requests.slice(before), [{ id, revision: prior.revision }])

          const sequence = current.sequence! + 1
          const stopped = { ...prior, revision: '', runStartedAt: 0, state: 'stopped' as const,
            verified: false, hasSession: false, upload: false }
          const retiring = { ...current, sequence, bindings: [stopped, current.bindings[1]] }
          const next = { ...stopped, revision: draft === 'First fixture draft' ? key : 'c'.repeat(32),
            runStartedAt: sequence + 1, state: 'verified' as const, verified: true }
          current = { ...current, sequence: sequence + 2, bindings: [next, current.bindings[1]] }
          if (delivery === 'ordered') {
            await view.post('private.changed', retiring)
            assert.equal(view.find(manual), null)
            assert.equal(view.find(confirm), null)
          }
          await view.post('private.changed', current)
          assert.deepEqual({
            emptyDraft: view.valueOf(manual) === '',
            closedConfirmation: view.find(confirm) === null,
            hiddenWarning: view.find(warning) === null
          }, { emptyDraft: true, closedConfirmation: true, hiddenWarning: true })

          const newDraft = 'Fixture for the new view'
          await view.type(manual, newDraft, { replace: true })
          await view.post('private.changed', retiring)
          await view.post('private.changed', current)
          assert.equal(view.valueOf(manual), newDraft)
          assert.equal(view.find(confirm), null)
        }
        assert.deepEqual(view.errors, [])
      } finally { await other?.close(); await view.unmount() }
    })
  }

  test(`another binding's updates preserve the ${language} draft and pending reset for the selected binding`, async () => {
    const initial = runningPanelState(language)
    const host = mockHost({ requests: { 'private.state': { ok: true, value: initial } } })
    const view = await mount(panel, { host, panelId: 'telegram-private' })
    try {
      await view.select(binding, id)
      await view.type(manual, 'Text for this fixture')
      await view.press(newChat)
      const prior = initial.bindings[1]
      const stopped = { ...prior, state: 'stopped' as const, verified: false, hasSession: false, runStartedAt: 0 }
      await view.post('private.changed', { ...initial, sequence: 2, bindings: [initial.bindings[0], stopped] })
      await view.post('private.changed', { ...initial, sequence: 4, bindings: [
        initial.bindings[0], { ...prior, revision: 'c'.repeat(32), runStartedAt: 3 }
      ] })
      assert.equal(view.valueOf(manual), 'Text for this fixture')
      assert.ok(view.find(confirm))
      await view.select(binding, otherId)
      assert.equal(view.valueOf(manual), '')
      assert.equal(view.find(confirm), null)
      await view.select(binding, id)
      assert.equal(view.valueOf(manual), '')
      assert.deepEqual(view.errors, [])
    } finally { await view.unmount() }
  })

  test(`ordinary ${language} updates and file switches preserve a draft, a new setup and its pending save`, async () => {
    const initial = runningPanelState(language)
    const owner = { label: en ? 'Your Telegram User ID' : '本人 Telegram User ID' }
    const token = { label: en ? 'Telegram Bot token' : 'Telegram Bot 令牌' }
    const check = { text: en ? 'Check the Bot and folder' : '核对 Bot 和目录' }
    const save = { text: en ? 'Verify and save binding' : '验证并保存绑定' }
    const kept = 'A fixture draft to keep'
    const pending: Promise<unknown>[] = []
    const discarded: Array<{ ownTicket: boolean; afterSave: boolean }> = []
    let saves = 0
    let saveReplied = false
    let issueStarted = () => {}
    let saveStarted = () => {}
    let finishIssue = () => {}
    let finishSave = () => {}
    const checking = new Promise<void>((resolve) => { issueStarted = resolve })
    const saving = new Promise<void>((resolve) => { saveStarted = resolve })
    const issueGate = new Promise<void>((resolve) => { finishIssue = resolve })
    const saveGate = new Promise<void>((resolve) => { finishSave = resolve })
    const host = mockHost({ requests: {
      'private.state': { ok: true, value: initial },
      'private.resolveBot': async () => {
        issueStarted()
        await issueGate
        return { ok: true, value: { selection: key, bot: 'Example bot', folder: 'sample', agent: 'codex' } }
      },
      'private.bind': async (body) => {
        saves++
        assert.equal(body.selection === key && body.ownerId === '12345' && body.token === specimen, true)
        saveStarted()
        await saveGate
        saveReplied = true
        return { ok: true, value: { id: otherId } }
      },
      'private.discardSetup': ({ ticket }) => {
        discarded.push({ ownTicket: ticket === key, afterSave: saveReplied })
        return { ok: true, value: null }
      }
    } })
    const view = await mount(panel, { host, panelId: 'telegram-private' })
    try {
      await view.select(binding, id)
      await view.select({ label: en ? 'Native chat provider' : '原生聊天提供方' }, 'codex')
      pending.push(view.press(check))
      await checking
      pending.push(view.post('private.changed', { ...initial, sequence: 2 }))
      finishIssue()
      await Promise.all(pending)
      await view.type(owner, '12345')
      await view.type(token, specimen)
      await view.type(manual, kept)
      await view.press(newChat)

      await view.post('private.changed', { ...initial, sequence: 3, bindings: [
        { ...initial.bindings[0], revision: 'c'.repeat(32), upload: false, filesRevokedAt: 3 },
        initial.bindings[1]
      ] })
      assert.equal(view.valueOf(manual), kept)
      assert.ok(view.find(confirm))
      assert.ok(view.find(token))
      pending.push(view.press(save))
      await saving
      pending.push(view.post('private.changed', { ...initial, sequence: 4, bindings: [
        { ...initial.bindings[0], revision: 'd'.repeat(32), filesRevokedAt: 4 },
        { ...initial.bindings[1], pendingCount: 1 }
      ] }))
      assert.equal(view.valueOf(manual), kept)
      finishSave()
      await Promise.all(pending)
      assert.equal(saves, 1)
      assert.deepEqual(discarded, [{ ownTicket: true, afterSave: true }])
      assert.deepEqual(view.errors, [])
    } finally { finishIssue(); finishSave(); await Promise.allSettled(pending); await view.unmount() }
  })
}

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

for (const language of ['en', 'zh'] as const) {
  for (const failure of ['denied', 'storage_failed', 'busy', 'stopped'] as const) {
    test('initial state ' + failure + ' permits an explicit recovery in ' + language, async () => {
      const zh = language === 'zh'
      let preflights = 0
      let replyCode: Code = failure
      let restored = false
      const ready: Snapshot = { ...fresh, language, compatibility: 'ready', sequence: 1 }
      const host = mockHost({ requests: {
        'private.state': () => restored ? { ok: true, value: ready } : { ok: false, code: replyCode },
        'private.preflight': () => { preflights++; return { ok: true, value: null } }
      } })
      const view = await mount(panel, { host, panelId: 'telegram-private', locale: zh ? 'zh-CN' : 'en-US' })
      const check = { text: zh ? '检查 Orca 兼容性' : 'Check Orca compatibility' }
      const provider = { label: zh ? '原生聊天提供方' : 'Native chat provider' }
      try {
        assert.ok(view.find(check), 'no-snapshot retry')
        assert.equal(view.find(provider), null)
        await view.post('private.changed', ready)
        assert.equal(view.find(provider), null, 'unsolicited ready')
        await view.press(check)
        assert.equal(view.find(provider), null, 'successful preflight alone')
        replyCode = 'review_required'
        restored = true
        await view.press(check)
        assert.ok(view.find(provider))
        assert.equal(preflights, 2)
        await view.post('private.changed', { ...ready, revision: 'c'.repeat(32), sequence: 2, compatibility: 'review_required' })
        await view.post('private.changed', ready)
        assert.ok(view.find(check))
        assert.equal(view.find(provider), null)
      } finally { await view.unmount() }
    })
  }
}

test('selection and review keep their original deadline after a fractional early timeout', async () => {
  const originalSet = globalThis.setTimeout
  const originalClear = globalThis.clearTimeout
  const originalClock = Object.getOwnPropertyDescriptor(performance, 'now')
  let clock = 1000
  let elapsed = 0
  const timers: Array<{ delay: number; fire: () => void; timer: ReturnType<typeof setTimeout> }> = []
  const discarded: string[] = []
  const keys = ['d', 'e', 'f', '1', '2', '3'].map((value) => value.repeat(32))
  let issued = 0
  const settings: Snapshot = { ...fresh, compatibility: 'ready',
    bindings: [{ ...active('en').bindings[0], state: 'stopped', verified: false, upload: false, hasSession: false }] }
  const host = mockHost({ requests: {
    'private.state': { ok: true, value: settings },
    'private.resolveBot': () => {
      clock += elapsed
      return { ok: true, value: { selection: keys[issued++], bot: 'Fixture', folder: 'fixture', agent: 'codex' } }
    },
    'private.review': () => {
      clock += elapsed
      return { ok: true, value: { id, ticket: keys[issued++], bot: 'Fixture', folder: 'fixture',
        agent: 'codex', ownerId: '921', tgBotId: '123' } }
    },
    'private.discardSetup': ({ ticket }) => { discarded.push(ticket); return { ok: true, value: null } }
  } })
  Object.defineProperty(performance, 'now', { value: () => clock, configurable: true })
  const view = await mount(panel, { host, panelId: 'telegram-private' })
  const override: typeof setTimeout = (action, duration) => {
    if (duration === 59875.75 || duration === 1 || duration === 60000) {
      const timer = originalSet(() => {}, 61000)
      timers.push({ delay: duration, fire: () => { originalClear(timer); if (typeof action === 'function') action() }, timer })
      return timer
    }
    return originalSet(action, duration)
  }
  globalThis.setTimeout = override
  try {
    await view.select({ label: 'Native chat provider' }, 'codex')
    const selectTarget = { text: 'Check the Bot and folder' }
    const tokenField = { label: 'Telegram Bot token' }
    await view.select({ label: 'Binding' }, id)
    for (const kind of ['selection', 'review'] as const) {
      const control = kind === 'selection' ? selectTarget : { text: 'Review binding' }
      const field = kind === 'selection' ? tokenField : { label: 'Retype your Telegram User ID' }
      elapsed = 124.25
      const started = clock
      await view.press(control)
      assert.ok(view.find(field))
      await view.type(field, kind === 'selection' ? specimen : '921')
      const timer = timers.at(-1)
      assert.equal(timer?.delay, 59875.75)
      clock = started + 59999.25
      timer?.fire()
      await view.settled()
      assert.ok(view.find(field))
      assert.equal(timers.at(-1)?.delay, 1, kind + ' must reschedule the early callback')
      clock = started + 60000
      timers.at(-1)?.fire()
      await view.settled()
      assert.equal(view.find(field), null)
      assert.equal(discarded.at(-1), keys[issued - 1])
    }

    elapsed = 0
    await view.press(selectTarget)
    const stale = timers.at(-1)
    const previous = keys[issued - 1]
    await view.press(selectTarget)
    stale?.fire()
    await view.settled()
    assert.ok(view.find(tokenField))
    assert.equal(discarded.at(-1), previous)

    await view.setVisible(false)
    clock += 60001
    await view.setVisible(true)
    await view.settled()
    assert.equal(view.find(tokenField), null)
    assert.equal(discarded.at(-1), keys[issued - 1])

    elapsed = 60001
    await view.press(selectTarget)
    assert.equal(view.find(tokenField), null)
    assert.equal(discarded.at(-1), keys[issued - 1])

    elapsed = 0
    await view.press({ text: 'Review binding' })
    assert.ok(view.find({ label: 'Retype your Telegram User ID' }))
  } finally {
    await view.unmount()
    await new Promise<void>((done) => originalSet(done, 0))
    globalThis.setTimeout = originalSet
    for (const timer of timers) originalClear(timer.timer)
    if (originalClock) Object.defineProperty(performance, 'now', originalClock)
    else Reflect.deleteProperty(performance, 'now')
  }
  assert.deepEqual(discarded, keys)
})
