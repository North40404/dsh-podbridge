// 群消息「缓冲 + 组包」的端到端行为（index.js 的 createGroupInbound）。
//
// 这个文件用**假计时器**推进安静窗口（真等 4 秒不行），其余全是真实现：
// 规则判定、缓冲、组包、字数闸门、限额记账都走 src/ 里的代码，只有"投递"换成记录器。
//
// 锁的行为：
//   · 窗口内连来多条 → 一次唤醒、一个包；
//   · 没点名 / 免打扰 / 频率超限 → 只进缓冲，**不 prompt**；
//   · 包内是**最新** N 条（不是最老 N 条），单条/整包都有字数上限，
//     超窗的触发消息钉进包（截断，但不因预算被丢）；
//   · 唤醒次数按批次记账（rate-limit 看的是"真的唤醒了"，不是"消息条数"）。
import assert from 'node:assert/strict'
import test from 'node:test'

import { createGroupInbound } from '../index.js'
import { createBuffer, renderGroupPack } from '../src/group-buffer.js'
import { resetGroupRuleState } from '../src/groups.js'

const GROUP_ID = 'g20000001'
const MEMBERS = [
  { type: 'account', accountId: 'u1', name: '北方' },
  { type: 'chat', chatId: '10000002', name: '写作鲸' },
  { type: 'chat', chatId: '10000003', name: '代码鲸' },
]
const BIND_A = { chatId: '10000002', sessionId: 'sess-a', label: '' }
const BIND_B = { chatId: '10000003', sessionId: 'sess-b', label: '' }
const HUMAN = { type: 'account', id: 'u1', name: '北方' }

/** 一条群消息（中继推送的形状）。 */
const msg = (seq, patch = {}) => ({
  kind: 'group',
  chatId: GROUP_ID,
  seq,
  role: 'user',
  text: `消息${seq}`,
  sender: HUMAN,
  mentions: [],
  ...patch,
})

/**
 * 假计时器 + 假时钟：`advance(ms)` 推进时间并触发到点的计时器。
 * 组包是异步的（deliver 是 async），所以推进后要 await settle()。
 */
function harness({ quietMs = 4000, enabled = true, trigger = 'mention-only', limits = null } = {}) {
  resetGroupRuleState() // rate-limit 的窗口是模块级的，测试之间必须清
  const group = {
    groupId: GROUP_ID,
    name: '三个臭皮匠',
    members: MEMBERS,
    rules: { trigger, ...(limits ? { limits } : {}) },
  }

  let nowMs = 1_000_000
  const timers = new Map()
  let nextTimerId = 1
  const clock = { now: () => nowMs }
  const fakeSetTimeout = (fn, ms) => {
    const id = nextTimerId++
    timers.set(id, { fn, at: nowMs + Math.max(0, Number(ms) || 0) })
    return id
  }
  const fakeClearTimeout = (id) => {
    timers.delete(id)
  }
  const advance = (ms) => {
    nowMs += Math.max(0, Number(ms) || 0)
    for (const [id, timer] of [...timers]) {
      if (timer.at > nowMs) continue
      timers.delete(id)
      timer.fn()
    }
  }

  const delivered = []
  const logs = []
  const inbound = createGroupInbound({
    clock,
    setTimeout: fakeSetTimeout,
    clearTimeout: fakeClearTimeout,
    quietMs: () => quietMs,
    maxEntries: 50,
    enabled: () => enabled,
    log: (level, message) => logs.push({ level, message }),
    deliver: async (input) => {
      delivered.push(input)
      return { ok: true }
    },
  })

  const send = (message, { bindings = [BIND_A], group: groupOverride } = {}) =>
    inbound.handle(message, { group: groupOverride ?? group, bindings })
  const settle = async () => {
    await inbound.settled(GROUP_ID)
    await inbound.settled(GROUP_ID)
  }
  const lastLog = () => logs.at(-1)?.message ?? ''
  /** 包按桥接真实渲染时的样子（字数上限从群规则读，和 deliverGroupPack 一致） */
  const renderDelivered = (index = 0) =>
    renderGroupPack({
      groupId: GROUP_ID,
      entries: delivered[index].pack.entries,
      identity: { chatId: delivered[index].plan.chatId, name: delivered[index].plan.name },
      skipped: delivered[index].pack.skipped,
      skippedByChars: delivered[index].pack.skippedByChars,
      messageMaxChars: limits?.messageMaxChars ?? 100,
    })

  return { inbound, clock, advance, timers, delivered, logs, send, settle, lastLog, renderDelivered, group }
}

// ── ⑦ 安静窗口：多条合成一次唤醒 ────────────────────────────────────────

