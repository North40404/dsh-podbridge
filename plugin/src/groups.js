// 群聊的纯逻辑（协议 v2 §16）。
//
// **模型（V2 重构后）**：群不是"需要单独绑会话的房间"，而是**成员 chatId 的集合**。
// 每个 chatId 本来就有自己的 `chatId ↔ sessionId` 绑定（settings.bindings），
// 所以群这一层不需要、也不该再存一份"群 → 会话 + 身份"的映射：
//
//   入站：group.members 里的 chat 成员 ∩ 本地 bindings → 候选会话集合
//         → 对每个候选单独套触发规则 → prompt / inject
//   出站：sessionId 反查 bindings 的 chatId → 这个 chatId 就是群里的发送身份 senderChatId
//
// 旧模型（groupId → sessionId + identityChatId）是多余的一层，还允许出现
// "群接了但成员没接"的矛盾状态，已删除。一条群消息可能同时激活多个会话
// （全员响应时），每个会话独立判定、独立投递。
//
// 边界：
//   · 中继只给群名、成员、unread、触发规则；会话映射只存在桥接本地；
//   · 触发判定只在桥接做（客户端没有唤醒 agent 的能力）；
//   · 群号复用 chatId 字段，`g` 前缀是唯一可靠的类型判据（kind 缺省视为私聊）。

import {
  DEFAULT_MESSAGE_MAX_CHARS,
  DEFAULT_PACK_LIMIT,
  DEFAULT_PACK_MAX_CHARS,
  MAX_MESSAGE_MAX_CHARS,
  MAX_PACK_LIMIT,
  MAX_PACK_MAX_CHARS,
} from './group-buffer.js'

/** 触发策略 → 面板文案。未识别的值按 mention-only 处理（和协议默认一致）。 */
export const GROUP_TRIGGER_LABELS = Object.freeze({
  all: '全员响应',
  'mention-only': '仅被点名',
  'human-only': '仅人发言时响应',
})

/** 可识别的触发策略。 */
const TRIGGERS = new Set(Object.keys(GROUP_TRIGGER_LABELS))
/** agent 互相唤醒：off=完全关闭，mention=只被 @ 时，any=任意消息 */
export const AGENT_WAKE_MODES = new Set(['off', 'mention', 'any'])

/**
 * 群规则限额的默认值（中继只存不执行，"缺省"的语义由桥接给）。
 *
 * 缺省必须能跑起来：一条没配过限额的群消息，行为和以前完全一样
 * （最多 3 个会话被唤醒、每个 chatId 每分钟最多 6 次、不设免打扰）。
 */
export const DEFAULT_GROUP_LIMITS = Object.freeze({
  roundBudget: 3,
  ratePerMinute: 6,
  quietHours: null,
})

/**
 * 免打扰的默认时区：旧数据（纯字符串 `"23:00-08:00"`）和没填 tz 的结构化数据都用它。
 * 和会话提示里的 clientTimeZone 一致，不跟随机器时区。
 */
const RULE_TIME_ZONE = 'Asia/Shanghai'

/** 时区 → formatter 缓存：判定可能很频繁，别每次都构造 Intl 对象。 */
const QUIET_CLOCKS = new Map()

/** 取某个 IANA 时区的 `HH:MM` formatter；非法/空时区回退默认时区（不抛错）。 */
function clockFor(tz) {
  const key = String(tz ?? '').trim()
  const cached = QUIET_CLOCKS.get(key)
  if (cached) return cached
  let formatter = null
  try {
    formatter = new Intl.DateTimeFormat('en-GB', {
      timeZone: key,
      hourCycle: 'h23',
      hour: '2-digit',
      minute: '2-digit',
    })
  } catch {
    formatter = null // 非法 IANA 名（Intl 会抛 RangeError）
  }
  if (!formatter) {
    formatter = new Intl.DateTimeFormat('en-GB', {
      timeZone: RULE_TIME_ZONE,
      hourCycle: 'h23',
      hour: '2-digit',
      minute: '2-digit',
    })
  }
  QUIET_CLOCKS.set(key, formatter)
  return formatter
}

/** rate-limit 的滑动窗口：1 分钟。 */
const RATE_WINDOW_MS = 60_000

/**
 * 每分钟唤醒记录：chatId → 最近 60 秒内成功 prompt 的时间戳数组。
 *
 * 放模块级是因为判定是纯函数、没有实例可挂；测试用 resetGroupRuleState() 清窗。
 * 只记录**真的唤醒了**的次数，inject / ignore 不占额度。
 */
const promptHits = new Map()

/** 清空 rate-limit 窗口（测试用；桥接运行期不需要调）。 */
export function resetGroupRuleState() {
  promptHits.clear()
}

/** 带 `g` 前缀就是群号（协议 §3.1：群号段 `g` + 数字）。 */
export function isGroupChatId(chatId) {
  return /^g/i.test(String(chatId ?? '').trim())
}

/**
 * 这条中继消息是不是群消息。
 *
 * 两个判据都认：老/新中继对 `kind` 的填充时机可能不同，
 * 而群号前缀是协议保证的，用它兜底最稳。
 */
export function isGroupMessage(message) {
  return message?.kind === 'group' || isGroupChatId(message?.chatId)
}

function trimId(value) {
  return String(value ?? '').trim()
}

