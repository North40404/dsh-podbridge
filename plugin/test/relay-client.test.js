// relay-client 单测：SSE 解析、重连、401 不重试、入站游标。
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { createRelayClient } from '../src/relay-client.js'

function tmpDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-client-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  return dir
}

function withTimeout(promise, ms = 3000, label = '超时') {
  let timer
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(label)), ms)
  })
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer))
}

async function fakeRelay(handler) {
  const server = http.createServer(handler)
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  return { server, port: server.address().port }
}

function closeRelay(server) {
  server.closeAllConnections?.()
  return new Promise((resolve) => server.close(() => resolve()))
}

function writeFrame(res, frame) {
  res.write(`data: ${JSON.stringify(frame)}\n\n`)
}

function msgFrame(chatId, seq, text) {
  return { kind: 'msg', message: { chatId, seq, role: 'user', text, at: 1 } }
}

test('首次连接不带 since，收到消息后推进游标', async (t) => {
  let seenSince = 'unset'
  const { server, port } = await fakeRelay((req, res) => {
    seenSince = new URL(req.url, 'http://x').searchParams.get('since')
    res.writeHead(200, { 'Content-Type': 'text/event-stream' })
    writeFrame(res, { kind: 'welcome', v: 2, role: 'bridge', accountId: 'u1', rev: 1 })
    writeFrame(res, msgFrame('10000001', 1, 'hi'))
  })
  t.after(() => closeRelay(server))

  const received = []
  let resolveMsg
  const gotMsg = new Promise((resolve) => { resolveMsg = resolve })

  const client = createRelayClient({
    baseUrl: `http://127.0.0.1:${port}`,
    token: 't',
    onFrame: (frame) => {
      received.push(frame)
      if (frame.kind === 'msg') resolveMsg(frame)
    },
    log: () => {},
  })
  client.start()

  await withTimeout(gotMsg)
  assert.equal(seenSince, null)
  assert.equal(received[0].kind, 'welcome')
  assert.equal(client.cursors['10000001'], 1)

  await client.stop()
})

test('有游标时重连带 since=chatId:seq', async (t) => {
  const dir = tmpDir(t)
  const cursorFile = path.join(dir, 'cursors.json')
  fs.writeFileSync(cursorFile, JSON.stringify({ '10000001': 5, '10000002': 2 }))

  let seenSince = ''
  const { server, port } = await fakeRelay((req, res) => {
    seenSince = new URL(req.url, 'http://x').searchParams.get('since')
    res.writeHead(200, { 'Content-Type': 'text/event-stream' })
    writeFrame(res, { kind: 'welcome', v: 2, role: 'bridge', accountId: 'u1', rev: 1 })
  })
  t.after(() => closeRelay(server))

  let resolveWelcome
  const gotWelcome = new Promise((resolve) => { resolveWelcome = resolve })
  const client = createRelayClient({
    baseUrl: `http://127.0.0.1:${port}`,
    token: 't',
    cursorFile,
    onFrame: (frame) => { if (frame.kind === 'welcome') resolveWelcome() },
    log: () => {},
  })
  client.start()
  await withTimeout(gotWelcome)

  const parsed = Object.fromEntries(
    String(seenSince).split(',').map((part) => part.split(':')).filter(([id]) => id),
  )
  assert.deepEqual(parsed, { '10000001': '5', '10000002': '2' })
  await client.stop()
})

test('流被切断后自动重连，并带上已推进的游标', async (t) => {
  let calls = 0
  const sinceList = []
  const { server, port } = await fakeRelay((req, res) => {
    calls += 1
    sinceList.push(new URL(req.url, 'http://x').searchParams.get('since'))
    res.writeHead(200, { 'Content-Type': 'text/event-stream' })
    if (calls === 1) {
      writeFrame(res, msgFrame('10000001', 1, 'first'))
      res.end() // 断开，触发重连
    } else {
      writeFrame(res, msgFrame('10000001', 2, 'second'))
    }
  })
  t.after(() => closeRelay(server))

  const texts = []
  let resolveSecond
  const gotSecond = new Promise((resolve) => { resolveSecond = resolve })
  const client = createRelayClient({
    baseUrl: `http://127.0.0.1:${port}`,
    token: 't',
    retry: { baseMs: 10, maxMs: 50 },
    onFrame: (frame) => {
      if (frame.kind !== 'msg') return
      texts.push(frame.message.text)
      if (frame.message.text === 'second') resolveSecond()
    },
    log: () => {},
  })
  client.start()
  await withTimeout(gotSecond, 4000, '等重连超时')

  assert.deepEqual(texts, ['first', 'second'])
  assert.equal(calls, 2)
  assert.equal(sinceList[1], '10000001:1', '重连应带上第一条消息的 seq')
  await client.stop()
})

