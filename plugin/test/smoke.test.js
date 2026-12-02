import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { DEFAULTS, loadSettings, saveSettings, validatePatch } from '../src/config.js'
import { createHub } from '../src/hub.js'
import { extractText, renderBatch, renderInbound, splitBubbles } from '../src/envelope.js'
import { bindContact, mergeContactRows, sessionConflict } from '../src/relay-bind.js'

function tmpDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'podbridge-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  return dir
}

function clockAt(start, stepMs = 0) {
  let now = start
  return { now: () => (stepMs ? (now += stepMs) : now), set: (value) => { now = value } }
}

test('配置：默认值完整', () => {
  assert.equal(DEFAULTS.enabled, false)
  assert.equal(DEFAULTS.listenPort, 8787)
})

test('配置：未知键与越界都被拒', () => {
  assert.equal(validatePatch({ nope: 1 }).ok, false)
  assert.equal(validatePatch({ listenPort: 0 }).ok, false)
  assert.equal(validatePatch({ listenPort: 70000 }).ok, false)
  assert.equal(validatePatch({ enabled: 'yes' }).ok, false)
})

test('配置：合法补丁被接受并归一化', () => {
  const result = validatePatch({ enabled: true, listenPort: '9000', sessionId: '  abc  ' })
  assert.equal(result.ok, true)
  assert.equal(result.value.listenPort, 9000)
  assert.equal(result.value.sessionId, 'abc')
})

test('配置：损坏文件回落默认并留告警', (t) => {
  const dir = tmpDir(t)
  const file = path.join(dir, 'settings.json')
  fs.writeFileSync(file, '{ not json')
  const warnings = []
  const loaded = loadSettings(file, (level, message) => warnings.push(message))
  assert.deepEqual(loaded, { ...DEFAULTS })
  assert.equal(warnings.length, 1)
})

test('配置：存档再读出保持一致', (t) => {
  const dir = tmpDir(t)
  const file = path.join(dir, 'settings.json')
  saveSettings(file, { ...DEFAULTS, enabled: true, sessionId: 's1' })
  const loaded = loadSettings(file)
  assert.equal(loaded.enabled, true)
  assert.equal(loaded.sessionId, 's1')
})

test('中枢：seq 单调递增且可补拉', () => {
  const clock = clockAt(1_000_000)
  const hub = createHub({ clock })
  hub.publish('user', 'a')
  hub.publish('agent', 'b')
  assert.equal(hub.lastSeq(), 2)

  const backlog = hub.backlogSince(1)
  assert.equal(backlog.length, 1)
  assert.equal(backlog[0].text, 'b')
})

test('中枢：补拉缺口返回 null', () => {
  const clock = clockAt(1_000_000)
  const hub = createHub({ clock })
  // 缓冲上限 500：灌 600 条后，最旧的是 seq 101
  for (let i = 0; i < 600; i += 1) hub.publish('user', `m${i}`)
  // 新客户端（since=0）拿到最近一批，不算缺口
  assert.ok(Array.isArray(hub.backlogSince(0)))
  // 老客户端停在 seq 5，中间的已被挤出 → 缺口
  assert.equal(hub.backlogSince(5), null)
  // 停在 seq 100（刚好紧邻最旧 101）→ 能补齐
  assert.equal(hub.backlogSince(100).length, 500)
})

test('入站：加 [chat] 前缀并保留原文', () => {
  assert.equal(renderInbound('  在吗 '), '[chat] 在吗')
})

test('聚合：单条仍用普通前缀', () => {
  assert.equal(renderBatch([{ text: '在吗' }], { gapSec: 6 }), '[chat] 在吗')
})

test('聚合：多条合并成编号列表', () => {
  const text = renderBatch([{ text: '[表情]' }, { text: '在吗' }], { gapSec: 6 })
  assert.match(text, /^\[chat\] 用户连发 2 条（间隔 <6 秒）：/)
  assert.match(text, /1\. \[表情\]/)
  assert.match(text, /2\. 在吗/)
})

test('聚合：空数组返回空串', () => {
  assert.equal(renderBatch([]), '')
})

test('出站：只取 text 块', () => {
  const text = extractText([
    { type: 'text', text: '第一段' },
    { type: 'tool-call', id: 'x', name: 'y', arguments: '{}' },
    { type: 'text', text: '第二段' },
  ])
  assert.equal(text, '第一段第二段')
})

test('分段：按 [[split]] 切开并剔除标记', () => {
  const bubbles = splitBubbles('在的\n[[split]]\n我看看\n[[split]]\n找到了')
  assert.deepEqual(bubbles, ['在的', '我看看', '找到了'])
})