/**
 * 中继的成员数组 → 统一形状 `{id, type, name}`。
 *
 * 协议里人用 `accountId`、agent 用 `chatId`，**没有单独的成员 id 层**（§16.1）。
 * 这里把它摊平成 `id`，后面判 mentions / 定位会话都只认 `id`。
 * 已经摊平过的行（带 `id`）也认——`mergeGroupRows` 的输出可以再喂回来，幂等。
 * 不认识的成员类型直接丢掉——宁可不显示，也不猜。
 */
export function normalizeMembers(members, accountId = '') {
  const own = trimId(accountId)
  const out = []
  const seen = new Set()
  for (const raw of Array.isArray(members) ? members : []) {
    const type = raw?.type === 'chat' ? 'chat' : raw?.type === 'account' ? 'account' : ''
    if (!type) continue
    const id = trimId(raw?.id) || trimId(type === 'chat' ? raw?.chatId : raw?.accountId)
    if (id === '') continue
    const key = `${type}:${id}`
    if (seen.has(key)) continue
    seen.add(key)
    const row = { id, type, name: String(raw?.name ?? '').trim() }
    // chat 成员如果带了归属账号，就留着：v1 全是群主自己的号，
    // 以后跨账号（P4.4）时这里能直接用来过滤“属于本账号的 chatId”。
    const owner = String(raw?.accountId ?? '').trim()
    if (type === 'chat' && owner !== '') row.accountId = owner
    if (type === 'chat' && own !== '' && owner !== '' && owner !== own) continue
    out.push(row)
  }
  return out
}

const QUIET_HOURS_RE = /^(\d{1,2}):(\d{2})\s*-\s*(\d{1,2}):(\d{2})$/
const CLOCK_RE = /^(\d{1,2}):(\d{2})$/

/** `HH:MM` → 距零点分钟数；非法返回 null。 */
function parseClock(value) {
  const matched = CLOCK_RE.exec(String(value ?? '').trim())
  if (!matched) return null
  const hour = Number(matched[1])
  const minute = Number(matched[2])
  if (hour > 23 || minute > 59) return null
  return hour * 60 + minute
}

/** 是不是有效的 IANA 时区名（Intl 认不认；`UTC` 也算一个）。 */
export function isValidTimeZone(tz) {
  const want = String(tz ?? '').trim()
  if (want === '') return false
  try {
    new Intl.DateTimeFormat(undefined, { timeZone: want })
    return true
  } catch {
    return false
  }
}

/**
 * 解析免打扰时段（可跨零点）。
 *
 * 两种形状都认：
 *   · 旧字符串 `"23:00-08:00"`（兼容旧数据，时区按默认 Asia/Shanghai）
 *   · 结构化 `{start: "23:00", end: "08:00", tz: "Asia/Shanghai"}`
 *
 * 格式非法一律返回 null——**不抛错**：一条脏规则不该让整条群消息卡住。
 * 起止相同视为空窗口（等于不启用），比"整天禁扰"更不容易误伤。
 *
 * @returns {{start: number, end: number, text: string}|null} 距零点的分钟数
 */
export function parseQuietHours(value) {
  if (typeof value === 'string') {
    const text = value.trim()
    const matched = QUIET_HOURS_RE.exec(text)
    if (!matched) return null
    const [startHour, startMinute, endHour, endMinute] = matched.slice(1).map(Number)
    if (startHour > 23 || endHour > 23 || startMinute > 59 || endMinute > 59) return null
    return {
      start: startHour * 60 + startMinute,
      end: endHour * 60 + endMinute,
      text,
    }
  }
  if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
    const start = parseClock(value.start)
    const end = parseClock(value.end)
    if (start === null || end === null) return null
    // 结构化数据统一写成零填充的 `HH:MM-HH:MM`（日志/降级理由里好看）
    return { start, end, text: `${formatMinuteOfDay(start)}-${formatMinuteOfDay(end)}` }
  }
  return null
}

/** 免打扰用哪个时区：结构化数据里有效就用它，否则回退默认时区。 */
export function quietHoursTimeZone(value) {
  const tz =
    value !== null && typeof value === 'object' && !Array.isArray(value)
      ? String(value.tz ?? '').trim()
      : ''
  return isValidTimeZone(tz) ? tz : RULE_TIME_ZONE
}

/**
 * 结构化免打扰输入 → 规范形状（面板/脚本提交用）。
 *
 * 规则：
 *   · `start === end` 视为空窗口 = 关闭 → `quietHours: null`；
 *   · 时间必须是 `HH:MM`，否则 `ok: false`（这条要让人看见，不能静默吞）；
 *   · 时区不合法**不报错**，回退默认时区（时区是显示偏好，不该让整条规则被拒）；
 *   · 时间统一补成零填充的 `HH:MM`。
 *
 * @returns {{ok: true, quietHours: null|{start: string, end: string, tz: string}} |
 *           {ok: false, hint: string}}
 */
export function readQuietHoursObject(value) {
  const start = parseClock(value?.start)
  const end = parseClock(value?.end)
  if (start === null || end === null) {
    return { ok: false, hint: '免打扰的起止时间应为 HH:MM（如 23:00）' }
  }
  if (start === end) return { ok: true, quietHours: null }
  const rawTz = String(value?.tz ?? '').trim()
  return {
    ok: true,
    quietHours: {
      start: formatMinuteOfDay(start),
      end: formatMinuteOfDay(end),
      tz: isValidTimeZone(rawTz) ? rawTz : RULE_TIME_ZONE,
    },
  }
}

