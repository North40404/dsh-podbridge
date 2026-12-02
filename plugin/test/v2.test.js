// V2 P1：bindings + 每 chat 独立 seq / 缓冲
import assert from 'node:assert/strict'
import test from 'node:test'

import { DEFAULTS, bindingOf, chatIdsOf, effectiveBindings, validatePatch } from '../src/config.js'
import { createHub } from '../src/hub.js'

function fixedClock(start = 1_700_000_000_000) {
  let now = start
  return { now: () => now, advance: (ms) => { now += ms } }
}

// ── 配置：bindings 校验与迁移 ────────────────────────────────────────────
test('V2 · bindings 缺字段/chatId 重复都被拒', () => {
  const missing = validatePatch({ bindings: [{ chatId: '', sessionId: 's1' }] })
  assert.equal(missing.ok, false)
  assert.match(missing.errors.bindings, /缺 chatId/)

  const noSession = validatePatch({ bindings: [{ chatId: '10000001', sessionId: '' }] })
  assert.equal(noSession.ok, false)
  assert.match(noSession.errors.bindings, /缺会话/)

  const dup = validatePatch({
    bindings: [
      { chatId: '10000001', sessionId: 's1' },
      { chatId: '10000001', sessionId: 's2' },
    ],
  })
  assert.equal(dup.ok, false)
  assert.match(dup.errors.bindings, /出现了两次/)
})

test('V2 · 配置文件层仍接受同会话多行（旧数据兼容；绑定操作层会拒）', () => {
  const checked = validatePatch({
    bindings: [
      { chatId: '10000001', sessionId: 's1', label: '手机A' },
      { chatId: '20000002', sessionId: 's1', label: '手机B' },
    ],
  })
  assert.equal(checked.ok, true)
  assert.equal(checked.value.bindings.length, 2)
})

test('V2 · 空 bindings 不再从旧 sessionId 合成配对', () => {
  // V2 取消了隐式配对：没有配对表就是没有可投递的目标
  assert.deepEqual(effectiveBindings({ bindings: [], sessionId: 'sess-legacy' }), [])
  assert.deepEqual(effectiveBindings({ sessionId: 'sess-legacy' }), [])

  const rows = [{ chatId: '10000001', sessionId: 's1', label: '' }]
  assert.deepEqual(effectiveBindings({ bindings: rows, sessionId: 'sess-legacy' }), rows)
})

test('V2 · 按 chatId / 会话互相查表', () => {
  const settings = {
    bindings: [
      { chatId: '10000001', sessionId: 's1', label: '' },
      { chatId: '20000002', sessionId: 's1', label: '' },
      { chatId: '30000003', sessionId: 's2', label: '' },
    ],
  }
  assert.equal(bindingOf(settings, '20000002').sessionId, 's1')
  assert.equal(bindingOf(settings, '99999999'), null)
  assert.deepEqual(chatIdsOf(settings, 's1'), ['10000001', '20000002'])
  assert.deepEqual(chatIdsOf(settings, 's2'), ['30000003'])
  assert.deepEqual(chatIdsOf(settings, 'unknown'), [])
})

test('V2 · 默认值里 bindings 是空数组', () => {
  assert.deepEqual(DEFAULTS.bindings, [])
})

// ── 中枢：每 chat 一条数轴 ───────────────────────────────────────────────
test('V2 · 每个 chatId 的 seq 各自从 1 开始', () => {
  const clock = fixedClock()
  const hub = createHub({ clock })
  assert.equal(hub.publish('user', 'a1', { chatId: 'A' }).seq, 1)
  assert.equal(hub.publish('user', 'a2', { chatId: 'A' }).seq, 2)
  assert.equal(hub.publish('user', 'b1', { chatId: 'B' }).seq, 1)
  assert.equal(hub.publish('user', 'b2', { chatId: 'B' }).seq, 2)
  assert.equal(hub.lastSeq('A'), 2)
  assert.equal(hub.lastSeq('B'), 2)
  assert.deepEqual(hub.lastSeqByChat(), { A: 2, B: 2 })
})

