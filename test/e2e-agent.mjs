// Manual check: node test/e2e-agent.mjs <claude|codex>. Drives a real agent CLI against the mock server.
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { startMock } from './mock-lark.mjs'

const agent = process.argv[2]
const mock = await startMock()
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lark-e2e-'))
const home = path.join(dir, 'state')
fs.mkdirSync(home)
fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify({ brand: 'lark', appId: 'cli_a1b2c3d4e5f60718', appSecret: 'secret', ownerOpenId: 'ou_owner' }))
for (const root of ['.claude', '.agents']) fs.cpSync('skills/lark-chat', path.join(dir, root, 'skills/lark-chat'), { recursive: true })
const prompt = 'Use the lark-chat skill to connect this session to Lark and chat with me there.'
const args = agent === 'codex'
  ? ['exec', '--skip-git-repo-check', '-s', 'workspace-write', '-c', 'sandbox_workspace_write.network_access=true', prompt]
  : ['-p', prompt, '--allowedTools', 'Skill', 'Read', 'Bash(node:*)', 'Bash(export:*)']
const child = spawn(agent, args, { cwd: dir, env: { ...process.env, LARK_CHAT_HOME: home, LARK_CHAT_TEST_API: mock.url }, stdio: ['ignore', 'pipe', 'pipe'] })
let out = ''
child.stdout.on('data', (d) => (out += d))
child.stderr.on('data', (d) => (out += d))
let exited = false
child.on('close', () => (exited = true))
const until = async (f, s) => {
  for (let i = 0; i < s * 5 && !f() && !exited; i++) await new Promise((r) => setTimeout(r, 200))
  return f()
}
const script = ['我最喜欢的动物是蓝鲸。只回复 OK', '我最喜欢的动物是什么？只回复名字']
let ok = await until(() => mock.sockets.size > 0 && mock.sent.length > 0, 120)
console.log('connected:', ok)
for (const text of script) {
  if (!ok) break
  const before = mock.sent.length
  await new Promise((r) => setTimeout(r, 3000))
  mock.push({ text })
  ok = await until(() => mock.sent.length > before, 120)
  console.log('>', text, '\n<', mock.sent.slice(before).map((m) => m.text))
}
if (ok) mock.push({ text: '/stop' })
console.log('agent ended after /stop:', await until(() => exited, 90))
if (!ok || process.env.VERBOSE) console.log(out.slice(-4000))
child.kill()
await mock.close()
fs.rmSync(dir, { recursive: true, force: true })
process.exit(ok ? 0 : 1)
