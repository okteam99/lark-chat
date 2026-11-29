#!/usr/bin/env node
// lark-chat: connects a Lark/Feishu bot to the agent session that runs this script.
//
//   bind / bind-wait   create (or reuse) a bot app and remember its owner
//   start              open the long connection in a background process
//   wait               block until the owner sends something, print it as JSON
//   reply              answer a message
//   stop / status / unbind
//
// Only private messages from the bound owner ever reach the agent.
import { createRequire } from 'node:module'
import { spawn, execFileSync } from 'node:child_process'
import { randomBytes, randomInt, randomUUID } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const SELF = fileURLToPath(import.meta.url)
const HOME = process.env.LARK_CHAT_HOME || path.join(os.homedir(), '.lark-chat')
const FILE = {
  config: path.join(HOME, 'config.json'),
  bind: path.join(HOME, 'bind.json'),
  state: path.join(HOME, 'state.json'),
  seen: path.join(HOME, 'seen'),
  sessions: path.join(HOME, 'sessions'),
}
const BRANDS = {
  lark: { open: 'https://open.larksuite.com', accounts: 'accounts.larksuite.com' },
  feishu: { open: 'https://open.feishu.cn', accounts: 'accounts.feishu.cn' },
}
const IDLE_LIMIT_MS = 12 * 3600_000
const STALE_MS = 15_000
const CHUNK_BYTES = 12_000
const MAX_PAIR_ATTEMPTS = 5

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const log = (...args) => console.error(new Date().toISOString(), ...args)
const print = (value) => console.log(JSON.stringify(value, null, 2))

class UserError extends Error {}

// ---------- files ----------

function ensureHome() {
  for (const dir of [HOME, FILE.seen, FILE.sessions]) fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  fs.chmodSync(HOME, 0o700)
}
function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch (e) {
    if (e.code === 'ENOENT') return null
    throw e
  }
}
function writeJson(file, value) {
  const tmp = `${file}.${process.pid}.${randomBytes(3).toString('hex')}.tmp`
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2), { mode: 0o600 })
  fs.renameSync(tmp, file)
}
const remove = (file) => fs.rmSync(file, { recursive: true, force: true })
const sessionDir = (id) => path.join(FILE.sessions, id)
const inboxDir = (id) => path.join(sessionDir(id), 'inbox')

function loadSdk() {
  return createRequire(import.meta.url)('./vendor/lark-sdk.cjs')
}
function requireConfig() {
  const config = readJson(FILE.config)
  if (!config) throw new UserError('Not bound yet. Run: bind')
  return config
}
function apiBase(config) {
  // Test hook. Loopback only, so the app secret can never be redirected to another host.
  const override = process.env.LARK_CHAT_TEST_API
  if (override) {
    if (!/^http:\/\/127\.0\.0\.1:\d+$/.test(override)) throw new UserError('LARK_CHAT_TEST_API must be http://127.0.0.1:<port>')
    return override
  }
  return BRANDS[config.brand].open
}

// ---------- process helpers ----------

