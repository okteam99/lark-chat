# lark-chat

在 Lark / 飞书里，和你电脑上**正在运行的** Claude Code 或 Codex 会话聊天。
Chat from Lark / Feishu with the Claude Code or Codex session **already running** on your computer.

[中文](#中文) · [English](#english)

## 中文

### 安装

```bash
npx skills add okteam99/lark-chat -g -y -a claude-code codex
```

需要 Node.js 18 或更高版本。没有服务器，不需要公网地址，也不用 `npm install`。

### 使用

在 Claude Code 里输入 `/lark-chat`，在 Codex 里输入 `$lark-chat`，或直接说「连接 Lark」。

1. 第一次使用时，agent 会给你一个授权链接。打开并同意，会自动创建一个只属于你的机器人。
2. 机器人在 Lark 里给你发来「已连接」，直接私聊它即可。
3. 在 Lark 发 `/stop` 断开。下次再说「连接 Lark」，不用重新授权。

默认是 Lark 国际版；飞书用户说「绑定飞书」。

### 工作方式

```
Lark 私聊 ⇄ Lark 开放平台 ⇄（长连接）本机监听进程 ⇄ 当前 agent 会话
```

### 要知道的事

- **不支持群 webhook 机器人**：它只能发消息，收不到消息。所以这里用应用机器人。
- **会话要开着**：电脑休眠、终端关闭后不会回复。会话不在线时发的消息不会被补执行，机器人会提示你重发。
- **权限确认**：终端里弹出的权限确认在 Lark 里看不到，会一直等着。需要离开电脑时，请提前放行常用命令。
- **同一时间只有一个会话**：新会话连接后，旧会话自动断开。
- 目前只支持私聊文字；图片、文件、群聊暂不支持。
- ChatGPT 网页和 App 不能用，它们运行不了本机进程。

### 安全

能给机器人发消息，就等于能指挥你电脑上的 agent，所以：

- 只接受绑定者本人的私聊；其他人和群里的消息一律忽略。
- 凭据只存在本机 `~/.lark-chat/`，目录仅当前用户可读。消息内容会经过 Lark 服务器，和普通聊天一样。
- 你的 Lark 账号就是钥匙，请开启两步验证。
- 授权页会列出机器人获得的权限，默认模板的权限比本工具需要的多；想收窄可让 agent 用 `bind --minimal` 绑定（仅申请本工具需要的权限，尚未充分验证）。

### Codex 沙箱

脚本要联网并写 `~/.lark-chat`，Codex 会请求提权。想免去确认，在 `~/.codex/config.toml` 里加：

```toml
[sandbox_workspace_write]
network_access = true
writable_roots = ["/Users/你的用户名/.lark-chat"]
```

### 卸载

对 agent 说「解除 Lark 绑定」，然后 `npx skills remove lark-chat -g`。机器人应用本身可在 Lark 开发者后台删除。

## English

### Install

```bash
npx skills add okteam99/lark-chat -g -y -a claude-code codex
```

Requires Node.js 18+. No server, no public URL, no `npm install`.

### Use

Type `/lark-chat` in Claude Code, `$lark-chat` in Codex, or just say "connect to Lark".

1. The first time, the agent shows an authorization link. Approving it creates a bot that belongs to you.
2. The bot messages you "Connected" in Lark. Chat with it privately.
3. Send `/stop` in Lark to disconnect. Later connections need no new authorization.

Lark international is the default; say "bind Feishu" for feishu.cn.

### Good to know

- **Group webhook bots are not supported**: they can post but never receive. This uses an app bot instead.
- **Keep the session open.** Nothing is answered while the computer sleeps or the terminal is closed. Messages sent while no session is connected are not executed later; the bot asks you to resend.
- **Permission prompts** in the terminal are not visible in Lark and keep waiting. Allow common commands before you walk away.
- **One session at a time**: a new connection disconnects the previous one.
- Private text messages only, for now. No images, files or groups.
- ChatGPT web and apps cannot use it: they cannot run a local process.

### Security

Whoever can message the bot can direct the agent on your computer, so:

- Only private messages from the person who bound the bot are accepted. Everything else is ignored.
- Credentials stay in `~/.lark-chat/`, readable only by you. Message text passes through Lark's servers, like any chat.
- Your Lark account is the key. Turn on two-step verification.
- The authorization page lists the bot's permissions. The default template grants more than this tool needs; `bind --minimal` requests only what is needed (not fully verified yet).

### Codex sandbox

The script needs network access and writes to `~/.lark-chat`, so Codex asks to escalate. To avoid that, add to `~/.codex/config.toml`:

```toml
[sandbox_workspace_write]
network_access = true
writable_roots = ["/Users/you/.lark-chat"]
```

### Development

```bash
npm ci
npm test                          # protocol-level tests against a mock Lark server
npm run build                     # re-bundle the pinned official SDK
node test/e2e-agent.mjs claude    # or codex: drives the real CLI against the mock
```

## License

MIT. `scripts/vendor/` bundles the official [Lark Node SDK](https://github.com/larksuite/node-sdk) and its dependencies; see [THIRD_PARTY_LICENSES.txt](skills/lark-chat/scripts/vendor/THIRD_PARTY_LICENSES.txt). Not affiliated with Lark, Anthropic or OpenAI.
