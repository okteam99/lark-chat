import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, test } from 'node:test'
import { extractText, splitText } from '../skills/lark-chat/scripts/lark-chat.mjs'
import { startMock } from './mock-lark.mjs'

const SCRIPT = path.resolve('skills/lark-chat/scripts/lark-chat.mjs')
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
let mock, home

beforeEach(async () => {
  mock = await startMock()
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'lark-chat-'))
  configure({ ownerOpenId: 'ou_owner' })
})
afterEach(async () => {
  await run(['stop'])
  await sleep(1200)
  await mock.close()
  fs.rmSync(home, { recursive: true, force: true })
})
function configure(extra) {
  fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify({ brand: 'lark', appId: 'cli_a1b2c3d4e5f60718', appSecret: 'secret', ...extra }))
}
function run(args, input) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [SCRIPT, ...args], { env: { ...process.env, LARK_CHAT_HOME: home, LARK_CHAT_TEST_API: mock.url } })
    let out = ''
    child.stdout.on('data', (d) => (out += d))
    child.stderr.on('data', (d) => (out += d))
    child.stdin.end(input ?? '')
    child.on('close', (code) => {
      try {
        resolve({ code, ...JSON.parse(out) })
      } catch {
        resolve({ code, out })
      }
    })
  })
}
async function start() {
  const r = await run(['start', '--label', 'demo'])
  assert.equal(r.status, 'connected', JSON.stringify(r))
  return r.session
}
const wait = (session, timeout = '3') => run(['wait', '--session', session, '--timeout', timeout])

test('round trip: message in, reply out', async () => {
  const session = await start()
  assert.match(mock.sent[0].text, /demo/)
  const pending = wait(session, '10')
  await sleep(300)
  const id = mock.push({ text: '你好 "quoted" $(x)' })
  const got = await pending
  assert.equal(got.event, 'message')
  assert.equal(got.messages[0].text, '你好 "quoted" $(x)')
  const r = await run(['reply', '--session', session, '--to', id], '**done** `code`')
  assert.equal(r.status, 'sent')
  const last = mock.sent.at(-1)
  assert.match(last.url, new RegExp(`/messages/${id}/reply$`))
  assert.deepEqual([last.type, last.text], ['post', '**done** `code`'])
  assert.equal(mock.acks[0].code, 200)
  assert.equal(mock.reactions.length, 1)
})

test('messages that arrive while the agent is busy are kept, in order, once', async () => {
  const session = await start()
  mock.push({ text: 'one', time: Date.now() - 20 })
  mock.push({ text: 'two', id: 'om_dup', time: Date.now() - 10 })
  mock.push({ text: 'two', id: 'om_dup', time: Date.now() - 10 })
  mock.push({ text: 'three', parts: 3 })
  await sleep(800)
  assert.deepEqual((await wait(session)).messages.map((m) => m.text), ['one', 'two', 'three'])
  assert.equal((await wait(session, '1')).event, 'timeout')
})

test('only private messages from the owner reach the agent', async () => {
  const session = await start()
  mock.push({ text: 'stranger', from: 'ou_other' })
  mock.push({ text: 'group', chat: 'group' })
  mock.push({ text: '/stop', from: 'ou_other' })
  await sleep(500)
  assert.equal((await wait(session, '1')).event, 'timeout')
  assert.equal(mock.sent.length, 1) // only the greeting: strangers get no answer at all
})

test('a message sent before the session started is not executed', async () => {
  const session = await start()
  mock.push({ text: 'rm everything', time: Date.now() - 60_000 })
  await sleep(600)
  assert.equal((await wait(session, '1')).event, 'timeout')
  assert.match(mock.sent.at(-1).text, /not executed/)
})

test('unsupported message types are answered, not passed on', async () => {
  const session = await start()
  mock.push({ type: 'image', content: '{"image_key":"x"}' })
  await sleep(600)
  assert.equal((await wait(session, '1')).event, 'timeout')
  assert.match(mock.sent.at(-1).text, /Only text/)
})

test('a new session takes over; the old one is told and cannot reply', async () => {
  const first = await start()
  const pending = wait(first, '15')
  const second = await start()
  assert.equal((await pending).event, 'taken_over')
  assert.match((await run(['reply', '--session', first], 'late')).error, /no longer/)
  assert.equal((await run(['stop', '--session', first])).status, 'not_running')
  await sleep(1500)
  assert.equal(mock.sockets.size, 1)
  mock.push({ text: 'for second' })
  assert.equal((await wait(second)).messages[0].text, 'for second')
})

test('/stop from Lark ends the session', async () => {
  const session = await start()
  const pending = wait(session, '10')
  await sleep(300)
  mock.push({ text: '/stop' })
  assert.equal((await pending).event, 'stopped')
  await sleep(1500)
  assert.equal(mock.sockets.size, 0)
})