test('安静窗口：窗口内连来 3 条点名 → 只唤醒 1 次，包内 3 条', async () => {
  const h = harness()
  for (const seq of [1, 2, 3]) h.send(msg(seq, { text: `第${seq}句`, mentions: ['10000002'] }))
  assert.deepEqual(h.inbound.pendingOf(GROUP_ID), ['sess-a'])

  h.advance(3999)
  await h.settle()
  assert.equal(h.delivered.length, 0) // 还没到点

  h.advance(1)
  await h.settle()
  assert.equal(h.delivered.length, 1) // 三条消息一个回合
  assert.deepEqual(h.delivered[0].pack.entries.map((entry) => entry.seq), [1, 2, 3])
  assert.equal(h.delivered[0].sessionId, 'sess-a')
  assert.equal(h.delivered[0].plan.chatId, '10000002')
  assert.match(
    h.logs.map((log) => log.message).find((line) => line.includes('→ prompt')),
    /组包 3 条/,
  )
})

test('安静窗口：有人继续说就顺延（不是每条消息各起一个窗口）', async () => {
  const h = harness()
  h.send(msg(1, { mentions: ['10000002'] }))
  h.advance(3000) // 已经等了 3 秒
  h.send(msg(2, { mentions: ['10000002'] }))
  h.advance(3000) // 距第 2 条只过了 3 秒：不能投
  await h.settle()
  assert.equal(h.delivered.length, 0)

  h.advance(1000) // 第 2 条之后满 4 秒
  await h.settle()
  assert.equal(h.delivered.length, 1)
  assert.deepEqual(h.delivered[0].pack.entries.map((entry) => entry.seq), [1, 2])
})

// ── ⑧ 没有新消息 → 到点就投 ─────────────────────────────────────────────

test('安静窗口：没有后续消息，满 4 秒就投（不多等）', async () => {
  const h = harness()
  h.send(msg(1, { mentions: ['10000002'], text: '帮我看下' }))
  h.advance(3999)
  await h.settle()
  assert.equal(h.delivered.length, 0)
  h.advance(1)
  await h.settle()
  assert.equal(h.delivered.length, 1)
  assert.deepEqual(h.delivered[0].pack.entries.map((entry) => entry.seq), [1])
})

// ── ⑨ 未点名：只进缓冲 ──────────────────────────────────────────────────

test('未点名：只进缓冲，不唤醒、不 prompt，日志写「未点名」', async () => {
  const h = harness()
  h.send(msg(1, { text: '大家好' }))
  assert.deepEqual(h.inbound.pendingOf(GROUP_ID), [])
  assert.match(h.lastLog(), /→ 缓冲（未点名）/)

  h.advance(4000)
  await h.settle()
  assert.equal(h.delivered.length, 0)
  assert.equal(h.inbound.bufferOf(GROUP_ID).entries.length, 1)
})

// ── ⑩ 频率限额：按"唤醒批次"记账 ────────────────────────────────────────

test('频率限额：一分钟内第二次点名只缓冲；窗口过后再唤醒，包里带被限流的消息', async () => {
  const h = harness({ limits: { ratePerMinute: 1 } })

  // 第一次点名：窗口到点 → 唤醒 1 次（这时才记一次唤醒）
  h.send(msg(1, { mentions: ['10000002'] }))
  h.advance(4000)
  await h.settle()
  assert.equal(h.delivered.length, 1)

  // 60 秒内第二次点名：只缓冲（这次不该烧掉一个回合）
  h.send(msg(2, { mentions: ['10000002'] }))
  assert.deepEqual(h.inbound.pendingOf(GROUP_ID), [])
  assert.match(h.lastLog(), /→ 缓冲（rate-limit 1\/min/)
  h.advance(4000)
  await h.settle()
  assert.equal(h.delivered.length, 1)

  // 一分钟过去，点名又能唤醒；被限流期间的那条一起带上
  h.advance(60_000)
  h.send(msg(3, { mentions: ['10000002'] }))
  h.advance(4000)
  await h.settle()
  assert.equal(h.delivered.length, 2)
  assert.deepEqual(h.delivered[1].pack.entries.map((entry) => entry.seq), [2, 3])
})

// ── ⑪ packLimit：最新 N 条 + skipped ────────────────────────────────────