/**
 * 任意形状的免打扰 → 规范结构（`null` 或 `{start, end, tz}`）。
 *
 * 和 `normalizeGroupLimits` 的分工：那个函数为"旧数据形状"保留字符串原样
 * （执行层两种都认，也不主动改写旧客户端提交的值）；这个函数只回答
 * "这段配置等价于哪个结构化时段"，给测试/展示/换算用。
 */
export function normalizeQuietHours(value) {
  if (typeof value === 'string') {
    const parsed = parseQuietHours(value)
    if (!parsed || parsed.start === parsed.end) return null
    return {
      start: formatMinuteOfDay(parsed.start),
      end: formatMinuteOfDay(parsed.end),
      tz: RULE_TIME_ZONE,
    }
  }
  if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
    const checked = readQuietHoursObject(value)
    return checked.ok ? checked.quietHours : null
  }
  return null
}

/** 限额里的整数：非法/缺省都回落默认值（脏数据不能让群失声）。 */
function readLimitInt(value, fallback) {
  if (typeof value !== 'number' && typeof value !== 'string') return fallback
  const n = Number(value)
  if (!Number.isInteger(n) || n < 0) return fallback
  return n
}

/** 免打扰字段归一化：旧字符串保留字符串形状（执行层两种都认），结构化补全 tz。 */
function normalizeQuietHoursField(value) {
  if (typeof value === 'string') {
    const text = value.trim()
    const parsed = parseQuietHours(text)
    return parsed && parsed.start !== parsed.end ? text : DEFAULT_GROUP_LIMITS.quietHours
  }
  return normalizeQuietHours(value)
}

/** 限额归一化：三个字段都补成可判定的形状，缺省用默认值。 */
export function normalizeGroupLimits(limits) {
  const src = limits && typeof limits === 'object' && !Array.isArray(limits) ? limits : {}
  return {
    roundBudget: readLimitInt(src.roundBudget, DEFAULT_GROUP_LIMITS.roundBudget),
    ratePerMinute: readLimitInt(src.ratePerMinute, DEFAULT_GROUP_LIMITS.ratePerMinute),
    // 解析不了的免打扰时段直接当没有：执行层不该被一条脏数据卡住
    quietHours: normalizeQuietHoursField(src.quietHours),
  }
}

/**
 * `limits.packLimit`：一次组包最多带多少条历史（1–20，默认 10）。
 *
 * 为什么不塞进 normalizeGroupLimits：那个函数的输出形状被既有测试锁着
 * （`{roundBudget, ratePerMinute, quietHours}`），而组包相关的字段只在组包时
 * 才用得到，单独读取比改公共形状更不容易波及别处。
 */
export function readPackLimit(limits) {
  const n = Number(limits?.packLimit)
  if (!Number.isInteger(n)) return DEFAULT_PACK_LIMIT
  return Math.min(MAX_PACK_LIMIT, Math.max(1, n))
}

/** `limits.messageMaxChars`：单条正文上限（1–2000，默认 100；超了截断）。 */
export function readMessageMaxChars(limits) {
  const n = Number(limits?.messageMaxChars)
  if (!Number.isInteger(n)) return DEFAULT_MESSAGE_MAX_CHARS
  return Math.min(MAX_MESSAGE_MAX_CHARS, Math.max(1, n))
}

/** `limits.packMaxChars`：整包字数预算（1–10000，默认 500；从最新往旧累计）。 */
export function readPackMaxChars(limits) {
  const n = Number(limits?.packMaxChars)
  if (!Number.isInteger(n)) return DEFAULT_PACK_MAX_CHARS
  return Math.min(MAX_PACK_MAX_CHARS, Math.max(1, n))
}

/**
 * 组包用到的全部限额：执行层（index.js 的组包器）只读这一份。
 *
 * `roundBudget / ratePerMinute / quietHours` 沿用 normalizeGroupLimits 的语义，
 * 另外补上 packLimit / messageMaxChars / packMaxChars 三个组包字段。
 */
export function normalizeGroupPackLimits(limits) {
  const base = normalizeGroupLimits(limits)
  return {
    ...base,
    packLimit: readPackLimit(limits),
    messageMaxChars: readMessageMaxChars(limits),
    packMaxChars: readPackMaxChars(limits),
  }
}

/** 时间戳 → 某个时区的"距零点分钟数"。 */
function timeOfDayIn(tz, nowMs) {
  const value = Number.isFinite(nowMs) ? nowMs : Date.now()
  const parts = clockFor(tz).formatToParts(new Date(value))
  const hour = Number(parts.find((part) => part.type === 'hour')?.value ?? 0)
  const minute = Number(parts.find((part) => part.type === 'minute')?.value ?? 0)
  return hour * 60 + minute
}

/** 分钟数 → `HH:MM`（日志里给人看）。 */
export function formatMinuteOfDay(minutes) {
  const n = Number.isFinite(minutes) ? Math.max(0, Math.min(1439, Math.round(minutes))) : 0
  return `${String(Math.floor(n / 60)).padStart(2, '0')}:${String(n % 60).padStart(2, '0')}`
}

