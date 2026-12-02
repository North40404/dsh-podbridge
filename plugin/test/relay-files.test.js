// 中继文件收发单测：附件解析（下载/降级）、上传参数、本地直连行为不变。
//
// 不起真中继：上传/下载用 fetchImpl / 注入对象替换，断言的正是"按契约发的请求"。
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { createFiles } from '../src/files.js'
import {
  createRelayFiles,
  nameFromContentDisposition,
  publishStoredFile,
  relayFileNameHeader,
  resolveInboundAttachments,
} from '../src/relay-files.js'
import { renderBatch } from '../src/envelope.js'

function tmpDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-files-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  return dir
}

/** 固定时钟：文件 id 形如 20260101-abcdef，可预测。 */
function fixedClock(start = Date.UTC(2026, 0, 1, 12, 0, 0)) {
  return { now: () => start }
}

function makeFiles(t) {
  return createFiles({ dir: tmpDir(t), maxBytes: 25 * 1024 * 1024, clock: fixedClock() })
}

/** 记录调用的假 fetch：按 url 分发到 handler。 */
function fakeFetch(handler) {
  const calls = []
  const impl = async (url, options = {}) => {
    calls.push({ url: String(url), options })
    return handler(String(url), options)
  }
  return { impl, calls }
}

function jsonResponse(status, body) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

// ── 入站：附件解析 ──────────────────────────────────────────────────────
test('中继附件：本地没有就下载并落盘，describe 给绝对路径', async (t) => {
  const files = makeFiles(t)
  const asked = []
  const relayFiles = {
    async download(id, options) {
      asked.push({ id, options })
      return { bytes: Buffer.from('图片字节'), name: '照片 1.png' }
    },
  }

  const result = await resolveInboundAttachments({
    attachments: [{ id: 'relay-file-1', name: '照片 1.png', size: 12, mime: 'image/png' }],
    source: 'relay',
    files,
    relayFiles,
  })

  assert.equal(result.ok, true)
  assert.equal(result.degraded.length, 0)
  assert.equal(asked.length, 1)
  assert.equal(asked[0].id, 'relay-file-1')
  assert.equal(asked[0].options.name, '照片 1.png', '消息里的名字要传给下载层做兜底')

  const entry = result.resolved[0]
  assert.equal(entry.name, '照片 1.png')
  assert.equal(entry.size, Buffer.byteLength('图片字节'))
  assert.equal(entry.relayId, 'relay-file-1')
  assert.match(entry.describe, /^\[附件\] .*照片 1\.png（image\/png，/)

  // 真的落进了桥接本地文件区（agent 侧要能按路径读）
  const onDisk = files.find(entry.id)
  assert.ok(onDisk, '本地应该能按 id 找回这个文件')
  assert.equal(fs.readFileSync(onDisk.path, 'utf8'), '图片字节')
})

test('中继附件：下载失败降级成文字，消息仍能投递', async (t) => {
  const files = makeFiles(t)
  const relayFiles = {
    async download() {
      throw Object.assign(new Error('下载失败（http_404）'), { code: 'http_404', status: 404 })
    },
  }

  const result = await resolveInboundAttachments({
    attachments: [{ id: 'gone-1', name: '模糊照片.jpg', size: 900, mime: 'image/jpeg' }],
    source: 'relay',
    files,
    relayFiles,
  })

  assert.equal(result.ok, true, '下载失败不能让整条消息失败')
  assert.equal(result.resolved.length, 1)
  assert.equal(result.degraded.length, 1)
  assert.equal(result.resolved[0].degraded, true)
  assert.equal(result.resolved[0].describe, '[附件下载失败] 模糊照片.jpg')

  // 正文照常渲染出来，附件那行是文字说明
  const rendered = renderBatch([{ text: '拍糊了', attachments: result.resolved }], { gapSec: 6 })
  assert.equal(rendered, '[chat] 拍糊了\n[附件下载失败] 模糊照片.jpg')
})