test('packLimit：5 条积压里只有最新 2 条进包，更老的 3 条计入 skipped', async () => {
  const h = harness({ limits: { packLimit: 2 } })
  // 前 4 条是闲聊（不唤醒，也不重置窗口），第 5 条点名才开窗口
  for (const seq of [1, 2, 3, 4]) h.send(msg(seq, { text: `闲聊${seq}` }))
  h.send(msg(5, { text: '帮我看看', mentions: ['10000002'] }))

  h.advance(4000)
  await h.settle()
  assert.equal(h.delivered.length, 1)
  const pack = h.delivered[0].pack
  // 最新的 2 条，不是最老的 2 条
  assert.deepEqual(pack.entries.map((entry) => entry.seq), [4, 5])
  assert.equal(pack.skipped, 3)
})

test('packLimit：连发 5 条点名也只带最新 2 条（点名不会把上限撑爆）', async () => {
  const h = harness({ limits: { packLimit: 2 } })
  for (const seq of [1, 2, 3, 4, 5]) h.send(msg(seq, { text: `第${seq}次点名`, mentions: ['10000002'] }))
  h.advance(4000)
  await h.settle()
  assert.equal(h.delivered.length, 1)
  const pack = h.delivered[0].pack
  assert.deepEqual(pack.entries.map((entry) => entry.seq), [4, 5])
  assert.equal(pack.skipped, 3)
})

test('packLimit：触发消息落在最新 N 条之外时被钉进包（标「触发你的消息」）', async () => {
  const h = harness({ limits: { packLimit: 2 } })
  // 第 1 条点名 → 开窗口；随后 5 条闲聊不唤醒、不重置窗口
  h.send(msg(1, { text: '帮我看下这个', mentions: ['10000002'] }))
  for (const seq of [2, 3, 4, 5, 6]) h.send(msg(seq, { text: `随后${seq}` }))

  h.advance(4000)
  await h.settle()
  assert.equal(h.delivered.length, 1)
  const pack = h.delivered[0].pack
  assert.deepEqual(
    pack.entries.map((entry) => [entry.seq, entry.pinned]),
    [[1, true], [5, false], [6, false]],
  )
  assert.equal(pack.skipped, 3)

  const text = h.renderDelivered()
  assert.match(text, /：帮我看下这个   ← 触发你的消息/)
  assert.match(text, /：随后6   ← 当前消息/)
  assert.match(text, /（更早的 3 条已略过）/)
})

// ── ⑫ 免打扰 ───────────────────────────────────────────────────────────

test('免打扰：命中时段全部只缓冲（一条都不唤醒）', async () => {
  // 假时钟停在 1970-01-01T00:16:40Z = 上海 08:16，用全天时段稳定命中
  const h = harness({ trigger: 'all', limits: { quietHours: '00:00-23:59' } })
  h.send(msg(1, { text: '在吗' }))
  h.send(msg(2, { text: '在吗在吗' }))
  assert.deepEqual(h.inbound.pendingOf(GROUP_ID), [])
  assert.match(h.lastLog(), /→ 缓冲（quiet-hours/)

  h.advance(4000)
  await h.settle()
  assert.equal(h.delivered.length, 0)
  assert.equal(h.inbound.bufferOf(GROUP_ID).entries.length, 2)
})

// ── ⑬ 字数闸门：单条截断 / 整包预算 ─────────────────────────────────────

test('字数：单条超过 messageMaxChars 截断（默认 100），尾巴写清省略多少字', async () => {
  const h = harness()
  h.send(msg(1, { mentions: ['10000002'], text: '字'.repeat(150) }))
  h.advance(4000)
  await h.settle()
  const text = h.renderDelivered()
  assert.match(text, /字{100}…（后 50 字已省略）/)
  // 截断只动这一条，不牵连别的消息
  assert.match(text, /← 当前消息/)
})

test('字数：整包超过 packMaxChars 时更老的进不了包，计 skippedByChars', async () => {
  const h = harness({ limits: { packMaxChars: 500 } })
  // 只有第 1 条点名（开窗口），其余是长闲聊：预算按渲染长度从最新往旧算
  h.send(msg(1, { text: '长'.repeat(150), mentions: ['10000002'] }))
  for (const seq of [2, 3, 4, 5, 6]) h.send(msg(seq, { text: '长'.repeat(150) }))
  h.advance(4000)
  await h.settle()
  const pack = h.delivered[0].pack
  // 每条渲染后约 110 字，500 的预算装不下 6 条：留下最新的若干条
  assert.equal(pack.entries.at(-1).seq, 6)
  assert.ok(pack.entries.length < 6)
  assert.ok(pack.skippedByChars > 0)
  assert.equal(pack.skipped, 0) // 条数上限没到，是字数挤掉的
  const text = h.renderDelivered()
  assert.match(text, /因字数上限略过 \d+ 条/)
})