test('分段：代码块内的标记不生效', () => {
  const source = '看这段：\n```\n[[split]]\n```\n完'
  const bubbles = splitBubbles(source)
  assert.equal(bubbles.length, 1)
  assert.match(bubbles[0], /\[\[split\]\]/)
})

test('分段：超长段落按长度兜底', () => {
  const bubbles = splitBubbles('x'.repeat(25), 10)
  assert.deepEqual(bubbles.map((b) => b.length), [10, 10, 5])
})

test('分段：空文本返回空数组', () => {
  assert.deepEqual(splitBubbles('   '), [])
})

// ── 中继接入（v2：中继不存会话）──────────────────────────────────────────

test('中继同步：attached 来自中继，sessionId 只来自本地绑定表', () => {
  const rows = mergeContactRows({
    contacts: [
      { chatId: '10000003', label: '手机', attached: true, sessionId: '中继不该带的会话' },
      { chatId: '10000004', label: null, attached: false },
    ],
    bindings: [
      { chatId: '10000003', sessionId: 'sess-a', label: '旧备注' },
      // 本地有、中继没有的行不出现（中继才是联系人权威）
      { chatId: '51352091', sessionId: 'sess-legacy', label: '' },
    ],
  })
  assert.equal(rows.length, 2)
  assert.deepEqual(rows[0], { chatId: '10000003', sessionId: 'sess-a', label: '手机', attached: true })
  // 中继联系人里就算残留 sessionId 也不读——未接入就是空
  assert.deepEqual(rows[1], { chatId: '10000004', sessionId: '', label: '', attached: false })
})

test('中继绑定：同一会话绑第二个 chatId 直接被拒（不调用中继）', async () => {
  let called = false
  await assert.rejects(
    bindContact({
      baseUrl: 'http://relay.invalid:8800',
      token: 't',
      accountId: 'u1',
      chatId: '10000004',
      sessionId: 's1',
      bindings: [{ chatId: '10000003', sessionId: 's1', label: '' }],
      fetchImpl: async () => {
        called = true
        throw new Error('不应该走到中继')
      },
    }),
    (error) => error.code === 'session_taken' && /已绑定 10000003/.test(error.message),
  )
  assert.equal(called, false)
  // 同一个 chatId 重绑同一个会话是幂等的，不算冲突；换会话也不算
  assert.equal(sessionConflict([{ chatId: '10000003', sessionId: 's1' }], '10000003', 's1'), null)
  assert.equal(sessionConflict([{ chatId: '10000003', sessionId: 's1' }], '10000003', 's2'), null)
})

test('中继绑定：/bind 请求体不含 sessionId（只发可选 label）', async () => {
  const calls = []
  const fetchImpl = async (url, options) => {
    calls.push({ url, options })
    return { ok: true, status: 200, json: async () => ({ ok: true, chatId: '10000042', attached: true }) }
  }
  const base = {
    baseUrl: 'http://127.0.0.1:8800/',
    token: 'bridge-token',
    accountId: 'u1',
    chatId: '10000042',
    sessionId: 'sess-local-only',
    bindings: [],
    fetchImpl,
  }

  await bindContact(base)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].url, 'http://127.0.0.1:8800/accounts/u1/contacts/10000042/bind')
  assert.equal(calls[0].options.method, 'POST')
  assert.equal(calls[0].options.headers.Authorization, 'Bearer bridge-token')
  const body = JSON.parse(calls[0].options.body)
  assert.equal('sessionId' in body, false)
  assert.deepEqual(body, {})

  await bindContact({ ...base, label: '记忆库' })
  assert.deepEqual(JSON.parse(calls[1].options.body), { label: '记忆库' })
  assert.equal('sessionId' in JSON.parse(calls[1].options.body), false)
})

test('中继配置：legacy relayServerId 不再落盘，旧文件仍能读', (t) => {
  const dir = tmpDir(t)
  const file = path.join(dir, 'settings.json')
  saveSettings(file, { ...DEFAULTS, relayServerId: 's9' })
  assert.equal(fs.readFileSync(file, 'utf8').includes('relayServerId'), false)
  assert.equal(loadSettings(file).relayServerId, '')

  // 旧版本留下的文件里还有这个键：能通过校验、能读，但桥接不再用它
  fs.writeFileSync(file, JSON.stringify({ ...DEFAULTS, relayServerId: 's1' }))
  assert.equal(loadSettings(file).relayServerId, 's1')
})
