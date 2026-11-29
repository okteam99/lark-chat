// A local stand-in for the Lark open platform: REST endpoints plus the binary long-connection protocol.
import http from 'node:http'
import protobuf from 'protobufjs'
import { WebSocketServer } from 'ws'

const { root } = protobuf.parse(`
syntax = "proto2";
message Header { required string key = 1; required string value = 2; }
message Frame {
  required uint64 SeqID = 1; required uint64 LogID = 2; required int32 service = 3; required int32 method = 4;
  repeated Header headers = 5; optional string payload_encoding = 6; optional string payload_type = 7;
  optional bytes payload = 8; optional string LogIDNew = 9;
}`, { keepCase: true })
const Frame = root.lookupType('Frame')

export async function startMock() {
  const sent = []
  const reactions = []
  const acks = []
  const sockets = new Set()
  const control = { rejectMarkdown: false, failNext: 0 }
  let seq = 0

  const server = http.createServer((req, res) => {
    let raw = ''
    req.on('data', (c) => (raw += c))
    req.on('end', () => {
      const body = raw ? JSON.parse(raw) : {}
      const json = (v, status = 200) => res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(v))
      if (req.url === '/callback/ws/endpoint') {
        if (body.AppSecret !== 'secret') return json({ code: 1000040346, msg: 'bad credentials', data: { URL: '' } })
        return json({ code: 0, msg: 'ok', data: {
          URL: `ws://127.0.0.1:${server.address().port}/ws?device_id=d1&service_id=1`,
          ClientConfig: { PingInterval: 60, ReconnectCount: -1, ReconnectInterval: 1, ReconnectNonce: 0 },
        } })
      }
      if (req.url.includes('/tenant_access_token/')) {
        return body.app_secret === 'secret' ? json({ code: 0, tenant_access_token: 't', expire: 7200 }) : json({ code: 10014, msg: 'app secret invalid' })
      }
      if (req.headers.authorization !== 'Bearer t') return json({ code: 99991663, msg: 'no token' }, 400)
      if (req.url.endsWith('/reactions')) {
        reactions.push(req.url)
        return json({ code: 0 })
      }
      if (control.failNext > 0) {
        control.failNext--
        return json({ code: 1 }, 503)
      }
      if (control.rejectMarkdown && body.msg_type === 'post') return json({ code: 230001, msg: 'invalid content' }, 400)
      const content = JSON.parse(body.content)
      sent.push({ url: req.url, type: body.msg_type, to: body.receive_id, uuid: body.uuid, text: content.text ?? content.zh_cn.content[0][0].text })
      json({ code: 0, data: { message_id: `om_bot_${sent.length}` } })
    })
  })
  const wss = new WebSocketServer({ server, path: '/ws' })
  wss.on('connection', (ws) => {
    sockets.add(ws)
    ws.on('close', () => sockets.delete(ws))
    ws.on('message', (buf) => {
      const frame = Frame.decode(buf)
      if (frame.method === 1) acks.push(JSON.parse(Buffer.from(frame.payload).toString()))
    })
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))

  return {
    sent, reactions, acks, sockets, control,
    url: `http://127.0.0.1:${server.address().port}`,
    push({ text = 'hi', from = 'ou_owner', id = `om_${++seq}`, chat = 'p2p', time = Date.now(), type = 'text', content, parts = 1 } = {}) {
      const event = {
        schema: '2.0',
        header: { event_id: `e${id}`, event_type: 'im.message.receive_v1', create_time: String(time), token: '', app_id: 'cli_test', tenant_key: 'x' },
        event: {
          sender: { sender_id: { open_id: from }, sender_type: 'user' },
          message: { message_id: id, create_time: String(time), chat_id: 'oc_1', chat_type: chat, message_type: type, content: content ?? JSON.stringify({ text }) },
        },
      }
      const payload = Buffer.from(JSON.stringify(event))
      const size = Math.ceil(payload.length / parts)
      for (let i = 0; i < parts; i++) {
        const headers = { type: 'event', message_id: `m${id}`, sum: String(parts), seq: String(i), trace_id: 't' }
        const frame = Frame.encode({
          SeqID: 1, LogID: 1, service: 1, method: 1,
          headers: Object.entries(headers).map(([key, value]) => ({ key, value })),
          payload: payload.subarray(i * size, (i + 1) * size),
        }).finish()
        for (const ws of sockets) ws.send(frame)
      }
      return id
    },
    async close() {
      for (const ws of sockets) ws.terminate()
      wss.close()
      server.closeAllConnections?.()
      await new Promise((r) => server.close(r))
    },
  }
}
