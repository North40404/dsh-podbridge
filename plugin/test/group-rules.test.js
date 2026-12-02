// 群规则：执行（exceptions / limits）+ 写入路径（/group-rules 桥接转发）。
//
// 中继只存规则，执行全部在桥接：planGroupDelivery 按固定顺序 ①②③④ 判定。
// 这些测试锁的是"顺序 + 降级理由 + 不误伤"：改判定顺序会让某些会话莫名被唤醒，
// 而那种 bug 在真群里很难复现（要刚好很多消息、很多成员）。
import assert from 'node:assert/strict'
import test from 'node:test'

import {
  DEFAULT_GROUP_LIMITS,
  groupRowSummary,
  isValidTimeZone,
  mergeGroupRows,
  normalizeGroupLimits,
  normalizeGroupRules,
  normalizeQuietHours,
  parseQuietHours,
  planGroupDelivery,
  quietHoursActive,
  quietHoursTimeZone,
  readQuietHoursObject,
  resetGroupRuleState,
} from '../src/groups.js'
import { createGroupRulesHandler, readGroupRulesBody } from '../src/group-rules.js'

const MEMBERS = [
  { type: 'account', accountId: 'u1', name: '北方' },
  { type: 'chat', chatId: '10000002', name: '写作鲸' },
  { type: 'chat', chatId: '10000003', name: '代码鲸' },
]

/** 两个 agent 成员都接到会话 → 两个候选。 */
const BIND_A = { chatId: '10000002', sessionId: 'sess-a', label: '' }
const BIND_B = { chatId: '10000003', sessionId: 'sess-b', label: '' }
const HUMAN = { type: 'account', id: 'u1', name: '北方' }

const groupWith = (rules, patch = {}) => ({
  groupId: 'g20000001',
  name: '三个臭皮匠',
  members: MEMBERS,
  rules,
  ...patch,
})

/** 一条群消息（中继推送的形状）。 */
const inbound = (patch = {}) => ({
  kind: 'group',
  chatId: 'g20000001',
  seq: 1,
  role: 'user',
  text: '帮我看下这段',
  sender: HUMAN,
  mentions: [],
  ...patch,
})

/** 上海时间换算：2026-01-01T16:30:00Z = 2026-01-02 00:30（在 23:00-08:00 里）。 */
const SHANGHAI_NIGHT = Date.parse('2026-01-01T16:30:00Z')
const SHANGHAI_NOON = Date.parse('2026-01-01T04:30:00Z')

// ── ③ 成员例外 ──────────────────────────────────────────────────────────

test('③ 例外 allow：只保留名单里的成员（其余连 inject 都没有）', () => {
  resetGroupRuleState()
  const plans = planGroupDelivery({
    group: groupWith({ trigger: 'all', exceptions: { mode: 'allow', members: ['10000002'] } }),
    bindings: [BIND_A, BIND_B],
    message: inbound(),
  })
  assert.equal(plans.length, 1)
  assert.equal(plans[0].chatId, '10000002')
  assert.equal(plans[0].action, 'prompt')
})

test('③ 例外 deny：去掉名单里的成员；mode=all 不过滤', () => {
  resetGroupRuleState()
  const denied = planGroupDelivery({
    group: groupWith({ trigger: 'all', exceptions: { mode: 'deny', members: ['10000003'] } }),
    bindings: [BIND_A, BIND_B],
    message: inbound(),
  })
  assert.deepEqual(denied.map((plan) => plan.chatId), ['10000002'])

  const all = planGroupDelivery({
    group: groupWith({ trigger: 'all', exceptions: { mode: 'all', members: ['10000003'] } }),
    bindings: [BIND_A, BIND_B],
    message: inbound(),
  })
  assert.deepEqual(all.map((plan) => plan.chatId), ['10000002', '10000003'])
})

// ── ④ 限额：roundBudget ─────────────────────────────────────────────────

