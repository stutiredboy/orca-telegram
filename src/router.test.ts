import { assert, test } from 'orca/testing'
import { acceptUpdate, outText, ownerId, parseWireJson, tokenBotId, updateId, wireOwnerId } from './telegram-input'
import { syncDiff } from './sync-watcher'
import type { Entry, Page } from './private-session'

const owner = '4503599627370495'
const page = (...entries: Entry[]): Page => ({ entries, state: 'done' })
const user = (text: string): Entry => ({ kind: 'message', role: 'user', text })
const reply = (text: string): Entry => ({ kind: 'message', role: 'assistant', text })

test('owner input preserves the full ID and refuses noncanonical values', () => {
  assert.equal(ownerId(owner), owner)
  assert.equal(ownerId('1'), '1')
  assert.equal(ownerId('4294967297'), '4294967297')
  for (const value of [null, 1, '', '01', '0', '-1', '1e2', '1.0', '1\n', ' 1', '1 ', '１', '4503599627370496']) assert.equal(ownerId(value), null)
  assert.equal(wireOwnerId(Number(owner)), owner)
  assert.equal(updateId(Number(owner)), null)
  assert.equal(tokenBotId('23:' + 'a'.repeat(24)), '23')
  for (const value of ['23:a/b', '23:a?b', '23:a%b', '23:a#b', '23:a.b', '23:a:b', '023:' + 'a'.repeat(24), '23:' + 'a'.repeat(24) + '\n']) assert.equal(tokenBotId(value), null)
})

test('lexical JSON rejects rounded, fractional and exponential identity numbers', () => {
  const value = parseWireJson('{"id":4503599627370495,"date":1.0000000000000001,"update_id":1e2,"message_id":1.0}')
  assert.deepEqual(value, { id: Number(owner), date: null, update_id: null, message_id: null })
  assert.deepEqual(parseWireJson('{"id":4503599627370496,"update_id":"10"}'), { id: null, update_id: null })
  assert.throws(() => parseWireJson('bad'))
})

test('only owner private plain text and exact safe commands are accepted', () => {
  const from = { id: Number(owner), is_bot: false, first_name: 'Fixture' }
  const chat = { id: Number(owner), type: 'private' }
  const message = { message_id: 7, date: 12, from, chat, text: '你好 🙂' }
  const update = { update_id: 3, message }
  assert.deepEqual(acceptUpdate(update, owner, 11, 12), { id: 3, messageId: 7, kind: 'text', text: message.text })
  assert.equal(acceptUpdate({ ...update, message: { ...message, text: '/start' } }, owner, 11, 12)?.kind, 'help')
  for (const invalid of [
    { ...update, message: { ...message, from: { ...from, id: 98 } } },
    { ...update, message: { ...message, from: { ...from, is_bot: true } } },
    { ...update, message: { ...message, from: null } },
    { ...update, message: { ...message, chat: { ...chat, id: 98 } } },
    { ...update, message: { ...message, chat: { ...chat, type: 'group', title: 'Fixture group' } } },
    { ...update, message: { ...message, chat: { ...chat, type: 'channel' } } },
    { ...update, message: { ...message, date: 11 } },
    { ...update, message: { ...message, date: 13 } },
    ...['message_thread_id', 'forward_origin', 'sender_chat', 'reply_to_message', 'document', 'new_chat_title', 'future'].map((key) =>
      ({ ...update, message: { ...message, [key]: {} } })),
    { ...update, message: { ...message, entities: [{ type: 'text_link', offset: 0, length: 1, url: 'https://example.invalid' }] } },
    { ...update, callback_query: {} },
    { update_id: 4, edited_message: message },
    { update_id: 4, business_message: message },
    { update_id: 4, callback_query: { message } },
    ...['/start@sample_bot', '/pair', '/menu', '/use', '/home', '/sync', ' /help', '/start extra'].map((text) =>
      ({ ...update, message: { ...message, text } }))
  ]) assert.equal(acceptUpdate(invalid, owner, 11, 12), null)
  assert.equal(acceptUpdate({ ...update, message: { ...message,
    entities: [{ type: 'bold', offset: 0, length: 2 }] } }, owner, 11, 12)?.text, message.text)
})

test('outbound text refuses file syntax and obvious credentials before splitting', () => {
  const token = '23:' + 'a'.repeat(24)
  for (const text of [
    '[telegram-file:sample.txt]', 'file:///sample/example.txt', 'Look at /sample/example.txt',
    'Look at ~/example.txt', 'C:\\sample\\file.txt', 'https://user:password@example.invalid',
    'https://example.invalid/?token=fixture', token, '[telegram-private:sample:begin]', '\uD800'
  ]) assert.throws(() => outText(text, token))
  assert.equal(outText('你好🙂 https://example.invalid/path', token), '你好🙂 https://example.invalid/path')
})

test('mirror establishes a baseline and only forwards a closed new local turn', () => {
  const old = [user('old'), reply('original')]
  const start = syncDiff(null, page(...old), true)
  assert.deepEqual(start.messages, [])
  const newPage = page(...old, user('same question'), reply('new final'))
  const next = syncDiff(start.next, newPage, false)
  assert.deepEqual(next.messages, ['new final'])
  assert.deepEqual(syncDiff(start.next, newPage, true).messages, ['same question', 'new final'])
  assert.deepEqual(syncDiff(next.next, newPage, true).messages, [])
  assert.deepEqual(syncDiff(start.next, page(user('new baseline'), reply('after gap')), true).messages, [])
  assert.deepEqual(syncDiff(null, page(), true).messages, [])
  assert.deepEqual(syncDiff([], page(user('first'), reply('first answer')), true).messages, ['first', 'first answer'])
  assert.deepEqual(syncDiff(next.next, page(...newPage.entries, user('after'), reply('NO_REPLY')), false).messages, [])
})

test('mirror rejects a mixed, working or tool-bearing increment', () => {
  const old = page(user('old'), reply('old answer'))
  const cursor = syncDiff(null, old, false).next
  for (const value of [
    page(...old.entries, reply('fragment')),
    page(...old.entries, user('q'), reply('answer'), user('q'), reply('answer')),
    page(...old.entries, user('[telegram-private:tag:begin]'), reply('direct')),
    page(...old.entries, user('q'), { kind: 'tool', name: 'sample', state: 'done' }, reply('answer')),
    { ...page(...old.entries, user('q'), reply('working')), state: 'working' as const }
  ]) assert.deepEqual(syncDiff(cursor, value, true).messages, [])
})