test('reconnects after the connection drops', async () => {
  const session = await start()
  for (const ws of mock.sockets) ws.terminate()
  mock.sockets.clear()
  for (let i = 0; i < 50 && mock.sockets.size === 0; i++) await sleep(200)
  mock.push({ text: 'after reconnect' })
  assert.equal((await wait(session)).messages?.[0].text, 'after reconnect')
})

test('a killed listener is reported', async () => {
  const session = await start()
  process.kill(JSON.parse(fs.readFileSync(path.join(home, 'state.json'))).pid, 'SIGKILL')
  assert.equal((await wait(session)).event, 'listener_died')
})

test('the listener exits when the agent process is gone', async () => {
  const session = await start()
  const file = path.join(home, 'state.json')
  const child = spawn('sleep', ['0'])
  await new Promise((r) => child.on('close', r))
  fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file)), agentPid: child.pid }))
  assert.equal((await wait(session, '5')).event, 'stopped')
  assert.match(mock.sent.at(-1).text, /agent process exited/)
})

test('pairing: only the right code binds an owner, attempts are limited', async () => {
  configure({ ownerOpenId: null, pairCode: '12345678', pairAttempts: 0 })
  const session = await start()
  mock.push({ text: 'hello', from: 'ou_other' })
  mock.push({ text: ' 12345678 ', from: 'ou_me' })
  await sleep(600)
  const config = JSON.parse(fs.readFileSync(path.join(home, 'config.json')))
  assert.equal(config.ownerOpenId, 'ou_me')
  assert.equal(config.pairCode, undefined)
  mock.push({ text: 'hi', from: 'ou_me' })
  assert.deepEqual((await wait(session)).messages.map((m) => m.text), ['hi'])
})
test('pairing is disabled after too many wrong codes', async () => {
  configure({ ownerOpenId: null, pairCode: '12345678', pairAttempts: 0 })
  await start()
  for (let i = 0; i < 5; i++) mock.push({ text: `0000000${i}`, from: 'ou_x' })
  mock.push({ text: '12345678', from: 'ou_x' })
  await sleep(600)
  assert.equal(JSON.parse(fs.readFileSync(path.join(home, 'config.json'))).ownerOpenId, null)
})

test('bad credentials fail with a reason', async () => {
  configure({ appSecret: 'wrong', ownerOpenId: 'ou_owner' })
  const r = await run(['start'])
  assert.equal(r.code, 1)
  assert.match(r.error, /Could not connect/)
})

test('reply: markdown falls back to text, 5xx is retried with the same uuid', async () => {
  const session = await start()
  mock.control.rejectMarkdown = true
  await run(['reply', '--session', session], '| a |')
  assert.equal(mock.sent.at(-1).type, 'text')
  mock.control.rejectMarkdown = false
  mock.control.failNext = 1
  assert.equal((await run(['reply', '--session', session], 'again')).status, 'sent')
  assert.equal(mock.sent.filter((m) => m.text === 'again').length, 1)
  assert.match((await run(['reply', '--session', session], '  \n')).error, /empty/)
})

test('files are private to the user', async () => {
  await start()
  assert.equal(fs.statSync(home).mode & 0o777, 0o700)
  assert.equal(fs.statSync(path.join(home, 'state.json')).mode & 0o777, 0o600)
})

test('the app secret is never accepted as an argument or from a pipe', async () => {
  assert.match((await run(['bind', '--force', '--app-id', 'cli_a1b2c3d4e5f60718'], 'secret')).error, /in a terminal/)
})

test('splitText keeps every character and every part within the limit', () => {
  const text = `${'中文😀 line\n'.repeat(400)}${'x'.repeat(5000)}😀${'长'.repeat(3000)}`
  const parts = splitText(text, 1000)
  assert.ok(parts.every((p) => Buffer.byteLength(p) <= 1000))
  assert.equal(parts.join('').replaceAll('\n', ''), text.replaceAll('\n', ''))
  const code = splitText('```js\n' + 'a = 1\n'.repeat(300) + '```\nend', 500)
  assert.ok(code.length > 2)
  for (const p of code) assert.equal((p.match(/```/g) || []).length % 2, 0)
  assert.deepEqual(splitText('short'), ['short'])
})

test('extractText reads rich text', () => {
  const content = JSON.stringify({ title: 'T', content: [[{ tag: 'text', text: 'a ' }, { tag: 'a', text: 'b', href: 'http://x' }], [{ tag: 'img', image_key: 'k' }]] })
  assert.equal(extractText({ message_type: 'post', content }), 'T\na b (http://x)\n[attachment not supported]')
  assert.equal(extractText({ message_type: 'image', content: '{}' }), null)
})