test('④ roundBudget=1：按候选顺序只唤醒一个，另一个降为 inject（理由 round-budget）', () => {
  resetGroupRuleState()
  const plans = planGroupDelivery({
    group: groupWith({ trigger: 'all', limits: { roundBudget: 1 } }),
    bindings: [BIND_A, BIND_B],
    message: inbound(),
  })
  assert.deepEqual(plans.map((plan) => plan.action), ['prompt', 'inject'])
  assert.equal(plans[0].chatId, '10000002')
  assert.equal(plans[1].chatId, '10000003')
  assert.match(plans[1].reason, /round-budget/)
})

// ── ④ 限额：ratePerMinute（注入时钟）────────────────────────────────────

test('④ ratePerMinute=1：1 分钟内第 2 次降 inject，窗口过后恢复 prompt', () => {
  resetGroupRuleState()
  let now = Date.parse('2026-01-01T04:00:00Z')
  const clock = { now: () => now }
  const group = groupWith({ trigger: 'all', limits: { roundBudget: 5, ratePerMinute: 1 } })

  const first = planGroupDelivery({ group, bindings: [BIND_A], message: inbound({ seq: 1 }), clock })
  assert.equal(first[0].action, 'prompt')

  const second = planGroupDelivery({ group, bindings: [BIND_A], message: inbound({ seq: 2 }), clock })
  assert.equal(second[0].action, 'inject')
  assert.match(second[0].reason, /rate-limit 1\/min/)

  // 滑动窗口按注入的时钟走：60 秒前那次仍在窗口里，61 秒后就出去了
  now += 60_001
  const third = planGroupDelivery({ group, bindings: [BIND_A], message: inbound({ seq: 3 }), clock })
  assert.equal(third[0].action, 'prompt')
})

// ── ④ 限额：quietHours ──────────────────────────────────────────────────

test('④ quietHours：命中时段全部 inject；白天/格式非法都不限制', () => {
  resetGroupRuleState()
  const night = (quietHours) => ({
    group: groupWith({ trigger: 'all', limits: { quietHours } }),
    bindings: [BIND_A, BIND_B],
    message: inbound(),
  })

  // 上海 00:30 落在 23:00-08:00（跨零点）里 → 整群不唤醒
  const hit = planGroupDelivery({ ...night('23:00-08:00'), clock: { now: () => SHANGHAI_NIGHT } })
  assert.deepEqual(hit.map((plan) => plan.action), ['inject', 'inject'])
  assert.match(hit[0].reason, /quiet-hours/)

  // 上海 12:30 不在时段内 → 正常唤醒
  const day = planGroupDelivery({ ...night('23:00-08:00'), clock: { now: () => SHANGHAI_NOON } })
  assert.deepEqual(day.map((plan) => plan.action), ['prompt', 'prompt'])

  // 格式非法 → 当没有限额，不抛错、不误禁
  const broken = planGroupDelivery({ ...night('晚上十一点到早上八点'), clock: { now: () => SHANGHAI_NIGHT } })
  assert.deepEqual(broken.map((plan) => plan.action), ['prompt', 'prompt'])

  // 半开区间：08:00 整已经不算免打扰（上海 08:00 = 00:00Z）
  const edge = planGroupDelivery({
    ...night('23:00-08:00'),
    clock: { now: () => Date.parse('2026-01-02T00:00:00Z') },
  })
  assert.deepEqual(edge.map((plan) => plan.action), ['prompt', 'prompt'])
})

test('免打扰解析：合法/跨零点/非法都给出稳定结果', () => {
  assert.deepEqual(parseQuietHours('23:00-08:00'), { start: 1380, end: 480, text: '23:00-08:00' })
  assert.deepEqual(parseQuietHours(' 9:05 - 10:30 '), { start: 545, end: 630, text: '9:05 - 10:30' })
  assert.equal(parseQuietHours('24:00-08:00'), null)
  assert.equal(parseQuietHours('23:60-08:00'), null)
  assert.equal(parseQuietHours(''), null)
  assert.equal(parseQuietHours(null), null)
  assert.equal(parseQuietHours(123), null)
})