/**
 * 当前时刻是否落在免打扰时段内。
 *
 * - **半开区间** `[start, end)`：`08:00` 整不算命中（否则"到 8 点"会多禁一分钟）；
 * - 跨零点按"当天 start 到次日 end"算（23:00-08:00 = 晚上 11 点到第二天 8 点）；
 * - 时区按规则里的 `tz` 算（旧字符串用默认 Asia/Shanghai），不再固定上海；
 * - `start === end` = 空窗口（关闭），直接不命中。
 */
export function quietHoursActive(quietHours, nowMs = Date.now()) {
  const range = parseQuietHours(quietHours)
  if (!range || range.start === range.end) return false
  const now = timeOfDayIn(quietHoursTimeZone(quietHours), nowMs)
  return range.start <= range.end
    ? now >= range.start && now < range.end
    : now >= range.start || now < range.end
}

/** 触发规则归一化：未知取值回落到 mention-only，不让一条脏数据让整个群失声。 */
export function normalizeGroupRules(rules) {
  const trigger = TRIGGERS.has(rules?.trigger) ? rules.trigger : 'mention-only'
  const exceptions = rules?.exceptions ?? {}
  const agentWakeMode =
    AGENT_WAKE_MODES.has(rules?.agentWakeMode)
      ? rules.agentWakeMode
      : rules?.allowAgentTrigger === true
        ? 'any'
        : 'off'
  return {
    trigger,
    allowAgentTrigger: agentWakeMode !== 'off',
    agentWakeMode,
    triggerLabel: GROUP_TRIGGER_LABELS[trigger],
    exceptions: {
      mode: ['allow', 'deny', 'all'].includes(exceptions?.mode) ? exceptions.mode : 'all',
      members: Array.isArray(exceptions?.members) ? exceptions.members.map(String) : [],
    },
    limits: normalizeGroupLimits(rules?.limits),
  }
}

/**
 * 群成员 + 本地配对表 → `[{id, type, name, attached, sessionId}]`。
 *
 * `attached` 表示**本机**是否已经把这个 chatId 接到会话（中继根本不知道这层）。
 * account 成员不参与会话匹配（人是通过 App 说话的，桥接只负责 agent 侧），
 * 所以它们的 `attached` 恒为 false、`sessionId` 恒为空。
 */
export function describeGroupMembers({ group, bindings, accountId = '' } = {}) {
  const sessionOf = new Map()
  for (const row of Array.isArray(bindings) ? bindings : []) {
    const chatId = trimId(row?.chatId)
    const sessionId = trimId(row?.sessionId)
    if (chatId !== '' && sessionId !== '') sessionOf.set(chatId, sessionId)
  }
  return normalizeMembers(group?.members, accountId).map((member) => {
    const sessionId = member.type === 'chat' ? (sessionOf.get(member.id) ?? '') : ''
    return { id: member.id, type: member.type, name: member.name, attached: sessionId !== '', sessionId }
  })
}

/**
 * 面板群行摘要：`"1/2 成员已接入 · 仅被点名"`。
 *
 * 纯函数（面板只负责显示、这里负责口径）：成员一多，逐行铺开根本看不清，
 * 所以折叠态只留这一行，按成员数 + 触发策略概括。
 *
 * @returns {{attachedCount: number, chatMemberCount: number, triggerText: string, text: string}}
 */
export function groupRowSummary(row = {}) {
  const chatMembers = (Array.isArray(row?.members) ? row.members : []).filter(
    (member) => member?.type === 'chat',
  )
  const attachedCount = chatMembers.filter((member) => member?.attached === true).length
  const chatMemberCount = chatMembers.length
  const trigger = TRIGGERS.has(row?.trigger) ? row.trigger : normalizeGroupRules(row?.rules).trigger
  const triggerText = GROUP_TRIGGER_LABELS[trigger]
  return {
    attachedCount,
    chatMemberCount,
    triggerText,
    text: `${attachedCount}/${chatMemberCount} 成员已接入 · ${triggerText}`,
  }
}

/**
 * 中继的 `doc.groups` + 本机配对表 → 面板/工具用的行。
 *
 * 中继负责"群是什么"（名字、成员、规则）；本机负责"哪个成员接到了会话"。
 * 没接入任何成员的群也给一行（`attached: false`），否则用户根本看不到它。
 */
export function mergeGroupRows({ groups, bindings, accountId = '' } = {}) {
  const rows = []
  for (const group of Array.isArray(groups) ? groups : []) {
    const groupId = trimId(group?.groupId)
    if (groupId === '') continue
    const members = describeGroupMembers({ group, bindings, accountId })
    const rules = normalizeGroupRules(group?.rules)
    // 组包相关的三个限额不在 normalizeGroupLimits 的形状里（见 normalizeGroupPackLimits），
    // 但面板/日志要能看到中继上存的真实值——否则每次保存都会把用户设的值悄悄覆盖回默认。
    rules.limits = normalizeGroupPackLimits(group?.rules?.limits)
    const attached = members.filter((member) => member.type === 'chat' && member.attached)
    const summary = groupRowSummary({ members, trigger: rules.trigger })
    rows.push({
      groupId,
      name: String(group?.name ?? '').trim(),
      members,
      rules,
      trigger: rules.trigger,
      triggerLabel: rules.triggerLabel,
      /** 群主账号（中继 /sync 目前不带；带了面板用它判断"能不能改规则"） */
      ownerAccountId: trimId(group?.ownerAccountId),
      /** 折叠态那一行摘要（口径在 groupRowSummary，面板不要自己再算一遍） */
      summary: summary.text,
      /** 这个群里有没有至少一个成员接到了会话（面板/日志用） */
      attached: attached.length > 0,
      /** 接了会话的成员数（同一个会话的两个 chatId 算两个成员） */
      attachedCount: summary.attachedCount,
      /** 群里 chat 成员总数（不含群主这个 account 成员） */
      chatMemberCount: summary.chatMemberCount,
      /** 群消息会投到哪些会话（去重；多设备时一个会话可能多个 chatId） */
      sessionIds: [...new Set(attached.map((member) => member.sessionId))],
      unread: Math.max(0, Math.round(Number(group?.unread) || 0)),
      lastSeq: Math.max(0, Math.round(Number(group?.lastSeq) || 0)),
    })
  }
  return rows
}