function isAlive(pid) {
  if (!pid) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (e) {
    return e.code === 'EPERM'
  }
}
// The agent process that (indirectly) launched us; the listener exits with it.
function findAgentPid() {
  let pid = process.ppid
  try {
    for (let i = 0; i < 20 && pid > 1; i++) {
      const line = execFileSync('ps', ['-o', 'ppid=,comm=', '-p', String(pid)], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim()
      const m = line.match(/^(\d+)\s+(.*)$/)
      if (!m) return null
      if (/^(claude|codex)/i.test(path.basename(m[2]))) return pid
      pid = Number(m[1])
    }
  } catch {
    // ps is unavailable in some sandboxes; the idle limit still applies.
  }
  return null
}
function spawnDetached(args, logFile) {
  const out = fs.openSync(logFile, 'a', 0o600)
  const child = spawn(process.execPath, [SELF, ...args], { detached: true, stdio: ['ignore', out, out] })
  child.unref()
  fs.closeSync(out)
  return child.pid
}

// ---------- Lark REST ----------

let cachedToken = null
async function request(config, method, url, body, headers = {}) {
  let lastError
  for (let attempt = 0; attempt < 4; attempt++) {
    if (attempt) await sleep(500 * 2 ** attempt)
    try {
      const res = await fetch(apiBase(config) + url, {
        method,
        headers: { 'Content-Type': 'application/json; charset=utf-8', ...headers },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(20_000),
      })
      const text = await res.text()
      let data
      try {
        data = JSON.parse(text)
      } catch {
        data = { code: -1, msg: `HTTP ${res.status}` }
      }
      if (res.status === 429 || res.status >= 500) {
        lastError = new Error(`${method} ${url}: HTTP ${res.status}`)
        continue
      }
      if (data.code !== 0) {
        const error = new Error(`${method} ${url}: code=${data.code} ${data.msg}`)
        error.code = data.code
        error.fatal = true
        throw error
      }
      return data
    } catch (e) {
      if (e.fatal) throw e
      lastError = e
    }
  }
  throw lastError
}
async function token(config) {
  if (cachedToken && cachedToken.expires > Date.now()) return cachedToken.value
  const data = await request(config, 'POST', '/open-apis/auth/v3/tenant_access_token/internal', {
    app_id: config.appId,
    app_secret: config.appSecret,
  })
  cachedToken = { value: data.tenant_access_token, expires: Date.now() + (data.expire - 300) * 1000 }
  return cachedToken.value
}
async function api(config, method, url, body) {
  return request(config, method, url, body, { Authorization: `Bearer ${await token(config)}` })
}

// Splits on line boundaries where possible, and never inside a UTF-8 character.
// A code fence cut in half is closed and reopened so every part renders.
export function splitText(text, limit = CHUNK_BYTES) {
  const size = (s) => Buffer.byteLength(s)
  const parts = []
  let current = ''
  let fence = null
  const flush = () => {
    if (!current.trim()) {
      current = ''
      return
    }
    parts.push(fence ? `${current.replace(/\n$/, '')}\n\`\`\`` : current.replace(/\n$/, ''))
    current = fence ? `${fence}\n` : ''
  }
  for (const line of text.split('\n')) {
    let rest = line
    if (size(current) + size(rest) + 8 > limit && current) flush()
    while (size(current) + size(rest) + 8 > limit) {
      let room = Math.max(limit - size(current) - 8, 4)
      let head = ''
      for (const ch of rest) {
        room -= size(ch)
        if (room < 0) break
        head += ch
      }
      current += head
      rest = rest.slice(head.length)
      flush()
    }
    current += `${rest}\n`
    const m = line.match(/^\s*(```\S*)/)
    if (m) fence = fence ? null : m[1]
  }
  fence = null
  flush()
  return parts
}
async function sendPart(config, target, text, uuid) {
  const post = { msg_type: 'post', content: JSON.stringify({ zh_cn: { content: [[{ tag: 'md', text }]] } }) }
  const plain = { msg_type: 'text', content: JSON.stringify({ text }) }
  const call = (message, id) =>
    target.messageId
      ? api(config, 'POST', `/open-apis/im/v1/messages/${encodeURIComponent(target.messageId)}/reply`, { ...message, uuid: id })
      : api(config, 'POST', '/open-apis/im/v1/messages?receive_id_type=open_id', { ...message, receive_id: target.openId, uuid: id })
  try {
    return await call(post, uuid)
  } catch (e) {
    // 23xxxx are content errors (e.g. markdown Lark refuses): the answer still has to arrive.
    if (!(e.code >= 230000 && e.code < 240000)) throw e
    return call(plain, `${uuid}-t`)
  }
}
async function send(config, target, text) {
  const parts = splitText(text)
  if (!parts.length) throw new UserError('Nothing to send: the message is empty')
  for (const part of parts) await sendPart(config, target, part, randomUUID())
  return parts.length
}

// ---------- bind ----------

async function cmdBind(opts) {
  ensureHome()
  const brand = opts.brand || 'lark'
  if (!BRANDS[brand]) throw new UserError('--brand must be lark or feishu')
  if (readJson(FILE.config) && !opts.force) throw new UserError('Already bound. Run unbind first, or pass --force to replace the binding.')
  if (opts['app-id']) return bindExisting(brand, opts['app-id'])

  const id = randomBytes(6).toString('hex')
  writeJson(FILE.bind, { id, status: 'starting' })
  spawnDetached(['__bind', '--id', id, '--brand', brand, ...(opts.minimal ? ['--minimal'] : [])], path.join(HOME, 'bind.log'))
  for (let i = 0; i < 150; i++) {
    const bind = readJson(FILE.bind)
    if (bind?.id === id && bind.status !== 'starting') return print(bind)
    await sleep(200)
  }
  throw new UserError(`Could not get an authorization link in 30s. See ${path.join(HOME, 'bind.log')}`)
}
async function runBind(opts) {
  const { registerApp } = loadSdk()
  const current = () => readJson(FILE.bind)?.id === opts.id
  const update = (value) => {
    if (current()) writeJson(FILE.bind, { id: opts.id, ...value })
  }
  const abort = new AbortController()
  setInterval(() => current() || abort.abort(), 1000).unref()
  let brand = opts.brand
  try {
    const result = await registerApp({
      domain: BRANDS[brand].accounts,
      larkDomain: BRANDS.lark.accounts,
      source: 'lark-chat-skill',
      createOnly: true,
      signal: abort.signal,
      appPreset: { name: 'Agent Chat ({user})', desc: 'Chat with a local Claude Code / Codex session' },
      addons: {
        ...(opts.minimal ? { preset: false } : {}),
        scopes: { tenant: ['im:message.p2p_msg:readonly', 'im:message:send_as_bot', 'im:message.reactions:write_only'] },
        events: { items: { tenant: ['im.message.receive_v1'] } },
      },
      onQRCodeReady: ({ url, expireIn }) => update({ status: 'pending', url, expiresInSeconds: expireIn }),
    })
    if (result.user_info?.tenant_brand) brand = result.user_info.tenant_brand
    if (!current()) return
    const owner = result.user_info?.open_id
    saveConfig({ brand, appId: result.client_id, appSecret: result.client_secret, ownerOpenId: owner || null })
    update({ status: 'bound', brand, appId: result.client_id, ...(owner ? {} : { needsPairing: true }) })
  } catch (e) {
    update({ status: 'failed', error: e.description || e.code || e.message })
  }
  process.exit(0)
}
function saveConfig(config) {
  if (!config.ownerOpenId) {
    config.pairCode = String(randomInt(10_000_000, 100_000_000))
    config.pairAttempts = 0
  }
  writeJson(FILE.config, config)
  return config
}
async function cmdBindWait(opts) {
  const deadline = Date.now() + seconds(opts.timeout, 60) * 1000
  for (;;) {
    const bind = readJson(FILE.bind)
    if (!bind) throw new UserError('No bind in progress. Run: bind')
    if (bind.status !== 'pending' && bind.status !== 'starting') return print(bind)
    if (Date.now() >= deadline) return print({ status: 'pending' })
    await sleep(500)
  }
}
async function bindExisting(brand, appId) {
  if (!/^cli_[0-9a-f]{16}$/i.test(appId)) throw new UserError('--app-id should be cli_ followed by 16 characters')
  // The secret is never accepted as an argument: it would end up in shell history and agent transcripts.
  const appSecret = await readSecret()
  if (!appSecret) throw new UserError('Empty app secret')
  const config = { brand, appId, appSecret, ownerOpenId: null }
  await token(config)
  const saved = saveConfig(config)
  print({ status: 'bound', brand, appId, needsPairing: true, pairCode: saved.pairCode })
}
function readSecret() {
  const { stdin, stderr } = process
  if (!stdin.isTTY) {
    throw new UserError('Run this command yourself in a terminal: it asks for the App Secret with hidden input.')
  }
  return new Promise((resolve, reject) => {
    stderr.write('App Secret (hidden): ')
    stdin.setRawMode(true)
    stdin.resume()
    let value = ''
    stdin.on('data', (buf) => {
      for (const ch of buf.toString()) {
        if (ch === '\u0003' || ch === '\r' || ch === '\n') {
          stdin.setRawMode(false)
          stdin.pause()
          stderr.write('\n')
          return ch === '\u0003' ? reject(new UserError('Cancelled')) : resolve(value.trim())
        }
        value = ch === '\u007f' ? value.slice(0, -1) : value + ch
      }
    })
  })
}

// ---------- start / daemon ----------

async function cmdStart(opts) {
  ensureHome()
  const config = requireConfig()
  const previous = readJson(FILE.state)
  const session = randomBytes(6).toString('hex')
  fs.mkdirSync(inboxDir(session), { recursive: true, mode: 0o700 })
  // Writing a new session id is what makes an older listener exit.
  writeJson(FILE.state, { session, status: 'starting', agentPid: findAgentPid(), label: opts.label || path.basename(process.cwd()) })
  for (let i = 0; i < 25 && previous?.pid && isAlive(previous.pid) && previous.status === 'connected'; i++) await sleep(200)
  spawnDetached(['__daemon', '--session', session], path.join(sessionDir(session), 'daemon.log'))

  for (let i = 0; i < 150; i++) {
    const state = readJson(FILE.state)
    if (state?.session !== session) throw new UserError('Another session took over while starting')
    if (state.status === 'failed') throw new UserError(`Could not connect: ${state.error}`)
    if (state.status === 'connected') {
      let greeting = 'skipped (not paired yet)'
      if (config.ownerOpenId) {
        try {
          await send(config, { openId: config.ownerOpenId }, `✅ 已连接到会话 / Connected: **${state.label}**\n发送 /stop 断开 · Send /stop to disconnect`)
          greeting = 'sent'
        } catch (e) {
          greeting = `failed: ${e.message}`
        }
      }
      return print({ status: 'connected', session, greeting, followsAgentProcess: Boolean(state.agentPid), ...(config.pairCode ? { pairCode: config.pairCode } : {}) })
    }
    await sleep(200)
  }
  endSession(session, 'failed', 'connection timed out')
  throw new UserError(`Not connected after 30s. See ${path.join(sessionDir(session), 'daemon.log')}`)
}
function endSession(session, status, error) {
  const state = readJson(FILE.state)
  if (state?.session === session) writeJson(FILE.state, { ...state, status, ...(error ? { error } : {}) })
}

async function runDaemon({ session }) {
  const { WSClient, EventDispatcher, LoggerLevel } = loadSdk()
  let config = requireConfig()
  const startedAt = Date.now()
  const state = () => readJson(FILE.state)
  const owns = () => {
    const s = state()
    return s?.session === session && !['stopped', 'failed'].includes(s.status)
  }
  const patch = (value) => {
    if (owns()) writeJson(FILE.state, { ...state(), ...value })
  }
  const tell = async (target, text) => {
    try {
      await send(config, target, text)
    } catch (e) {
      log('send failed:', e.message)
    }
  }
  const quit = (reason) => {
    log('exit:', reason)
    process.exit(0)
  }

  async function react(messageId) {
    try {
      await api(config, 'POST', `/open-apis/im/v1/messages/${messageId}/reactions`, { reaction_type: { emoji_type: 'OnIt' } })
    } catch (e) {
      log('reaction failed:', e.message) // the permission is optional
    }
  }
  function tryPair(sender, text) {
    if (!config.pairCode) return
    if (text === config.pairCode) {
      config = { ...config, ownerOpenId: sender }
      delete config.pairCode
      delete config.pairAttempts
      writeJson(FILE.config, config)
      return tell({ openId: sender }, '✅ 配对成功，现在可以直接发消息了 / Paired. You can chat now.')
    }
    config.pairAttempts++
    if (config.pairAttempts >= MAX_PAIR_ATTEMPTS) {
      delete config.pairCode
      log('pairing disabled after too many wrong codes')
    }
    writeJson(FILE.config, config)
  }
  async function onMessage(event) {
    const { message, sender } = event
    if (!owns() || !message || sender?.sender_type !== 'user' || message.chat_type !== 'p2p') return
    const from = sender.sender_id?.open_id
    const id = message.message_id
    if (!from || !/^[\w-]+$/.test(id)) return
    const text = extractText(message)
    if (!config.ownerOpenId) return tryPair(from, text?.trim())
    if (from !== config.ownerOpenId) return log('ignored a message from someone who is not the owner')

    // Lark redelivers events; each message is accepted once, across sessions.
    try {
      fs.writeFileSync(path.join(FILE.seen, id), '', { flag: 'wx', mode: 0o600 })
    } catch (e) {
      if (e.code === 'EEXIST') return
      throw e
    }
    if (Number(message.create_time) < startedAt - STALE_MS) {
      return tell({ messageId: id }, '⚠️ 这条消息发送时没有会话在线，未执行，需要的话请重发 / Sent while no session was connected; not executed. Please resend.')
    }
    if (text === null) return tell({ messageId: id }, '⚠️ 目前只支持文字消息 / Only text messages are supported for now.')
    if (text.trim() === '/stop') {
      endSession(session, 'stopped', 'stopped from Lark')
      await tell({ messageId: id }, '👋 已断开 / Disconnected. (正在执行的任务不会被中断 / A task already running is not interrupted.)')
      return quit('stopped from Lark')
    }
    const name = `${String(message.create_time).padStart(16, '0')}-${id}.json`
    writeJson(path.join(inboxDir(session), name), { id, text, sentAt: new Date(Number(message.create_time)).toISOString() })
    react(id)
  }

  const client = new WSClient({
    appId: config.appId,
    appSecret: config.appSecret,
    domain: apiBase(config),
    loggerLevel: LoggerLevel.warn,
    handshakeTimeoutMs: 15_000,
    wsConfig: { pingTimeout: 15 },
    onReady: () => patch({ status: 'connected', pid: process.pid }),
    onReconnecting: () => log('reconnecting'),
    onReconnected: () => log('reconnected'),
    onError: (e) => {
      endSession(session, 'failed', e.message)
      quit(e.message)
    },
  })
  const dispatcher = new EventDispatcher({ loggerLevel: LoggerLevel.warn }).register({
    // Not awaited: Lark expects an acknowledgement within 3 seconds.
    'im.message.receive_v1': (event) => {
      onMessage(event).catch((e) => log('message handling failed:', e.stack))
    },
  })
  patch({ pid: process.pid, waitedAt: Date.now() })
  pruneOld()

  let closing = false
  setInterval(async () => {
    if (closing) return
    if (!owns()) return quit('session ended or taken over')
    const { agentPid } = state()
    let reason = null
    if (agentPid && !isAlive(agentPid)) reason = 'agent process exited'
    else if (Date.now() - lastWait(session, startedAt) > IDLE_LIMIT_MS) reason = 'idle for too long'
    if (!reason) return
    closing = true
    endSession(session, 'stopped', reason)
    if (config.ownerOpenId) await tell({ openId: config.ownerOpenId }, `👋 会话已结束 / Session ended (${reason})`)
    quit(reason)
  }, 1000)

  await client.start({ eventDispatcher: dispatcher })
}
function lastWait(session, fallback) {
  try {
    return fs.statSync(path.join(sessionDir(session), 'heartbeat')).mtimeMs
  } catch {
    return fallback
  }
}
function pruneOld() {
  const limit = Date.now() - 7 * 24 * 3600_000
  const current = readJson(FILE.state)?.session
  for (const dir of [FILE.seen, FILE.sessions]) {
    for (const name of fs.readdirSync(dir)) {
      const file = path.join(dir, name)
      if (name !== current && fs.statSync(file).mtimeMs < limit) remove(file)
    }
  }
}
export function extractText(message) {
  let content
  try {
    content = JSON.parse(message.content)
  } catch {
    return null
  }
  if (message.message_type === 'text') return content.text ?? ''
  if (message.message_type === 'post') {
    const body = content.content ? content : Object.values(content)[0]
    const lines = (body?.content || []).map((line) => line.map((n) => (n.tag === 'a' ? `${n.text} (${n.href})` : n.text || (n.tag === 'img' || n.tag === 'media' ? '[attachment not supported]' : ''))).join(''))
    return [body?.title, ...lines].filter(Boolean).join('\n')
  }
  return null
}

// ---------- wait / reply / stop ----------

const seconds = (value, fallback) => {
  const n = value === undefined ? fallback : Number(value)
  if (!Number.isFinite(n) || n < 0) throw new UserError('--timeout must be a number of seconds')
  return n
}
function requireSession(opts) {
  if (!/^[0-9a-f]{12}$/.test(opts.session || '')) throw new UserError('--session is required (printed by start)')
  return opts.session
}
async function cmdWait(opts) {
  const session = requireSession(opts)
  const timeout = seconds(opts.timeout, 0)
  const deadline = timeout ? Date.now() + timeout * 1000 : Infinity
  const inbox = inboxDir(session)
  for (;;) {
    if (!fs.existsSync(inbox)) throw new UserError('Unknown session')
    fs.writeFileSync(path.join(sessionDir(session), 'heartbeat'), '', { mode: 0o600 })
    const state = readJson(FILE.state)
    const ended = state?.session !== session ? 'taken_over' : ['stopped', 'failed'].includes(state.status) ? state.status : state.pid && !isAlive(state.pid) ? 'listener_died' : null

    const messages = []
    for (const name of fs.readdirSync(inbox).filter((f) => f.endsWith('.json')).sort()) {
      const claimed = path.join(sessionDir(session), name)
      try {
        fs.renameSync(path.join(inbox, name), claimed)
      } catch (e) {
        if (e.code === 'ENOENT') continue // another wait got it
        throw e
      }
      messages.push(readJson(claimed))
      remove(claimed)
    }
    if (messages.length) return print({ event: 'message', messages })
    if (ended) return print({ event: ended, ...(state?.error ? { reason: state.error } : {}) })
    if (Date.now() >= deadline) return print({ event: 'timeout' })
    await sleep(300)
  }
}
async function cmdReply(opts) {
  const session = requireSession(opts)
  const config = requireConfig()
  if (!config.ownerOpenId) throw new UserError('Not paired yet')
  if (readJson(FILE.state)?.session !== session) throw new UserError('This session is no longer the connected one')
  const text = opts.file ? fs.readFileSync(opts.file, 'utf8') : fs.readFileSync(0, 'utf8')
  if (opts.to && !/^[\w-]+$/.test(opts.to)) throw new UserError('--to must be a message id')
  const parts = await send(config, opts.to ? { messageId: opts.to } : { openId: config.ownerOpenId }, text)
  print({ status: 'sent', parts })
}
async function cmdStop(opts) {
  const state = readJson(FILE.state)
  if (opts.session && state?.session !== opts.session) return print({ status: 'not_running', note: 'another session is connected; left untouched' })
  if (!state || ['stopped', 'failed'].includes(state.status)) return print({ status: 'not_running' })
  endSession(state.session, 'stopped', 'stopped locally')
  const config = readJson(FILE.config)
  if (config?.ownerOpenId && opts.notify !== false) {
    await send(config, { openId: config.ownerOpenId }, '👋 会话已断开 / Session disconnected').catch(() => {})
  }
  print({ status: 'stopped' })
}
function cmdStatus() {
  const config = readJson(FILE.config)
  const state = readJson(FILE.state)
  const running = Boolean(state && isAlive(state.pid) && !['stopped', 'failed'].includes(state.status))
  print({
    bound: Boolean(config),
    ...(config ? { brand: config.brand, appId: config.appId, paired: Boolean(config.ownerOpenId), ...(config.pairCode ? { pairCode: config.pairCode } : {}) } : {}),
    running,
    ...(running ? { session: state.session, label: state.label } : {}),
  })
}
async function cmdUnbind() {
  await cmdStop({})
  for (const file of Object.values(FILE)) remove(file)
  print({ status: 'unbound', note: 'Local credentials deleted. Delete the app itself in the Lark developer console if you no longer need it.' })
}

// ---------- main ----------

const COMMANDS = {
  bind: cmdBind,
  'bind-wait': cmdBindWait,
  start: cmdStart,
  wait: cmdWait,
  reply: cmdReply,
  stop: cmdStop,
  status: cmdStatus,
  unbind: cmdUnbind,
  __bind: runBind,
  __daemon: runDaemon,
}
const FLAGS = new Set(['force', 'minimal'])
function parseArgs(argv) {
  const opts = {}
  for (let i = 0; i < argv.length; i++) {
    if (!argv[i].startsWith('--')) throw new UserError(`Unexpected argument: ${argv[i]}`)
    const key = argv[i].slice(2)
    if (FLAGS.has(key)) opts[key] = true
    else if (argv[i + 1] === undefined) throw new UserError(`--${key} needs a value`)
    else opts[key] = argv[++i]
  }
  return opts
}
async function main() {
  process.umask(0o077)
  const [name, ...rest] = process.argv.slice(2)
  const command = COMMANDS[name]
  if (!command) {
    console.error(`Usage: lark-chat.mjs <${Object.keys(COMMANDS).filter((c) => !c.startsWith('__')).join('|')}> [options]`)
    process.exit(2)
  }
  try {
    await command(parseArgs(rest))
    if (!name.startsWith('__')) process.exitCode = 0
  } catch (e) {
    if (name.startsWith('__')) log(e.stack)
    else print({ error: e.message })
    process.exit(1)
  }
}
if (process.argv[1] && fs.realpathSync(process.argv[1]) === fs.realpathSync(SELF)) main()