test('字数：触发消息超长也被截断，但不因整包预算被丢', async () => {
  const h = harness({ limits: { packMaxChars: 1 } })
  // 第 1 条点名（开窗口），随后来两条闲聊：预算只有 1 字，但"叫我的那句"必须留下
  h.send(msg(1, { text: '长'.repeat(150), mentions: ['10000002'] }))
  h.send(msg(2, { text: '随后' }))
  h.send(msg(3, { text: '再随后' }))
  h.advance(4000)
  await h.settle()
  const pack = h.delivered[0].pack
  const seqs = pack.entries.map((entry) => entry.seq)
  assert.ok(seqs.includes(1), '触发消息被预算丢掉了')
  assert.ok(seqs.includes(3), '最新一条至少该进包（否则水位推不动）')
  // 触发消息同样受单条上限截断
  assert.match(h.renderDelivered(), /长{100}…（后 50 字已省略）/)
})

// ── 多会话：entries 共享、包与水位各自独立 ──────────────────────────────

test('多会话：一个群两个 agent → 各投一个包，水位各写各的', async () => {
  const h = harness({ trigger: 'all' })
  const bindings = [BIND_A, BIND_B]
  h.send(msg(1, { text: '都在吗' }), { bindings })
  h.send(msg(2, { text: '在吗' }), { bindings })
  h.advance(4000)
  await h.settle()

  assert.equal(h.delivered.length, 2)
  assert.deepEqual(h.delivered.map((item) => item.sessionId).sort(), ['sess-a', 'sess-b'])
  for (const item of h.delivered) {
    assert.deepEqual(item.pack.entries.map((entry) => entry.seq), [1, 2])
    assert.equal(item.pack.skipped, 0)
  }
  assert.deepEqual(h.inbound.bufferOf(GROUP_ID).seen, { 'sess-a': 2, 'sess-b': 2 })
})

test('单批预算：roundBudget=1 时同一批里只唤一个会话，另一个留到下次', async () => {
  const h = harness({ trigger: 'all', limits: { roundBudget: 1 } })
  const bindings = [BIND_A, BIND_B]
  h.send(msg(1, { text: '都在吗' }), { bindings })
  h.advance(4000)
  await h.settle()
  assert.equal(h.delivered.length, 1)
  assert.match(
    h.logs.map((log) => log.message).join('\n'),
    /round-budget 一次组包最多唤醒 1 个会话/,
  )

  // 下一条消息进来，剩下那个会话补上（带的是 seq 1、2 两条）
  h.send(msg(2, { text: '还在吗' }), { bindings })
  h.advance(4000)
  await h.settle()
  const second = h.delivered.find((item) => item.sessionId !== h.delivered[0].sessionId)
  assert.deepEqual(second.pack.entries.map((entry) => entry.seq), [1, 2])
})

// ── 清理：关开关 / 群消失 / 会话解除 ────────────────────────────────────

test('清理：桥接关闭时消息直接丢弃；clearGroup 丢掉缓冲与水位', async () => {
  const off = harness({ enabled: false })
  off.send(msg(1, { mentions: ['10000002'] }))
  assert.match(off.lastLog(), /丢弃（桥接已关闭）/)
  assert.equal(off.inbound.bufferOf(GROUP_ID).entries.length, 0)

  const open = harness({ trigger: 'all' })
  open.send(msg(1, { text: '在吗' }))
  open.inbound.clearGroup(GROUP_ID)
  assert.deepEqual(open.inbound.groupIds(), [])
  assert.deepEqual(open.inbound.bufferOf(GROUP_ID).entries, [])
  open.advance(4000)
  await open.settle()
  assert.equal(open.delivered.length, 0)
})

test('清理：dropSession / retainSessions 把断开会话的待唤醒与水位移掉', () => {
  const inbound = createGroupInbound({ log: () => {} })
  const group = harness({ trigger: 'all' }).group
  inbound.handle(msg(1), { group, bindings: [BIND_A, BIND_B] })
  assert.deepEqual(inbound.pendingOf(GROUP_ID).sort(), ['sess-a', 'sess-b'])

  inbound.dropSession('sess-a')
  assert.deepEqual(inbound.pendingOf(GROUP_ID), ['sess-b'])

  inbound.retainSessions([])
  assert.deepEqual(inbound.pendingOf(GROUP_ID), [])
  inbound.clearAll()
})

// 确认导入的 createBuffer 没被 tree-shake 掉（同时锁一下"新群从零开始"）
test('缓冲：新群从空缓冲开始', () => {
  const buf = createBuffer()
  assert.deepEqual(buf.entries, [])
  assert.deepEqual(buf.seen, {})
})
