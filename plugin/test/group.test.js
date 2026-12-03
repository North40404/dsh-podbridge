// 群聊核心单测：**群 = 成员 chatId 的集合**（V2 重构后的模型）。
//
// 入站：group.members 里的 chat 成员 ∩ 本地 bindings → 候选会话 → 逐个套触发规则；
// 出站：sessionId 反查 bindings 的 chatId → 这个 chatId 就是群里的 senderChatId。
// 全部是纯函数 + mock fetch，不依赖真中继（协议 v2 §16 的契约）。
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { DEFAULTS, loadSettings, saveSettings, validatePatch } from '../src/config.js'
import { createRelayClient } from '../src/relay-client.js'
import {
  checkGroupMentions,
  describeGroupMembers,
  evaluateGroupTrigger,
  groupSendBody,
  groupsOfSession,
  isGroupMessage,
  mergeGroupRows,
  normalizeGroupRules,
  planGroupDelivery,
  readGroupMembersArgs,
  readGroupSayArgs,
  renderGroupInbound,
  resolveGroupToolAccess,
} from '../src/groups.js'

function tmpDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'podbridge-group-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  return dir
}

/** 三个臭皮匠：北方（人）+ 两个 agent。 */
const MEMBERS = [
  { type: 'account', accountId: 'u1', name: '北方' },
  { type: 'chat', chatId: '10000002', name: '写作鲸' },
  { type: 'chat', chatId: '10000003', name: '代码鲸' },
]

const GROUP = {
  groupId: 'g20000001',
  name: '三个臭皮匠',
  members: MEMBERS,
  rules: { trigger: 'mention-only' },
  unread: 2,
  lastSeq: 7,
}

/** 第二个群：成员不同。 */
const GROUP2 = {
  groupId: 'g20000002',
  name: '夜班',
  members: [
    { type: 'account', accountId: 'u1', name: '北方' },
    { type: 'chat', chatId: '10000004', name: '夜猫鲸' },
  ],
  rules: { trigger: 'all' },
}

const groupWith = (patch = {}) => ({ ...GROUP, ...patch })
const withTrigger = (trigger) => groupWith({ rules: { trigger } })

const HUMAN = { type: 'account', id: 'u1', name: '北方' }
const agentSender = (id, name = '代码鲸') => ({ type: 'agent', id, name })

/** 一条群消息（中继推送的形状：kind/chatId=群号/sender/mentions）。 */
const inbound = ({ seq = 3, text = '帮我看下这段', sender = HUMAN, mentions = [] } = {}) => ({
  kind: 'group',
  chatId: 'g20000001',
  seq,
  role: 'user',
  text,
  sender,
  mentions,
})

/** 本地配对表的行（chatId → sessionId 是桥接本地的映射）。 */
const BIND_A = { chatId: '10000002', sessionId: 'sess-a', label: '' }
const BIND_B = { chatId: '10000003', sessionId: 'sess-b', label: '' }

// ── /sync：群列表解析 + 成员接入状态 ────────────────────────────────────