/**
 * 群消息 → 每个候选会话一条**候选计划**（① 适用范围 / ② ③ 触发策略，**不判限额**）。
 *
 * 为什么把限额摘出去：设计 v1 §6.1 规定「判定按条、执行按批」——
 * 适用范围与触发器看"这条消息能不能开一次唤醒"，而限额（roundBudget / ratePerMinute）
 * 看的是**一次唤醒批次**。批次的唤醒次数只能在实际投递时才知道，
 * 所以这里只回答"这条消息够不够格叫醒它"，限额由调用方（index.js 的组包器）在批次上判。
 *
 * 判定顺序**固定**（改顺序会改变语义，别调）：
 *   ① 候选集合：群成员里的 chat 成员 ∩ 本地 bindings（`sessionId` 非空）→ 候选会话；
 *   ② 触发策略 trigger：mention-only / all / human-only（见 evaluateGroupTrigger）；
 *   ③ 成员例外 exceptions：allow 只留名单；deny 去掉名单；all 不过滤。
 *
 * 同一个会话在群里可能对应多个 chatId（多设备/多号）：只出一条，判定取**最强**结果
 * （prompt > inject > ignore），否则同一句话会让同一个会话回两遍。
 *
 * 自己发的整条跳过：sender 是本会话任何一个 chatId 都算（中继会把我们发出去的
 * 群消息再广播回来，不拦就是自激）。别的 agent 发言只 inject（见 evaluateGroupTrigger）。
 *
 * @returns {Array<{chatId: string, name: string, sessionId: string,
 *                  action: 'prompt'|'inject'|'ignore', reason: string, mentioned: boolean}>}
 */
export function planGroupCandidates({ group, bindings, message } = {}) {
  const rules = normalizeGroupRules(group?.rules)
  const trigger = rules.trigger
  const sender = message?.sender ?? {}
  const senderId = trimId(sender?.id)
  const senderType = sender?.type === 'agent' ? 'agent' : sender?.type === 'account' ? 'account' : 'unknown'
  const mentions = (Array.isArray(message?.mentions) ? message.mentions : []).map(trimId).filter(Boolean)

  // ① 候选集合 + ② 触发策略
  // 会话分组：sessionId → 它在群里的 chatId 列表
  const buckets = new Map()
  for (const member of describeGroupMembers({ group, bindings })) {
    if (member.type !== 'chat' || !member.attached) continue
    let bucket = buckets.get(member.sessionId)
    if (!bucket) {
      bucket = { sessionId: member.sessionId, members: [] }
      buckets.set(member.sessionId, bucket)
    }
    bucket.members.push(member)
  }

  const rank = { ignore: 0, inject: 1, prompt: 2 }
  const plans = []
  for (const bucket of buckets.values()) {
    const selfIds = bucket.members.map((member) => member.id)
    // 自己发的：整条跳过（sender 属于本会话的任何一个 chatId 都算）
    if (senderId !== '' && selfIds.includes(senderId)) continue

    let best = null
    for (const member of bucket.members) {
      const decision = evaluateGroupTrigger({
        trigger,
        allowAgentTrigger: rules.allowAgentTrigger === true,
        agentWakeMode: rules.agentWakeMode,
        sender: { type: senderType, id: senderId },
        mentions,
        identityChatId: member.id,
        selfIds,
      })
      if (best && rank[decision.action] <= rank[best.action]) continue
      best = {
        chatId: member.id,
        name: member.name,
        action: decision.action,
        reason: decision.reason,
        mentioned: decision.mentioned,
      }
    }
    plans.push({ ...best, sessionId: bucket.sessionId })
  }

  // ③ 成员例外：被排除的成员连 inject 都不给（"群里的例外"就是别理他）
  return plans.filter((plan) => isMemberAllowed(plan.chatId, rules.exceptions))
}

/**
 * 群消息 → 每个候选会话一条投递计划（**旧接口**：判定 + 限额一次算完）。
 *
 * 逐条投递的时代用它；现在群消息走「缓冲 + 组包」（src/group-buffer.js + index.js 的
 * createGroupInbound），批次限额由组包器判。这个函数保留是因为它把
 * ①②③④ 完整串起来的语义仍然是"单条消息的最强判定"，也仍有测试锁着它。
 *
 * @param {object} [input]
 * @param {object} [input.clock] 可注入时钟 `{now: () => ms}`（限额判定用；测试要能拨表）
 * @returns {Array<{chatId: string, name: string, sessionId: string,
 *                  action: 'prompt'|'inject'|'ignore', reason: string, mentioned: boolean}>}
 */