test('V2 · 补拉按每个对话自己的游标', () => {
  const clock = fixedClock()
  const hub = createHub({ clock })
  for (let i = 1; i <= 3; i += 1) {
    hub.publish('user', `a${i}`, { chatId: 'A' })
    hub.publish('user', `b${i}`, { chatId: 'B' })
  }
  const backlog = hub.backlogSince({ A: 2, B: 1 })
  assert.equal(backlog.length, 3) // A 的第 3 条 + B 的第 2、3 条
  assert.deepEqual(backlog.map((m) => m.text).sort(), ['a3', 'b2', 'b3'])
})

test('V2 · 数字形式的 since 只作用于主对话（旧客户端兼容）', () => {
  const clock = fixedClock()
  const hub = createHub({ clock })
  hub.publish('user', 'a1', { chatId: 'private' })
  hub.publish('user', 'b1', { chatId: 'other' })
  hub.publish('user', 'a2', { chatId: 'private' })
  const backlog = hub.backlogSince(1)
  assert.equal(backlog.length, 1)
  assert.equal(backlog[0].text, 'a2')
})

test('V2 · 缓冲按对话分区，刷屏不挤掉别的对话', () => {
  const clock = fixedClock()
  const hub = createHub({ clock, bufferSize: 3 })
  hub.publish('user', 'quiet-1', { chatId: 'quiet' })
  for (let i = 0; i < 10; i += 1) hub.publish('user', `noisy-${i}`, { chatId: 'noisy' })
  const quiet = hub.history({ chatId: 'quiet' })
  assert.equal(quiet.length, 1)
  assert.equal(quiet[0].text, 'quiet-1')
  const noisy = hub.history({ chatId: 'noisy' })
  assert.equal(noisy.length, 3)
  assert.equal(noisy.at(-1).text, 'noisy-9')
})

test('V2 · 历史按对话隔离', () => {
  const clock = fixedClock()
  const hub = createHub({ clock })
  hub.publish('user', 'a1', { chatId: 'A' })
  hub.publish('user', 'b1', { chatId: 'B' })
  assert.deepEqual(hub.history({ chatId: 'A' }).map((m) => m.text), ['a1'])
  assert.deepEqual(hub.history({ chatId: 'B' }).map((m) => m.text), ['b1'])
})

// ── 中继配置（V3）──────────────────────────────────────────────────────
test('V3 · 中继字段默认空（不连中继）', () => {
  assert.equal(DEFAULTS.relayUrl, '')
  assert.equal(DEFAULTS.relayToken, '')
  assert.equal(DEFAULTS.relayServerId, '')
  assert.equal(DEFAULTS.relayAccountId, '')
})

test('V3 · relayUrl 去尾斜杠，可留空', () => {
  const ok = validatePatch({ relayUrl: 'http://127.0.0.1:8800/' })
  assert.equal(ok.ok, true)
  assert.equal(ok.value.relayUrl, 'http://127.0.0.1:8800')

  const empty = validatePatch({ relayUrl: '' })
  assert.equal(empty.ok, true)
  assert.equal(empty.value.relayUrl, '')
})

test('V3 · 非法 relayUrl 被拒', () => {
  assert.equal(validatePatch({ relayUrl: 'example.com' }).ok, false)
  assert.equal(validatePatch({ relayUrl: 'ws://x' }).ok, false)
  assert.equal(validatePatch({ relayUrl: 'ftp://x' }).ok, false)
})

test('V3 · relayToken / serverId / accountId 归一化', () => {
  const ok = validatePatch({ relayToken: '  abc  ', relayServerId: ' s1 ', relayAccountId: ' u1 ' })
  assert.equal(ok.ok, true)
  assert.equal(ok.value.relayToken, 'abc')
  assert.equal(ok.value.relayServerId, 's1')
  assert.equal(ok.value.relayAccountId, 'u1')
})