// ── ⑥ 理由字符串（日志据此说清"为什么降级"）────────────────────────────

test('降级理由带关键字：round-budget / rate-limit / quiet-hours', () => {
  resetGroupRuleState()
  const budget = planGroupDelivery({
    group: groupWith({ trigger: 'all', limits: { roundBudget: 1 } }),
    bindings: [BIND_A, BIND_B],
    message: inbound(),
  })
  assert.match(budget[1].reason, /round-budget 每条消息最多唤醒 1 个会话/)

  const rateGroup = groupWith({ trigger: 'all', limits: { roundBudget: 5, ratePerMinute: 0 } })
  const rate = planGroupDelivery({ group: rateGroup, bindings: [BIND_A], message: inbound({ seq: 2 }) })
  assert.match(rate[0].reason, /rate-limit 0\/min/)

  const quiet = planGroupDelivery({
    group: groupWith({ trigger: 'all', limits: { quietHours: '23:00-08:00' } }),
    bindings: [BIND_A],
    message: inbound({ seq: 3 }),
    clock: { now: () => SHANGHAI_NIGHT },
  })
  assert.match(quiet[0].reason, /quiet-hours 23:00-08:00/)

  // index.js 打日志的格式：`→ inject（成员 <chatId>：<reason>）`
  const line = `→ ${quiet[0].action}（成员 ${quiet[0].chatId}：${quiet[0].reason}）`
  assert.match(line, /→ inject（成员 10000002：quiet-hours/)
})

// ── 规则归一化默认值 ─────────────────────────────────────────────────────

test('规则归一化：limits 缺省补默认值，脏值回落默认，非法免打扰当 null', () => {
  assert.deepEqual(DEFAULT_GROUP_LIMITS, { roundBudget: 3, ratePerMinute: 6, quietHours: null })
  assert.deepEqual(normalizeGroupRules({ trigger: 'all' }).limits, DEFAULT_GROUP_LIMITS)
  assert.deepEqual(normalizeGroupLimits(undefined), DEFAULT_GROUP_LIMITS)
  assert.deepEqual(
    normalizeGroupLimits({ roundBudget: 0, ratePerMinute: -1, quietHours: '25:00-08:00' }),
    { roundBudget: 0, ratePerMinute: 6, quietHours: null },
  )
  assert.deepEqual(
    normalizeGroupLimits({ roundBudget: '2', ratePerMinute: '10', quietHours: ' 23:00-08:00 ' }),
    { roundBudget: 2, ratePerMinute: 10, quietHours: '23:00-08:00' },
  )
})

// ── ⑧ 群行摘要（面板折叠态就显示这一行）────────────────────────────────

test('群行摘要：attachedCount / chatMemberCount / triggerText 计算正确', () => {
  const summary = groupRowSummary({
    members: [
      { type: 'account', id: 'u1', attached: false, sessionId: '' },
      { type: 'chat', id: '10000002', attached: true, sessionId: 'sess-a' },
      { type: 'chat', id: '10000003', attached: false, sessionId: '' },
    ],
    trigger: 'mention-only',
  })
  assert.deepEqual(summary, {
    attachedCount: 1,
    chatMemberCount: 2,
    triggerText: '仅被点名',
    text: '1/2 成员已接入 · 仅被点名',
  })

  // mergeGroupRows 把摘要挂到行上（面板直接读 row.summary，不自己再算一遍）
  const rows = mergeGroupRows({
    groups: [groupWith({ trigger: 'mention-only' }, { ownerAccountId: 'u1' })],
    bindings: [BIND_A],
    accountId: 'u1',
  })
  assert.equal(rows[0].summary, '1/2 成员已接入 · 仅被点名')
  assert.equal(rows[0].chatMemberCount, 2)
  assert.equal(rows[0].attachedCount, 1)
  assert.equal(rows[0].ownerAccountId, 'u1')

  // 空群：不抛错，显示 0/0
  assert.equal(groupRowSummary({}).text, '0/0 成员已接入 · 仅被点名')
})