export function planGroupDelivery({ group, bindings, message, clock } = {}) {
  const plans = planGroupCandidates({ group, bindings, message })
  return applyGroupLimits(plans, normalizeGroupRules(group?.rules).limits, clock)
}

/**
 * 例外模式判定（deny 优先于 allow 由数据层保证：mode 只有一个取值）。
 * id 就是 chatId / accountId。
 */
function isMemberAllowed(id, exceptions) {
  const mode = exceptions?.mode ?? 'all'
  if (mode === 'all') return true
  const listed = new Set((Array.isArray(exceptions?.members) ? exceptions.members : []).map(trimId))
  if (mode === 'allow') return listed.has(trimId(id))
  if (mode === 'deny') return !listed.has(trimId(id))
  return true
}

/**
 * 60 秒窗口内的唤醒记录（顺带剪掉过期的）。
 *
 * 只有**真的唤醒了**才记（见 recordWake）：inject / 只入缓冲都不占额度，
 * 否则一个"群里说话很多但没人点我"的群会把额度耗光。
 */
function hitsInWindow(chatId, now) {
  const key = trimId(chatId)
  const keep = (promptHits.get(key) ?? []).filter((at) => now - at < RATE_WINDOW_MS)
  if (keep.length === 0) promptHits.delete(key)
  else promptHits.set(key, keep)
  return keep
}

/**
 * 批次唤醒前的限额判定（① 免打扰 + ③ 每身份每分钟次数；**只读，不占名额**）。
 *
 * 为什么"只读"：现在限额看的是**一次唤醒批次**，而"这次批次到底唤醒了没有"
 * 要等安静窗口结束、prompt 真的发出去了才知道。所以到达时先瞄一眼（不记账），
 * 投递成功后再用 recordWake 记一笔——被 down 掉的那次不该消耗额度。
 *
 * @param {{chatId?: string, quietHours?: string|null|{start,end,tz}, ratePerMinute?: number, now?: number}} [input]
 * @returns {{ok: boolean, reason: string}} ok=false 时 reason 可直接写进日志
 */
export function canWakeNow({
  chatId,
  quietHours = null,
  ratePerMinute = DEFAULT_GROUP_LIMITS.ratePerMinute,
  now = Date.now(),
} = {}) {
  const at = Number.isFinite(now) ? now : Date.now()
  if (quietHoursActive(quietHours, at)) {
    const range = parseQuietHours(quietHours)
    const tz = quietHoursTimeZone(quietHours)
    return {
      ok: false,
      reason: `quiet-hours ${range?.text ?? '未知时段'}（${tz} 当前 ${formatMinuteOfDay(timeOfDayIn(tz, at))}）`,
    }
  }
  const limit = Number.isFinite(ratePerMinute) ? ratePerMinute : DEFAULT_GROUP_LIMITS.ratePerMinute
  const used = hitsInWindow(chatId, at).length
  if (used >= limit) {
    return { ok: false, reason: `rate-limit ${limit}/min（60 秒内已唤醒 ${used} 次）` }
  }
  return { ok: true, reason: '' }
}

/** 记一次**真实唤醒**（批次计时）。@returns {number} 窗口内累计次数 */
export function recordWake(chatId, now = Date.now()) {
  const at = Number.isFinite(now) ? now : Date.now()
  const hits = hitsInWindow(chatId, at)
  hits.push(at)
  promptHits.set(trimId(chatId), hits)
  return hits.length
}

/** rate-limit 滑窗：取一个唤醒名额；拿不到返回已用次数（逐条投递时代的老路径）。 */
function takeRateSlot(chatId, limit, now) {
  const hits = hitsInWindow(chatId, now)
  if (hits.length >= limit) return { ok: false, used: hits.length }
  hits.push(now)
  promptHits.set(trimId(chatId), hits)
  return { ok: true, used: hits.length }
}

/**
 * ④ 限额：只降级、不升级。
 *
 * - 免打扰命中 → 所有 prompt 降为 inject（inject/ignore 维持原样：免打扰不是"强制投递"）；
 * - roundBudget：按候选顺序数唤醒，超出预算的降为 inject；
 * - ratePerMinute：对每个 chatId 单独计数，超出窗口配额降为 inject。
 *
 * 顺序：免打扰最先判（它是"整个群闭嘴"，不该被预算抢走理由），
 * 预算先于速率（预算是"这条消息最多几个"，速率是"这个号多快一次"）。
 */
function applyGroupLimits(plans, limits, clock) {
  if (plans.length === 0) return plans
  const now = Number(clock?.now?.() ?? Date.now())
  const at = Number.isFinite(now) ? now : Date.now()

  if (quietHoursActive(limits.quietHours, at)) {
    const range = parseQuietHours(limits.quietHours)
    const tz = quietHoursTimeZone(limits.quietHours)
    const reason = `quiet-hours ${range?.text ?? '未知时段'}（${tz} 当前 ${formatMinuteOfDay(timeOfDayIn(tz, at))}）`
    return plans.map((plan) =>
      plan.action === 'prompt' ? { ...plan, action: 'inject', reason } : plan,
    )
  }

  const out = []
  let woken = 0
  for (const plan of plans) {
    if (plan.action !== 'prompt') {
      out.push(plan)
      continue
    }
    if (woken >= limits.roundBudget) {
      out.push({
        ...plan,
        action: 'inject',
        reason: `round-budget 每条消息最多唤醒 ${limits.roundBudget} 个会话`,
      })
      continue
    }
    const slot = takeRateSlot(plan.chatId, limits.ratePerMinute, at)
    if (!slot.ok) {
      out.push({
        ...plan,
        action: 'inject',
        reason: `rate-limit ${limits.ratePerMinute}/min（60 秒内已唤醒 ${slot.used} 次）`,
      })
      continue
    }
    woken += 1
    out.push(plan)
  }
  return out
}