test('中继附件：本地已有副本时不再走网络', async (t) => {
  const files = makeFiles(t)
  const saved = files.save(Buffer.from('早就在本地'), '已有.txt')
  let downloads = 0
  const relayFiles = {
    async download() {
      downloads += 1
      return { bytes: Buffer.from('不该被调用'), name: '不该被调用.txt' }
    },
  }

  const result = await resolveInboundAttachments({
    attachments: [{ id: saved.id, name: '已有.txt' }],
    source: 'relay',
    files,
    relayFiles,
  })

  assert.equal(result.ok, true)
  assert.equal(downloads, 0)
  assert.equal(result.resolved[0].id, saved.id)
  assert.equal(result.resolved[0].describe, files.describe(saved))
})

test('直连附件：未知 id 仍判 400（不接受伪造 id）', async (t) => {
  const files = makeFiles(t)
  const result = await resolveInboundAttachments({
    attachments: [{ id: '10000000-abcdef' }],
    source: 'http',
    files,
    relayFiles: null,
  })
  assert.equal(result.ok, false)
  assert.equal(result.status, 400)
  assert.equal(result.error, 'unknown_attachment')
})

// ── 上传 ────────────────────────────────────────────────────────────────
test('上传：路径/头/body 都按中继契约发', async (t) => {
  const { impl, calls } = fakeFetch(() =>
    jsonResponse(200, { ok: true, id: 'r-9', name: '报告 终版.pdf', size: 5, mime: 'application/pdf', buffered: false }),
  )
  const relay = createRelayFiles({ baseUrl: 'http://127.0.0.1:8800/', token: 'tk-1', fetchImpl: impl })

  const meta = await relay.upload(Buffer.from('12345'), '报告 终版.pdf')

  assert.equal(calls.length, 1)
  assert.equal(calls[0].url, 'http://127.0.0.1:8800/upload')
  assert.equal(calls[0].options.method, 'POST')
  assert.equal(calls[0].options.headers.Authorization, 'Bearer tk-1')
  assert.equal(calls[0].options.headers['Content-Type'], 'application/octet-stream')
  assert.equal(
    calls[0].options.headers['x-file-name'],
    encodeURIComponent('报告 终版.pdf'),
    'x-file-name 必须是 URL 编码的文件名',
  )
  assert.ok(Buffer.isBuffer(calls[0].options.body), 'body 是裸字节')
  assert.equal(calls[0].options.body.toString('utf8'), '12345')

  assert.deepEqual(meta, {
    id: 'r-9',
    name: '报告 终版.pdf',
    size: 5,
    mime: 'application/pdf',
    buffered: false,
  })
})

test('上传：413 抛出可识别 code（调用方据此报错，不静默回落到本地 id）', async () => {
  const { impl } = fakeFetch(() => jsonResponse(413, { ok: false, code: 'file_too_large', maxMB: 100 }))
  const relay = createRelayFiles({ baseUrl: 'http://relay', token: 't', fetchImpl: impl })
  await assert.rejects(
    () => relay.upload(Buffer.alloc(4), 'big.zip'),
    (error) => error.code === 'file_too_large' && error.status === 413,
  )
})

test('上传：中继回 200 但没给 id → 报错而不是造一个', async () => {
  const { impl } = fakeFetch(() => jsonResponse(200, { ok: true }))
  const relay = createRelayFiles({ baseUrl: 'http://relay', token: 't', fetchImpl: impl })
  await assert.rejects(() => relay.upload(Buffer.from('x'), 'a.txt'), (error) => error.code === 'no_file_id')
})

// ── 下载 ────────────────────────────────────────────────────────────────
test('下载：token 走查询串，文件名取 Content-Disposition', async () => {
  const { impl, calls } = fakeFetch(
    () =>
      new Response('文件内容', {
        status: 200,
        headers: { 'content-disposition': `attachment; filename*=UTF-8''${encodeURIComponent('图 1.png')}` },
      }),
  )
  const relay = createRelayFiles({ baseUrl: 'http://127.0.0.1:8800', token: 'tk 2', fetchImpl: impl })

  const got = await relay.download('a/b')

  assert.equal(calls[0].url, 'http://127.0.0.1:8800/files/a%2Fb?token=tk%202')
  assert.equal(calls[0].options.headers.Authorization, 'Bearer tk 2')
  assert.equal(got.name, '图 1.png')
  assert.equal(got.bytes.toString('utf8'), '文件内容')
})