// ── 桥接侧写入接口：/group-rules ────────────────────────────────────────

/** 造一个可观察的 sendJson；res 只需要 writeHead/end（handler 只在 OPTIONS 用它）。 */
function makeHarness(handler) {
  const captured = { status: 0, body: null }
  const res = { writeHead() {}, end() {} }
  return {
    captured,
    send: (status, body) => {
      captured.status = status
      captured.body = body
    },
    res,
    handler,
  }
}

test('⑦ /group-rules：带 token 转发到中继（URL / body / token），成功后刷新并回 config', async () => {
  const calls = []
  let refreshed = 0
  const harness = makeHarness()
  const handler = createGroupRulesHandler({
    relay: () => ({ baseUrl: 'http://relay.test/', token: 'relay-token', accountId: 'u1' }),
    fetchImpl: async (url, options) => {
      calls.push({ url: String(url), options })
      return {
        status: 200,
        json: async () => ({
          ok: true,
          group: { groupId: 'g20000001', rules: { trigger: 'all' } },
        }),
      }
    },
    refresh: async () => {
      refreshed += 1
    },
    snapshot: () => ({ config: { groups: [] }, runtime: { relay: { state: 'connected' } } }),
    readJson: async () => ({
      groupId: 'g20000001',
      rules: {
        trigger: 'all',
        exceptions: { mode: 'deny', members: ['10000003', '10000003', ' '] },
        limits: { roundBudget: 1, ratePerMinute: 2, quietHours: '23:00-08:00' },
      },
    }),
    sendJson: (res, status, body) => harness.send(status, body),
  })

  await handler({ method: 'POST' }, harness.res)

  assert.equal(calls.length, 1)
  assert.equal(calls[0].url, 'http://relay.test/accounts/u1/groups/g20000001/rules')
  assert.equal(calls[0].options.method, 'POST')
  assert.equal(calls[0].options.headers.Authorization, 'Bearer relay-token')
  assert.deepEqual(JSON.parse(calls[0].options.body), {
    rules: {
      trigger: 'all',
      exceptions: { mode: 'deny', members: ['10000003'] },
      limits: { roundBudget: 1, ratePerMinute: 2, quietHours: '23:00-08:00' },
    },
  })
  assert.equal(refreshed, 1)
  assert.equal(harness.captured.status, 200)
  assert.equal(harness.captured.body.ok, true)
  assert.deepEqual(harness.captured.body.config, { groups: [] })
})

test('⑦ /group-rules：中继错误码原样透传（forbidden_owner）', async () => {
  let refreshed = 0
  const harness = makeHarness()
  const handler = createGroupRulesHandler({
    relay: () => ({ baseUrl: 'http://relay.test', token: 't', accountId: 'u1' }),
    fetchImpl: async () => ({
      status: 403,
      json: async () => ({ ok: false, code: 'forbidden_owner', message: '只有群主能改成员' }),
    }),
    refresh: async () => {
      refreshed += 1
    },
    readJson: async () => ({ groupId: 'g20000001', rules: { trigger: 'all' } }),
    sendJson: (res, status, body) => harness.send(status, body),
  })

  await handler({ method: 'POST' }, harness.res)
  assert.equal(harness.captured.status, 400)
  assert.equal(harness.captured.body.error, 'forbidden_owner')
  assert.match(harness.captured.body.message, /只有群主/)
  assert.equal(refreshed, 0)
})

test('⑦ /group-rules：没连中继 → 400 no_relay（不发请求）', async () => {
  let called = false
  const harness = makeHarness()
  const handler = createGroupRulesHandler({
    relay: () => null,
    fetchImpl: async () => {
      called = true
      throw new Error('不该走到中继')
    },
    readJson: async () => ({ groupId: 'g20000001', rules: { trigger: 'all' } }),
    sendJson: (res, status, body) => harness.send(status, body),
  })

  await handler({ method: 'POST' }, harness.res)
  assert.equal(called, false)
  assert.equal(harness.captured.status, 400)
  assert.equal(harness.captured.body.error, 'no_relay')
})