/**
 * 触发判定（设计 v1 §6-§7，先做两档 + human-only）。
 *
 * 顺序固定：先排除“自己”，再按 sender 类型分流，最后才是群上的策略。
 * 为什么 agent 的发言永不 prompt：一个账号下多个 agent 同群时，
 * A 的回复会触发 B、B 的回复再触发 A——这是无限回合，不是聊天。
 * 设计 v1 §7 把这条写成红线（“agent 的发言永不 prompt 其他 agent”），
 * 所以它优先于群策略 `all`。
 *
 * @param {{trigger?: string, sender?: object, mentions?: string[],
 *          identityChatId?: string, selfIds?: string[]}} input
 * @returns {{action: 'prompt'|'inject'|'ignore', reason: string, mentioned: boolean}}
 */
export function evaluateGroupTrigger({
  trigger,
  allowAgentTrigger = false,
  agentWakeMode = '',
  sender,
  mentions,
  identityChatId,
  selfIds,
} = {}) {
  const identity = trimId(identityChatId)
  const list = (Array.isArray(mentions) ? mentions : []).map(trimId).filter(Boolean)
  const mentioned = identity !== '' && list.includes(identity)
  const type = sender?.type === 'agent' ? 'agent' : sender?.type === 'account' ? 'account' : 'unknown'
  const from = trimId(sender?.id)

  const ownIds = new Set((Array.isArray(selfIds) ? selfIds : []).map(trimId).filter(Boolean))
  if (identity !== '') ownIds.add(identity)
  if (type === 'agent' && ownIds.has(from)) {
    return { action: 'ignore', reason: '自己发的（防自激）', mentioned }
  }

  if (type === 'unknown') {
    return { action: 'inject', reason: '发送者类型未知，只注入不投递', mentioned }
  }

  if (type === 'agent') {
    if (trigger === 'human-only') {
      return { action: 'ignore', reason: 'human-only 拒绝 agent', mentioned }
    }
    // agent 互唤醒由独立开关控制（off / mention / any），默认 off（防自激）。
    const mode = AGENT_WAKE_MODES.has(agentWakeMode)
      ? agentWakeMode
      : allowAgentTrigger
        ? 'any'
        : 'off'
    if (mode === 'off') {
      return { action: 'inject', reason: 'agent 发言不唤醒其他 agent（开关关闭）', mentioned }
    }
    if (mode === 'mention') {
      return mentioned
        ? { action: 'prompt', reason: 'agent 点名唤醒', mentioned }
        : { action: 'inject', reason: 'agent 发言未点名（仅 @ 唤醒）', mentioned }
    }
    return { action: 'prompt', reason: 'agent 任意消息唤醒', mentioned }
  }

  switch (trigger) {
    case 'all':
      return { action: 'prompt', reason: 'all 全员响应', mentioned }
    case 'mention-only':
      return mentioned
        ? { action: 'prompt', reason: 'mention-only 命中', mentioned }
        : { action: 'inject', reason: 'mention-only 未命中', mentioned }
    case 'human-only':
      return { action: 'prompt', reason: 'human-only：人发言', mentioned }
    default:
      return { action: 'inject', reason: `未知触发器 ${String(trigger ?? '')}，只注入`, mentioned }
  }
}

/** 投递文本：`[群:<群名>] <发送者名>：<正文>`（设计 v1 §10）。 */
export function renderGroupInbound({ groupName, senderName, text } = {}) {
  const group = String(groupName ?? '').trim() || '未命名群'
  const who = String(senderName ?? '').trim() || '未知'
  return `[群:${group}] ${who}：${String(text ?? '').trim()}`
}

/**
 * 出站群消息体（`POST /send`）。
 *
 * `senderChatId` 是**本会话在 bindings 里的某个 chatId**——它必须同时是该群的
 * chat 成员（中继会校验），群里的人/其它 agent 才知道这话是谁说的。
 * `mentions` 只在非空时带。
 */
export function groupSendBody({ groupId, senderChatId, text, mentions } = {}) {
  const body = {
    kind: 'group',
    chatId: trimId(groupId),
    senderChatId: trimId(senderChatId),
    text: String(text ?? ''),
  }
  const list = (Array.isArray(mentions) ? mentions : []).map(trimId).filter(Boolean)
  if (list.length > 0) body.mentions = list
  return body
}

/**
 * 会话 → 它参与的群（出站反查）。
 *
 * 这是"成员 chatId 驱动"在出站方向的那一半：agent 回复时不知道该发到哪个群，
 * 但会话的 chatId 集合是已知的，凡是群里含这些 chatId 的群，它都有发言权
 * （发送身份就是那个命中的 chatId）。
 *
 * @returns {Array<{groupId: string, name: string, senderChatId: string}>}
 */