test('下载：消息里的名字优先，其次是 Content-Disposition，最后才是 id', async () => {
  const withDisposition = fakeFetch(
    () =>
      new Response('x', {
        status: 200,
        headers: { 'content-disposition': 'attachment; filename="server.txt"' },
      }),
  )
  const relay = createRelayFiles({ baseUrl: 'http://relay', token: 't', fetchImpl: withDisposition.impl })
  // 用户看到的原名以消息里带的为准
  assert.equal((await relay.download('f-1', { name: '消息里的.txt' })).name, '消息里的.txt')

  const plain = fakeFetch(() => new Response('x', { status: 200 }))
  const bare = createRelayFiles({ baseUrl: 'http://relay', token: 't', fetchImpl: plain.impl })
  assert.equal((await bare.download('f-2')).name, 'file-f-2')
})

test('下载：404 抛 code，交给上层降级', async () => {
  const { impl } = fakeFetch(() => jsonResponse(404, { ok: false, code: 'file_not_found' }))
  const relay = createRelayFiles({ baseUrl: 'http://relay', token: 't', fetchImpl: impl })
  await assert.rejects(() => relay.download('f-1'), (error) => error.code === 'file_not_found')
})

// ── 出站：本地存盘 → 传中继 ─────────────────────────────────────────────
test('出站文件：中继模式下会先传到中继，用中继的 id 进消息', async (t) => {
  const files = makeFiles(t)
  const meta = files.save(Buffer.from('hello relay'), '你好.txt')
  const sent = []
  const relay = {
    async upload(bytes, name) {
      sent.push({ bytes: bytes.toString('utf8'), name })
      return { id: 'relay-77', name, size: 11, mime: 'text/plain', buffered: true }
    },
  }

  const attachment = await publishStoredFile({ relay, meta })

  assert.deepEqual(sent, [{ bytes: 'hello relay', name: '你好.txt' }])
  assert.equal(attachment.id, 'relay-77', '消息里必须是中继 id')
  assert.equal(attachment.name, '你好.txt')
  // 本地那份保留：agent 还要按路径读
  assert.equal(fs.readFileSync(meta.path, 'utf8'), 'hello relay')
})

test('出站文件：没连中继时保持本地 id（直连调试行为不变）', async (t) => {
  const files = makeFiles(t)
  const meta = files.save(Buffer.from('abc'), 'a.txt')
  const attachment = await publishStoredFile({ relay: null, meta })
  assert.deepEqual(attachment, { id: meta.id, name: 'a.txt', size: 3, mime: 'text/plain' })
})

test('出站文件：上传失败向上抛（不静默用本地 id）', async (t) => {
  const files = makeFiles(t)
  const meta = files.save(Buffer.from('abc'), 'a.txt')
  const relay = {
    async upload() {
      throw new Error('上传失败（http_500）')
    },
  }
  await assert.rejects(() => publishStoredFile({ relay, meta }), /上传失败（http_500）/)
})

// ── 小工具 ──────────────────────────────────────────────────────────────
test('文件名头：中文与空格都被 URL 编码', () => {
  assert.equal(relayFileNameHeader('测试 文件.txt'), encodeURIComponent('测试 文件.txt'))
  assert.equal(relayFileNameHeader(''), '')
})

test('Content-Disposition：RFC 5987 与老写法都能解析', () => {
  assert.equal(nameFromContentDisposition(`attachment; filename*=UTF-8''${encodeURIComponent('图 1.png')}`), '图 1.png')
  assert.equal(nameFromContentDisposition('attachment; filename="报告.pdf"'), '报告.pdf')
  assert.equal(nameFromContentDisposition(''), '')
})