test('401 不重试，状态进入 auth-failed', async (t) => {
  let calls = 0
  const { server, port } = await fakeRelay((req, res) => {
    calls += 1
    res.writeHead(401, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ ok: false, code: 'invalid_token' }))
  })
  t.after(() => closeRelay(server))

  const states = []
  let resolveAuthFailed
  const authFailed = new Promise((resolve) => { resolveAuthFailed = resolve })
  const client = createRelayClient({
    baseUrl: `http://127.0.0.1:${port}`,
    token: 'bad',
    retry: { baseMs: 10, maxMs: 50 },
    onFrame: () => {},
    onState: (s) => {
      states.push(s.state)
      if (s.state === 'auth-failed') resolveAuthFailed()
    },
    log: () => {},
  })
  client.start()
  await withTimeout(authFailed)

  // 给重连留出机会；如果它重试，calls 会 > 1
  await new Promise((resolve) => setTimeout(resolve, 120))
  assert.equal(calls, 1, '401 之后不应再次请求')
  assert.equal(client.connected, false)
  await client.stop()
})

test('半包也能正确解析（帧被切在 JSON 中间）', async (t) => {
  const { server, port } = await fakeRelay((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream' })
    const full = `data: ${JSON.stringify(msgFrame('10000001', 7, 'split'))}\n\n`
    const cut = Math.floor(full.length / 2)
    res.write(full.slice(0, cut))
    setTimeout(() => res.write(full.slice(cut)), 30)
  })
  t.after(() => closeRelay(server))

  let resolveMsg
  const gotMsg = new Promise((resolve) => { resolveMsg = resolve })
  const client = createRelayClient({
    baseUrl: `http://127.0.0.1:${port}`,
    token: 't',
    onFrame: (frame) => { if (frame.kind === 'msg') resolveMsg(frame) },
    log: () => {},
  })
  client.start()

  const frame = await withTimeout(gotMsg)
  assert.equal(frame.message.text, 'split')
  assert.equal(frame.message.seq, 7)
  await client.stop()
})

test('keep-alive 注释不产生帧', async (t) => {
  const { server, port } = await fakeRelay((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream' })
    res.write(': connected\n\n')
    res.write(': keep-alive\n\n')
    writeFrame(res, msgFrame('10000001', 1, 'after-heartbeat'))
  })
  t.after(() => closeRelay(server))

  const frames = []
  let resolveMsg
  const gotMsg = new Promise((resolve) => { resolveMsg = resolve })
  const client = createRelayClient({
    baseUrl: `http://127.0.0.1:${port}`,
    token: 't',
    onFrame: (frame) => { frames.push(frame.kind); if (frame.kind === 'msg') resolveMsg() },
    log: () => {},
  })
  client.start()
  await withTimeout(gotMsg)

  assert.deepEqual(frames, ['msg'])
  await client.stop()
})

test('send 走 POST /send，失败时抛出 code', async (t) => {
  let received = null
  const { server, port } = await fakeRelay((req, res) => {
    if (req.method === 'POST' && req.url === '/send') {
      let body = ''
      req.on('data', (chunk) => { body += chunk })
      req.on('end', () => {
        received = JSON.parse(body)
        if (received.text === 'bad') {
          res.writeHead(403, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ ok: false, code: 'forbidden_owner', message: '不属于你' }))
          return
        }
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ ok: true, seq: 9 }))
      })
      return
    }
    res.writeHead(404)
    res.end()
  })
  t.after(() => closeRelay(server))

  const client = createRelayClient({
    baseUrl: `http://127.0.0.1:${port}`,
    token: 't',
    onFrame: () => {},
    log: () => {},
  })

  const ok = await client.send({ chatId: '10000001', text: 'hi' })
  assert.equal(ok.seq, 9)
  assert.equal(received.kind, 'msg')
  assert.equal(received.chatId, '10000001')

  await assert.rejects(
    () => client.send({ chatId: '10000001', text: 'bad' }),
    (err) => err.code === 'forbidden_owner',
  )
})