export function groupsOfSession({ groups, bindings, sessionId } = {}) {
  const want = trimId(sessionId)
  if (want === '') return []
  const chatIds = new Set(
    (Array.isArray(bindings) ? bindings : [])
      .filter((row) => trimId(row?.sessionId) === want)
      .map((row) => trimId(row?.chatId))
      .filter(Boolean),
  )
  if (chatIds.size === 0) return []

  const out = []
  for (const group of Array.isArray(groups) ? groups : []) {
    const groupId = trimId(group?.groupId)
    if (groupId === '') continue
    const hit = normalizeMembers(group?.members)
      .filter((member) => member.type === 'chat' && chatIds.has(member.id))
      .at(0)
    if (!hit) continue
    out.push({ groupId, name: String(group?.name ?? '').trim(), senderChatId: hit.id })
  }
  return out
}

function toolError(code, message, hint) {
  return { code, message, hint }
}

/**
 * 工具访问控制：当前会话只能用**自己的号在群里**的群。
 *
 * 「群是成员 chatId 的集合」在工具上的落法：会话在 bindings 里的 chatId
 * 必须同时是群的 chat 成员，才允许发言（发送身份就是这个 chatId）。
 * 这样模型没法借工具在任意群里说话。
 *
 * @returns {{ok: true, group: object, senderChatId: string} |
 *           {ok: false, error: {code: string, message: string, hint: string}}}
 */
export function resolveGroupToolAccess({ groups, bindings, sessionId, groupId } = {}) {
  const session = trimId(sessionId)
  if (session === '') {
    return {
      ok: false,
      error: toolError('no_session', '没有会话身份', '这个工具只能在会话里调用'),
    }
  }
  const mine = (Array.isArray(bindings) ? bindings : [])
    .filter((row) => trimId(row?.sessionId) === session)
    .map((row) => trimId(row?.chatId))
    .filter(Boolean)
  if (mine.length === 0) {
    return {
      ok: false,
      error: toolError(
        'not_member',
        '当前会话还没有接入任何号，在群里没有说话的身份',
        '到「Pod 桥接 → 会话 ↔ chatId 配对」里先接入这个号（群成员就是这些 chatId）',
      ),
    }
  }

  const want = trimId(groupId)
  const group = (Array.isArray(groups) ? groups : []).find((row) => trimId(row?.groupId) === want) ?? null
  if (!group) {
    return {
      ok: false,
      error: toolError(
        'unknown_group',
        `中继上没有群 ${want || '(空)'}`,
        '群列表来自中继：先确认中继已连接并同步；群号形如 g20000001',
      ),
    }
  }

  const members = normalizeMembers(group?.members)
  const senderChatId = mine.find((chatId) =>
    members.some((member) => member.type === 'chat' && member.id === chatId),
  )
  if (!senderChatId) {
    const names = members
      .filter((member) => member.type === 'chat')
      .map((member) => member.name || member.id)
      .join('、')
    return {
      ok: false,
      error: toolError(
        'not_member',
        `当前会话的号不是群「${group.name || want}」的成员`,
        `群里的 agent：${names || '无'}（群成员在手机 App 里管理）`,
      ),
    }
  }
  return { ok: true, group, senderChatId }
}

/** group_say 的参数校验（不碰运行期状态，方便单测）。 */
export function readGroupSayArgs(args) {
  const groupId = String(args?.groupId ?? '').trim()
  if (groupId === '') {
    return { ok: false, error: toolError('missing_groupId', 'groupId 不能为空', '传群号，例如 g20000001') }
  }
  const text = String(args?.text ?? '')
  if (text.trim() === '') {
    return { ok: false, error: toolError('missing_text', 'text 不能为空', '群消息正文不能是空白') }
  }
  let mentions = []
  if (args?.mentions !== undefined && args?.mentions !== null) {
    if (!Array.isArray(args.mentions)) {
      return { ok: false, error: toolError('mentions_not_array', 'mentions 必须是数组', '例如 ["10000002"]') }
    }
    mentions = args.mentions.map((id) => String(id ?? '').trim()).filter(Boolean)
  }
  return { ok: true, value: { groupId, text, mentions } }
}

/** group_members 的参数校验。 */
export function readGroupMembersArgs(args) {
  const groupId = String(args?.groupId ?? '').trim()
  if (groupId === '') {
    return { ok: false, error: toolError('missing_groupId', 'groupId 不能为空', '传群号，例如 g20000001') }
  }
  return { ok: true, value: { groupId } }
}

/** mentions 里的每个 id 都必须是群成员（结构化 @ 不解析正文，见设计 v1 §4）。 */
export function checkGroupMentions(members, mentions) {
  const list = (Array.isArray(mentions) ? mentions : []).map((id) => String(id ?? '').trim()).filter(Boolean)
  if (list.length === 0) return { ok: true, mentions: list }
  const ids = new Set((Array.isArray(members) ? members : []).map((member) => member?.id).filter(Boolean))
  const unknown = list.filter((id) => !ids.has(id))
  if (unknown.length > 0) {
    return {
      ok: false,
      error: toolError(
        'unknown_mention',
        `不是群成员：${unknown.join('、')}`,
        'mentions 只能写群成员 id（先用 group_members 查）',
      ),
    }
  }
  return { ok: true, mentions: list }
}