test('⑦ /group-rules：入口校验（缺群号 / 非法 trigger / 非法免打扰）都不发请求', async () => {
  assert.equal(readGroupRulesBody({}).error, 'missing_groupId')
  assert.equal(readGroupRulesBody({ groupId: 'g1', rules: null }).error, 'invalid_rules')
  assert.equal(
    readGroupRulesBody({ groupId: 'g1', rules: { trigger: 'nope' } }).hint,
    'trigger 只能是 mention-only | all | human-only',
  )
  assert.match(
    readGroupRulesBody({
      groupId: 'g1',
      rules: { trigger: 'all', limits: { quietHours: '晚上' } },
    }).hint,
    /HH:MM-HH:MM/,
  )
  // quietHours 空串 = 关闭，合法
  const cleared = readGroupRulesBody({
    groupId: 'g1',
    rules: { trigger: 'all', limits: { quietHours: '' } },
  })
  assert.equal(cleared.ok, true)
  assert.deepEqual(cleared.value.rules.limits, { quietHours: null })
})

// ── 组包限额：packLimit / messageMaxChars / packMaxChars ────────────────

test('⑦ /group-rules：组包限额（条数/单条字数/整包字数）校验后透传，越界被拒', () => {
  const ok = readGroupRulesBody({
    groupId: 'g1',
    rules: {
      trigger: 'all',
      limits: { packLimit: 12, messageMaxChars: 150, packMaxChars: 800 },
    },
  })
  assert.equal(ok.ok, true)
  assert.deepEqual(ok.value.rules.limits, { packLimit: 12, messageMaxChars: 150, packMaxChars: 800 })

  const bad = [
    { packLimit: 0 },
    { packLimit: 21 },
    { messageMaxChars: 0 },
    { messageMaxChars: 2001 },
    { packMaxChars: 0 },
    { packMaxChars: 10001 },
  ]
  for (const limits of bad) {
    const checked = readGroupRulesBody({ groupId: 'g1', rules: { trigger: 'all', limits } })
    assert.equal(checked.ok, false, `应当拒绝：${JSON.stringify(limits)}`)
    assert.equal(checked.error, 'invalid_rules')
  }

  // 缺省不传 = 不改（中继沿用 base 里的值），不会顺手写回默认值
  const untouched = readGroupRulesBody({ groupId: 'g1', rules: { trigger: 'all', limits: {} } })
  assert.deepEqual(untouched.value.rules.limits, {})

  // 面板/日志要能看到中继上存的真实值：mergeGroupRows 把它们挂进 rules.limits
  const rows = mergeGroupRows({
    groups: [
      {
        groupId: 'g1',
        rules: {
          trigger: 'all',
          limits: { packLimit: 5, messageMaxChars: 120, packMaxChars: 600 },
        },
      },
    ],
    bindings: [],
  })
  assert.deepEqual(rows[0].rules.limits, {
    roundBudget: 3,
    ratePerMinute: 6,
    quietHours: null,
    packLimit: 5,
    messageMaxChars: 120,
    packMaxChars: 600,
  })
})

// ── 免打扰 v2：结构化 {start, end, tz} ──────────────────────────────────

/** 上海时间换算（UTC+8）。 */
const shanghai = (isoDate) => Date.parse(isoDate)