test('群同步：/sync 带 groups 时解析成行，成员接入状态由 bindings 决定', async () => {
  const urls = []
  const client = createRelayClient({
    baseUrl: 'http://relay.test',
    token: 'tk',
    onFrame: () => {},
    log: () => {},
    fetchImpl: async (url) => {
      urls.push(String(url))
      return new Response(JSON.stringify({ ok: true, doc: { contacts: [], groups: [GROUP, GROUP2] } }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    },
  })

  const doc = await client.fetchSync()
  assert.equal(urls[0], 'http://relay.test/sync?since_rev=0')

  // 本机还没接入任何号：群照样有一行（attached=false），不该抛
  const rows = mergeGroupRows({ groups: doc.groups, bindings: [], accountId: 'u1' })
  assert.equal(rows.length, 2)

  const first = rows[0]
  assert.equal(first.groupId, 'g20000001')
  assert.equal(first.name, '三个臭皮匠')
  assert.deepEqual(first.members.map((member) => member.id), ['u1', '10000002', '10000003'])
  assert.equal(first.trigger, 'mention-only')
  assert.equal(first.triggerLabel, '仅被点名')
  assert.equal(first.attached, false)
  assert.deepEqual(first.sessionIds, [])
  assert.equal(first.lastSeq, 7)
})

test('群同步：成员接入后 attached/sessionId 跟着配对表走，两个群互不干扰', () => {
  const rows = mergeGroupRows({
    groups: [GROUP, GROUP2],
    bindings: [BIND_A, { chatId: '10000004', sessionId: 'sess-c', label: '' }],
    accountId: 'u1',
  })
  const first = rows[0]
  assert.equal(first.attached, true)
  assert.equal(first.attachedCount, 1)
  assert.deepEqual(first.sessionIds, ['sess-a'])
  const byId = new Map(first.members.map((member) => [member.id, member]))
  assert.equal(byId.get('10000002').attached, true)
  assert.equal(byId.get('10000002').sessionId, 'sess-a')
  assert.equal(byId.get('10000003').attached, false)
  assert.equal(byId.get('10000003').sessionId, '')
  // account 成员永远不"接入"（人通过 App 说话，桥接只负责 agent 侧）
  assert.equal(byId.get('u1').attached, false)

  assert.equal(rows[1].groupId, 'g20000002')
  assert.equal(rows[1].attached, true)
  assert.equal(rows[1].members.find((member) => member.id === '10000004').attached, true)
})

test('群同步：带别人 accountId 的 chat 成员被排除（跨账号留位）', () => {
  const rows = mergeGroupRows({
    groups: [{
      ...GROUP,
      members: [...MEMBERS, { type: 'chat', chatId: '10000009', name: '别人家的鲸', accountId: 'u2' }],
    }],
    bindings: [{ chatId: '10000009', sessionId: 'sess-x', label: '' }],
    accountId: 'u1',
  })
  assert.equal(rows[0].members.some((member) => member.id === '10000009'), false)
  assert.equal(rows[0].attached, false)
})

// ── 入站 ①：定位（成员 chatId ∩ bindings）──────────────────────────────

test('入站：一个成员已接入 + 点到它 → prompt 该会话', () => {
  const plans = planGroupDelivery({
    group: GROUP,
    bindings: [BIND_A],
    message: inbound({ mentions: ['10000002'] }),
  })
  assert.equal(plans.length, 1)
  assert.equal(plans[0].sessionId, 'sess-a')
  assert.equal(plans[0].chatId, '10000002')
  assert.equal(plans[0].action, 'prompt')
  assert.match(plans[0].reason, /mention-only 命中/)
  assert.equal(plans[0].mentioned, true)
})

test('入站：没有任何成员接入 → 空计划（忽略，不报错）', () => {
  const plans = planGroupDelivery({ group: GROUP, bindings: [], message: inbound({ mentions: ['10000002'] }) })
  assert.deepEqual(plans, [])
  // 只有 account 成员"接入"也不算：人不是会话
  const onlyAccount = planGroupDelivery({
    group: GROUP,
    bindings: [{ chatId: 'u1', sessionId: 'sess-human', label: '' }],
    message: inbound({ mentions: ['u1'] }),
  })
  assert.deepEqual(onlyAccount, [])
})

test('入站：mention 到未接入的成员 → 不产生候选，已接入的那个只 inject', () => {
  // 点名的是 B（没接会话）：A 是唯一候选，但它没被点名 → 只进上下文
  const plans = planGroupDelivery({
    group: GROUP,
    bindings: [BIND_A],
    message: inbound({ mentions: ['10000003'] }),
  })
  assert.equal(plans.length, 1)
  assert.equal(plans[0].sessionId, 'sess-a')
  assert.equal(plans[0].action, 'inject')
  assert.match(plans[0].reason, /mention-only 未命中/)
})

// ── 入站 ②：规则（每个候选独立判定）───────────────────────────────────

test('入站：两个成员都接入 + mention-only + 只点名 A → A prompt，B inject', () => {
  const plans = planGroupDelivery({
    group: GROUP,
    bindings: [BIND_A, BIND_B],
    message: inbound({ mentions: ['10000002'] }),
  })
  const bySession = new Map(plans.map((plan) => [plan.sessionId, plan]))
  assert.equal(bySession.size, 2)
  assert.equal(bySession.get('sess-a').action, 'prompt')
  assert.equal(bySession.get('sess-a').chatId, '10000002')
  assert.equal(bySession.get('sess-b').action, 'inject')
  assert.equal(bySession.get('sess-b').chatId, '10000003')
})

test('入站：trigger=all → 两个都 prompt', () => {
  const plans = planGroupDelivery({
    group: withTrigger('all'),
    bindings: [BIND_A, BIND_B],
    message: inbound({ mentions: [] }),
  })
  assert.equal(plans.length, 2)
  assert.deepEqual(plans.map((plan) => plan.action), ['prompt', 'prompt'])
  assert.deepEqual(plans.map((plan) => plan.sessionId), ['sess-a', 'sess-b'])
})

test('入站：human-only + sender=agent → 都 ignore；人发言才 prompt', () => {
  const group = withTrigger('human-only')
  const bindings = [BIND_A, BIND_B]
  // 10000004 是群里另一个 agent（不是本机的号），两个会话都拒绝
  const fromAgent = planGroupDelivery({
    group: groupWith({
      rules: { trigger: 'human-only' },
      members: [...MEMBERS, { type: 'chat', chatId: '10000004', name: '别群鲸' }],
    }),
    bindings,
    message: inbound({ sender: agentSender('10000004', '别群鲸') }),
  })
  assert.equal(fromAgent.length, 2)
  assert.deepEqual(fromAgent.map((plan) => plan.action), ['ignore', 'ignore'])
  assert.match(fromAgent[0].reason, /human-only/)

  const fromHuman = planGroupDelivery({ group, bindings, message: inbound({ sender: HUMAN }) })
  assert.deepEqual(fromHuman.map((plan) => plan.action), ['prompt', 'prompt'])
  assert.match(fromHuman[0].reason, /human-only/)
})

test('入站：别的 agent 发言 + all → 只 inject（防自激红线）', () => {
  const plans = planGroupDelivery({
    group: withTrigger('all'),
    bindings: [BIND_A],
    message: inbound({ sender: agentSender('10000003'), mentions: ['10000002'] }),
  })
  assert.equal(plans.length, 1)
  assert.equal(plans[0].action, 'inject')
  assert.match(plans[0].reason, /agent 发言不唤醒/)
})

test('入站：agentWakeMode=mention → 只有被 @ 才唤醒', () => {
  const group = withTrigger('all')
  group.rules.agentWakeMode = 'mention'

  const hit = planGroupDelivery({
    group,
    bindings: [BIND_A],
    message: inbound({ sender: agentSender('10000003'), mentions: ['10000002'] }),
  })
  assert.equal(hit[0].action, 'prompt')
  assert.match(hit[0].reason, /点名/)

  const miss = planGroupDelivery({
    group,
    bindings: [BIND_A],
    message: inbound({ sender: agentSender('10000003'), mentions: [] }),
  })
  assert.equal(miss[0].action, 'inject')
})

test('入站：agentWakeMode=any → 任意 agent 消息都唤醒', () => {
  const group = withTrigger('all')
  group.rules.agentWakeMode = 'any'
  const plans = planGroupDelivery({
    group,
    bindings: [BIND_A],
    message: inbound({ sender: agentSender('10000003'), mentions: [] }),
  })
  assert.equal(plans[0].action, 'prompt')
  assert.match(plans[0].reason, /任意消息/)
})

test('入站：自己发的（sender.id=本会话的 chatId）→ 整条跳过', () => {
  // 中继会把我们发出去的群消息广播回来，不拦就是自激
  const plans = planGroupDelivery({
    group: withTrigger('all'),
    bindings: [BIND_A],
    message: inbound({ sender: agentSender('10000002'), mentions: ['10000002'] }),
  })
  assert.deepEqual(plans, [])

  // 同一个会话的兄弟号发的也算自己（多设备）
  const siblingGroup = groupWith({
    members: [
      { type: 'account', accountId: 'u1', name: '北方' },
      { type: 'chat', chatId: '10000002', name: '写作鲸' },
      { type: 'chat', chatId: '10000007', name: '写作鲸2' },
    ],
  })
  const sibling = planGroupDelivery({
    group: siblingGroup,
    bindings: [BIND_A, { chatId: '10000007', sessionId: 'sess-a', label: '' }],
    message: inbound({ sender: agentSender('10000007') }),
  })
  assert.deepEqual(sibling, [])
})

test('入站：同一会话的两个 chatId 都在群里 → 只投一次，判定取最强', () => {
  const group = groupWith({
    members: [
      { type: 'account', accountId: 'u1', name: '北方' },
      { type: 'chat', chatId: '10000002', name: '写作鲸' },
      { type: 'chat', chatId: '10000007', name: '写作鲸2' },
    ],
  })
  const bindings = [BIND_A, { chatId: '10000007', sessionId: 'sess-a', label: '' }]
  // 只点名了 10000007：不能被"先遍历到 10000002 的 inject"吃掉
  const plans = planGroupDelivery({ group, bindings, message: inbound({ mentions: ['10000007'] }) })
  assert.equal(plans.length, 1)
  assert.equal(plans[0].sessionId, 'sess-a')
  assert.equal(plans[0].action, 'prompt')
  assert.equal(plans[0].chatId, '10000007')
})

// ── 出站：sessionId → chatId 反查 ───────────────────────────────────────

test('出站：senderChatId 来自 bindings 反查（会话 → 它在群里的 chatId）', () => {
  const groups = mergeGroupRows({ groups: [GROUP, GROUP2], bindings: [BIND_A, BIND_B], accountId: 'u1' })
  const targets = groupsOfSession({ groups, bindings: [BIND_A, BIND_B], sessionId: 'sess-b' })
  assert.deepEqual(targets, [{ groupId: 'g20000001', name: '三个臭皮匠', senderChatId: '10000003' }])

  // 会话没接入 / 接的号不在任何群里 → 没有可发的地方
  assert.deepEqual(groupsOfSession({ groups, bindings: [BIND_A, BIND_B], sessionId: 'sess-x' }), [])
  assert.deepEqual(
    groupsOfSession({
      groups,
      bindings: [{ chatId: '10000099', sessionId: 'sess-y', label: '' }],
      sessionId: 'sess-y',
    }),
    [],
  )
})

test('出站：群消息体带 kind=group / chatId=群号 / senderChatId', () => {
  const body = groupSendBody({
    groupId: 'g20000001',
    senderChatId: '10000002',
    text: '收到，我看下',
    mentions: ['10000003'],
  })
  assert.deepEqual(body, {
    kind: 'group',
    chatId: 'g20000001',
    senderChatId: '10000002',
    text: '收到，我看下',
    mentions: ['10000003'],
  })
  // mentions 为空时不带这个字段（中继按"没有 @"处理）
  const noMentions = groupSendBody({ groupId: 'g20000001', senderChatId: '10000002', text: '在' })
  assert.equal('mentions' in noMentions, false)
})

test('出站：经 /send 发出的 body 含 senderChatId（mock fetch）', async () => {
  const captured = []
  const client = createRelayClient({
    baseUrl: 'http://relay.test',
    token: 'tk',
    onFrame: () => {},
    log: () => {},
    fetchImpl: async (url, options) => {
      captured.push({ url: String(url), body: JSON.parse(options.body) })
      return new Response(JSON.stringify({ ok: true, seq: 12 }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    },
  })

  const groups = mergeGroupRows({ groups: [GROUP], bindings: [BIND_A], accountId: 'u1' })
  const [target] = groupsOfSession({ groups, bindings: [BIND_A], sessionId: 'sess-a' })
  const result = await client.send(
    groupSendBody({ groupId: target.groupId, senderChatId: target.senderChatId, text: '收到' }),
  )
  assert.equal(result.seq, 12)
  assert.equal(captured[0].url, 'http://relay.test/send')
  assert.equal(captured[0].body.kind, 'group')
  assert.equal(captured[0].body.chatId, 'g20000001')
  assert.equal(captured[0].body.senderChatId, '10000002')
  assert.equal(captured[0].body.text, '收到')
})

// ── 工具：访问控制 / 成员列表 / 参数校验 ────────────────────────────────

test('group_say：非成员会话调用 → not_member（本会话的号不在群里）', () => {
  const groups = mergeGroupRows({
    groups: [GROUP],
    bindings: [{ chatId: '10000099', sessionId: 'sess-x', label: '' }],
    accountId: 'u1',
  })
  const denied = resolveGroupToolAccess({
    groups,
    bindings: [{ chatId: '10000099', sessionId: 'sess-x', label: '' }],
    sessionId: 'sess-x',
    groupId: 'g20000001',
  })
  assert.equal(denied.ok, false)
  assert.equal(denied.error.code, 'not_member')
  assert.match(denied.error.message, /三个臭皮匠/)
  assert.match(denied.error.hint, /写作鲸/)

  // 号接上了会话，但它不是这个群的成员（10000004 只在「夜班」里）
  const otherGroup = mergeGroupRows({
    groups: [GROUP, GROUP2],
    bindings: [{ chatId: '10000004', sessionId: 'sess-y', label: '' }],
    accountId: 'u1',
  })
  const borrowed = resolveGroupToolAccess({
    groups: otherGroup,
    bindings: [{ chatId: '10000004', sessionId: 'sess-y', label: '' }],
    sessionId: 'sess-y',
    groupId: 'g20000001',
  })
  assert.equal(borrowed.ok, false)
  assert.equal(borrowed.error.code, 'not_member')
})

test('group_say：会话没接号 / 未知群都给出结构化拒绝', () => {
  const groups = mergeGroupRows({ groups: [GROUP], bindings: [BIND_A], accountId: 'u1' })

  // 没接号的会话：同样是"在群里没有说话的身份" → not_member（hint 指到配对表）
  const noBinding = resolveGroupToolAccess({ groups, bindings: [], sessionId: 'sess-a', groupId: 'g20000001' })
  assert.equal(noBinding.ok, false)
  assert.equal(noBinding.error.code, 'not_member')
  assert.match(noBinding.error.hint, /配对/)

  const noSession = resolveGroupToolAccess({ groups, bindings: [BIND_A], sessionId: '', groupId: 'g20000001' })
  assert.equal(noSession.ok, false)
  assert.equal(noSession.error.code, 'no_session')

  const unknown = resolveGroupToolAccess({ groups, bindings: [BIND_A], sessionId: 'sess-a', groupId: 'g20000009' })
  assert.equal(unknown.ok, false)
  assert.equal(unknown.error.code, 'unknown_group')

  const allowed = resolveGroupToolAccess({ groups, bindings: [BIND_A], sessionId: 'sess-a', groupId: 'g20000001' })
  assert.equal(allowed.ok, true)
  assert.equal(allowed.senderChatId, '10000002')
  assert.equal(allowed.group.name, '三个臭皮匠')
})

test('group_members：attached 标记 = 本机是否已把这个号接到会话', () => {
  const members = describeGroupMembers({ group: GROUP, bindings: [BIND_A] })
  assert.deepEqual(members, [
    { id: 'u1', type: 'account', name: '北方', attached: false, sessionId: '' },
    { id: '10000002', type: 'chat', name: '写作鲸', attached: true, sessionId: 'sess-a' },
    { id: '10000003', type: 'chat', name: '代码鲸', attached: false, sessionId: '' },
  ])
  // 工具只回这四个字段（多给的 sessionId 不下发）
  const toolRows = members.map((member) => ({
    id: member.id,
    type: member.type,
    name: member.name,
    attached: member.attached,
  }))
  assert.deepEqual(toolRows[1], { id: '10000002', type: 'chat', name: '写作鲸', attached: true })
})

test('group_say / group_members 参数校验：结构化错误而不是抛异常', () => {
  const missingGroup = readGroupSayArgs({ text: 'hi' })
  assert.equal(missingGroup.ok, false)
  assert.equal(missingGroup.error.code, 'missing_groupId')
  assert.match(missingGroup.error.hint, /g20000001/)

  const missingText = readGroupSayArgs({ groupId: 'g20000001', text: '   ' })
  assert.equal(missingText.ok, false)
  assert.equal(missingText.error.code, 'missing_text')

  const badMentions = readGroupSayArgs({ groupId: 'g20000001', text: 'hi', mentions: '10000002' })
  assert.equal(badMentions.ok, false)
  assert.equal(badMentions.error.code, 'mentions_not_array')

  const okSay = readGroupSayArgs({ groupId: 'g20000001', text: 'hi', mentions: ['10000002', '  '] })
  assert.equal(okSay.ok, true)
  assert.deepEqual(okSay.value.mentions, ['10000002'])

  const okMembers = readGroupMembersArgs({ groupId: 'g20000001' })
  assert.equal(okMembers.ok, true)
  assert.equal(okMembers.value.groupId, 'g20000001')
  assert.equal(readGroupMembersArgs({}).error.code, 'missing_groupId')
})

test('工具：mentions 只能是群成员（结构化 @，不解析正文）', () => {
  const members = describeGroupMembers({ group: GROUP, bindings: [] })
  assert.equal(checkGroupMentions(members, ['10000002']).ok, true)
  const bad = checkGroupMentions(members, ['10000002', '99999999'])
  assert.equal(bad.ok, false)
  assert.equal(bad.error.code, 'unknown_mention')
  assert.match(bad.error.message, /99999999/)
})

// ── 配置：旧 groupBindings 读出即忽略，保存后消失 ───────────────────────

test('配置：默认值里没有 groupBindings', () => {
  assert.equal('groupBindings' in DEFAULTS, false)
})

test('配置：旧文件里的 groupBindings 能读、不报错、不再保留；保存后从磁盘消失', (t) => {
  const dir = tmpDir(t)
  const file = path.join(dir, 'settings.json')
  // 旧版本落盘的形状
  fs.writeFileSync(file, JSON.stringify({
    ...DEFAULTS,
    enabled: true,
    bindings: [BIND_A],
    groupBindings: [{ groupId: 'g20000001', sessionId: 'sess-a', identityChatId: '10000002' }],
  }))

  const warnings = []
  const loaded = loadSettings(file, (level, message) => warnings.push(message))
  assert.deepEqual(warnings, []) // 不是"校验未通过"，是兼容读取
  assert.equal(loaded.enabled, true)
  assert.deepEqual(loaded.bindings, [BIND_A])
  assert.equal('groupBindings' in loaded, false)

  // 旧面板 / 脚本仍可能 POST 这个键：接受并忽略，不报"未知配置项"
  const patched = validatePatch({ groupBindings: [{ groupId: 'g1', sessionId: 's', identityChatId: 'c' }] })
  assert.equal(patched.ok, true)
  assert.deepEqual(patched.value, {})

  // 再保存一次：磁盘上不该再有这个键
  saveSettings(file, { ...loaded, groupBindings: [{ groupId: 'g1' }] })
  const text = fs.readFileSync(file, 'utf8')
  assert.equal(text.includes('groupBindings'), false)
  assert.equal(loadSettings(file).enabled, true)
})

// ── 其它纯逻辑 ──────────────────────────────────────────────────────────

test('群消息识别：kind=group 或 g 前缀群号都算', () => {
  assert.equal(isGroupMessage({ kind: 'group', chatId: 'g20000001' }), true)
  // 老中继可能没填 kind，但有群号前缀
  assert.equal(isGroupMessage({ chatId: 'g20000001' }), true)
  assert.equal(isGroupMessage({ role: 'user', chatId: '10000002' }), false)
  assert.equal(isGroupMessage(null), false)
})

test('投递文本：`[群:<群名>] <发送者名>：<正文>`', () => {
  assert.equal(
    renderGroupInbound({ groupName: '三个臭皮匠', senderName: '北方', text: ' 帮我看下这段 ' }),
    '[群:三个臭皮匠] 北方：帮我看下这段',
  )
  // 缺群名/发送者时不产出空标签
  assert.equal(
    renderGroupInbound({ groupName: '', senderName: '', text: '在吗' }),
    '[群:未命名群] 未知：在吗',
  )
})

test('触发规则归一化：未知 trigger 回落 mention-only，脏数据不让群失声', () => {
  assert.deepEqual(normalizeGroupRules(undefined).trigger, 'mention-only')
  assert.deepEqual(normalizeGroupRules({ trigger: 'nope' }).trigger, 'mention-only')
  assert.equal(normalizeGroupRules({ trigger: 'all' }).triggerLabel, '全员响应')
  assert.equal(normalizeGroupRules({ trigger: 'human-only' }).triggerLabel, '仅人发言时响应')
})

test('触发判定单元：mention-only 命中/未命中、未知发送者只注入', () => {
  const hit = evaluateGroupTrigger({
    trigger: 'mention-only',
    sender: HUMAN,
    mentions: ['10000002'],
    identityChatId: '10000002',
  })
  assert.equal(hit.action, 'prompt')
  assert.equal(hit.mentioned, true)

  const miss = evaluateGroupTrigger({
    trigger: 'mention-only',
    sender: HUMAN,
    mentions: [],
    identityChatId: '10000002',
  })
  assert.equal(miss.action, 'inject')

  const unknown = evaluateGroupTrigger({
    trigger: 'all',
    sender: { type: 'robot', id: 'x' },
    identityChatId: '10000002',
  })
  assert.equal(unknown.action, 'inject')
  assert.match(unknown.reason, /类型未知/)
})