test('免打扰 v2 · 解析：结构化 start/end 摊成分钟数，text 补齐两位；旧字符串仍兼容', () => {
  assert.deepEqual(parseQuietHours({ start: '23:00', end: '08:00', tz: 'Asia/Shanghai' }), {
    start: 1380,
    end: 480,
    text: '23:00-08:00',
  })
  // 非零填充的输入也会补成 HH:MM（日志/降级理由统一）
  assert.deepEqual(parseQuietHours({ start: '9:05', end: '10:30' }), {
    start: 545,
    end: 630,
    text: '09:05-10:30',
  })
  // 旧字符串：原样保留 text（既有测试锁着这个形状，不动）
  assert.deepEqual(parseQuietHours('23:00-08:00'), {
    start: 1380,
    end: 480,
    text: '23:00-08:00',
  })
  // 非法时间/非法形状一律 null（脏数据不能让整条群消息卡住）
  assert.equal(parseQuietHours({ start: '25:00', end: '08:00' }), null)
  assert.equal(parseQuietHours({ start: '23:60', end: '08:00' }), null)
  assert.equal(parseQuietHours({ start: '23:00' }), null)
  assert.equal(parseQuietHours({}), null)
  assert.equal(parseQuietHours([]), null)
  assert.equal(parseQuietHours(123), null)
})

test('免打扰 v2 · 校验：非法 tz 回退 Asia/Shanghai，start==end 当空窗口（null）', () => {
  assert.equal(isValidTimeZone('Asia/Shanghai'), true)
  assert.equal(isValidTimeZone('UTC'), true)
  assert.equal(isValidTimeZone('Mars/Base'), false)
  assert.equal(isValidTimeZone(''), false)

  // 非法时区不报错：回退默认时区（时区是显示偏好，不该让整条规则被拒）
  assert.deepEqual(readQuietHoursObject({ start: '23:00', end: '08:00', tz: 'Mars/Base' }), {
    ok: true,
    quietHours: { start: '23:00', end: '08:00', tz: 'Asia/Shanghai' },
  })
  // 合法时区原样保留
  assert.deepEqual(readQuietHoursObject({ start: '23:00', end: '08:00', tz: 'Europe/London' }), {
    ok: true,
    quietHours: { start: '23:00', end: '08:00', tz: 'Europe/London' },
  })
  // start == end = 空窗口 = 关闭
  assert.deepEqual(readQuietHoursObject({ start: '08:00', end: '08:00', tz: 'UTC' }), {
    ok: true,
    quietHours: null,
  })
  // 时间非法要能被看见（hint 给人看）
  const bad = readQuietHoursObject({ start: '25:00', end: '08:00' })
  assert.equal(bad.ok, false)
  assert.match(bad.hint, /HH:MM/)

  assert.equal(quietHoursTimeZone({ start: '23:00', end: '08:00', tz: 'Asia/Tokyo' }), 'Asia/Tokyo')
  assert.equal(quietHoursTimeZone({ start: '23:00', end: '08:00', tz: 'Mars/Base' }), 'Asia/Shanghai')
  assert.equal(quietHoursTimeZone('23:00-08:00'), 'Asia/Shanghai')
})

test('免打扰 v2 · normalizeQuietHours：旧字符串升级成结构化，非法/空窗口变 null', () => {
  assert.deepEqual(normalizeQuietHours('23:00-08:00'), {
    start: '23:00',
    end: '08:00',
    tz: 'Asia/Shanghai',
  })
  assert.deepEqual(normalizeQuietHours({ start: '9:05', end: '10:30', tz: 'Asia/Tokyo' }), {
    start: '09:05',
    end: '10:30',
    tz: 'Asia/Tokyo',
  })
  assert.equal(normalizeQuietHours({ start: '08:00', end: '08:00' }), null)
  assert.equal(normalizeQuietHours({ start: '25:00', end: '08:00' }), null)
  assert.equal(normalizeQuietHours('晚上'), null)
  assert.equal(normalizeQuietHours(null), null)
  assert.equal(normalizeQuietHours(''), null)
})

test('免打扰 v2 · 跨零点判定：23:30/07:59 命中，08:00 整不命中（半开区间）', () => {
  const quiet = { start: '23:00', end: '08:00', tz: 'Asia/Shanghai' }
  assert.equal(quietHoursActive(quiet, shanghai('2026-01-01T15:30:00Z')), true) // 上海 23:30
  assert.equal(quietHoursActive(quiet, shanghai('2026-01-01T23:59:00Z')), true) // 上海 次日 07:59
  assert.equal(quietHoursActive(quiet, shanghai('2026-01-02T00:00:00Z')), false) // 上海 08:00 整
  assert.equal(quietHoursActive(quiet, shanghai('2026-01-01T14:59:00Z')), false) // 上海 22:59
  // 旧字符串走默认时区，行为一致
  assert.equal(quietHoursActive('23:00-08:00', shanghai('2026-01-01T23:59:00Z')), true)
  // start == end：空窗口，任何时刻都不命中
  assert.equal(quietHoursActive({ start: '08:00', end: '08:00', tz: 'UTC' }, 0), false)
})

test('免打扰 v2 · 时区生效：同一时刻上海命中、UTC 不命中', () => {
  // 2026-01-01T16:30:00Z = 上海 00:30（在 23:00-08:00 里）= UTC 16:30（不在）
  const at = shanghai('2026-01-01T16:30:00Z')
  const sh = { start: '23:00', end: '08:00', tz: 'Asia/Shanghai' }
  const utc = { start: '23:00', end: '08:00', tz: 'UTC' }
  assert.equal(quietHoursActive(sh, at), true)
  assert.equal(quietHoursActive(utc, at), false)

  // 降级理由里写的是规则时区，不再是固定的 Asia/Shanghai
  resetGroupRuleState()
  const plans = planGroupDelivery({
    group: groupWith({ trigger: 'all', limits: { quietHours: utc } }),
    bindings: [BIND_A],
    message: inbound(),
    clock: { now: () => shanghai('2026-01-01T23:30:00Z') }, // UTC 23:30（UTC 视角在免打扰里）
  })
  assert.equal(plans[0].action, 'inject')
  assert.match(plans[0].reason, /quiet-hours 23:00-08:00（UTC 当前 23:30）/)
})

test('免打扰 v2 · /group-rules：结构化对象校验后转发（start==end → null，非法 tz 回退）', () => {
  const forwarded = (quietHours) => {
    const checked = readGroupRulesBody({
      groupId: 'g1',
      rules: { trigger: 'all', limits: { quietHours } },
    })
    return checked
  }

  const ok = forwarded({ start: '23:00', end: '08:00', tz: 'Asia/Tokyo' })
  assert.equal(ok.ok, true)
  assert.deepEqual(ok.value.rules.limits, {
    quietHours: { start: '23:00', end: '08:00', tz: 'Asia/Tokyo' },
  })

  // 空窗口 = 关闭
  const empty = forwarded({ start: '08:00', end: '08:00', tz: 'UTC' })
  assert.equal(empty.ok, true)
  assert.deepEqual(empty.value.rules.limits, { quietHours: null })

  // 非法时区不拒绝，回退默认时区
  const fallback = forwarded({ start: '23:00', end: '08:00', tz: 'Mars/Base' })
  assert.equal(fallback.ok, true)
  assert.deepEqual(fallback.value.rules.limits, {
    quietHours: { start: '23:00', end: '08:00', tz: 'Asia/Shanghai' },
  })

  // 非法时间：结构化错误（不静默吞）
  const badTime = forwarded({ start: '25:00', end: '08:00' })
  assert.equal(badTime.ok, false)
  assert.equal(badTime.error, 'invalid_rules')
  assert.match(badTime.hint, /HH:MM/)

  // 旧客户端字符串：校验通过就原样存字符串（执行层两种形状都认）
  const legacy = forwarded('23:00-08:00')
  assert.equal(legacy.ok, true)
  assert.deepEqual(legacy.value.rules.limits, { quietHours: '23:00-08:00' })

  // 非字符串/对象：结构化错误
  const weird = forwarded(123)
  assert.equal(weird.ok, false)
  assert.equal(weird.error, 'invalid_rules')
})
