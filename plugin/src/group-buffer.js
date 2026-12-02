// 群消息缓冲 + 组包（设计 v1 §6.1 / §7）。
//
// 为什么不再逐条注入：一条消息一次 prompt 会把上下文撑爆，模型也分不清该回哪条。
// 现在的路径是：
//   · 每条群消息一律进缓冲（带 seq / 时间 / 发送者 / mentions / **附件元信息**）；
//   · 规则只决定"这条消息能不能开一次唤醒"，**不拦内容**；
//   · 唤醒时把最近的一批消息组一个包，一次 prompt。
//
// **组包取最新的 N 条，不是最老的 N 条**：旧消息作为回复参考没有意义，
// 用户关心的是现在在说什么。比包更老的消息直接略过（只在包尾报个条数），
// 永远不补投；但**触发这次唤醒的那条消息**即使落在 N 条之外也要钉进包里——
// 否则 agent 会收到一堆上下文，却找不到"刚才叫我干什么"。
//
// 两道字数闸门（都在群规则 limits 里，见 src/groups.js 的 normalizeGroupPackLimits）：
//   · messageMaxChars：**单条**正文上限，超了截断（保留开头 + "…（后 N 字已省略）"）；
//   · packMaxChars：**整包**预算，从最新往旧累计，超出的更老消息不进上下文。
// 触发消息也受单条截断，但不因整包预算被丢（"谁叫的我"必须留下）。
//
// 附件在缓冲里**只存元信息**（id/name/size/mime/duration），一条也不下载：
// 不唤醒的消息根本不该产生流量；组包时只对进包的条目解析一次。
//
// 这个文件是纯函数：没有计时器、没有网络、没有全局状态，便于单测。

/** 每个群的环形缓冲最多存多少条（更老的丢掉：消息本身也在过期）。 */
export const DEFAULT_MAX_ENTRIES = 50
/** 一次组包默认带多少条（群规则的 limits.packLimit 会覆盖它，1–20）。 */
export const DEFAULT_PACK_LIMIT = 10
/** packLimit 的硬上限（与中继 / 面板一致）。 */
export const MAX_PACK_LIMIT = 20
/** 单条正文上限的默认 / 上限（群规则的 limits.messageMaxChars）。 */
export const DEFAULT_MESSAGE_MAX_CHARS = 100
export const MAX_MESSAGE_MAX_CHARS = 2000
/** 整包字数预算的默认 / 上限（群规则的 limits.packMaxChars）。 */
export const DEFAULT_PACK_MAX_CHARS = 500
export const MAX_PACK_MAX_CHARS = 10000
/** 一个包最多带多少个附件（再多就写"还有 M 个附件未取"）。 */
export const MAX_PACK_ATTACHMENTS = 10

/**
 * 新缓冲：一个群一份。
 *
 * `seen` 是**每个会话各自的水位**（sessionId → 已看过的最新 seq）：
 * 同一个群里可能有多个 agent，它们各自看到哪一条是独立的。
 * 缓冲的 entries 则是共享的——同一条消息没必要给每个会话存一份。
 *
 * @returns {{entries: object[], seen: Record<string, number>}}
 */
export function createBuffer() {
  return { entries: [], seen: {} }
}

function toSeq(value) {
  const n = Number(value)
  return Number.isInteger(n) && n > 0 ? n : 0
}

function normalizeMentions(list) {
  return (Array.isArray(list) ? list : [])
    .map((id) => String(id ?? '').trim())
    .filter(Boolean)
}

/** 自己的身份集合：数组 / Set 都认，其余当"没给"。 */
function toIdSet(selfIds) {
  if (!selfIds) return null
  if (selfIds instanceof Set) return selfIds
  if (Array.isArray(selfIds)) {
    return new Set(selfIds.map((id) => String(id ?? '').trim()).filter(Boolean))
  }
  return null
}

/**
 * 附件元信息（**只留这五个字段，一个字节都不下载**）。
 *
 * 为什么要在入库时就剥掉其它字段：客户端可能塞 `data`/`bytes` 之类的内联内容，
 * 存进 ring（50 条）里就是几十 MB 的内存垃圾。真正下载放到组包时做。
 */
function normalizeAttachments(list) {
  const out = []
  for (const raw of Array.isArray(list) ? list : []) {
    if (raw === null || raw === undefined) continue
    const isObject = typeof raw === 'object'
    const id = String(isObject ? (raw.id ?? '') : raw).trim()
    if (id === '') continue
    const meta = { id }
    const name = String(isObject ? (raw.name ?? '') : '').trim()
    if (name !== '') meta.name = name
    const size = Number(isObject ? raw.size : 0)
    if (Number.isFinite(size) && size > 0) meta.size = size
    const mime = String(isObject ? (raw.mime ?? '') : '').trim()
    if (mime !== '') meta.mime = mime
    const duration = Number(isObject ? raw.duration : 0)
    if (Number.isFinite(duration) && duration > 0) meta.duration = duration
    out.push(meta)
  }
  return out
}

/**
 * 追加一条群消息到缓冲。
 *
 * 去重按 seq：中继重连补拉会把同一批消息再推一遍，不拦就会在包里重复。
 * 超过 `maxEntries` 丢最老的（ring）。`isSelf` 的条目**入库但不算触发**
 * （判定在规则层，见 src/groups.js 的 planGroupCandidates）——它进包是为了让
 * agent 知道自己刚才说了什么，不会被当成新消息。
 *
 * @param {{entries: object[]}} buf
 * @param {object} message 中继推送的消息形状 `{seq, at, text, sender, mentions, attachments}`
 * @param {{maxEntries?: number, selfIds?: string[]|Set<string>}} [options]
 *   `selfIds` = 本机在这个群里的身份（bindings ∩ 群成员）；给了就按它判 isSelf，
 *   没给则认消息上的 `isSelf`。
 * @returns {object|null} 条目；seq 缺失/重复时返回 null（调用方据此跳过判定）
 */
export function appendEntry(buf, message, { maxEntries = DEFAULT_MAX_ENTRIES, selfIds = null } = {}) {
  if (!buf || !Array.isArray(buf.entries)) return null
  const seq = toSeq(message?.seq)
  if (seq === 0) return null
  if (buf.entries.some((entry) => entry.seq === seq)) return null

  const sender = message?.sender ?? {}
  const senderId = String(sender?.id ?? '').trim()
  const selfs = toIdSet(selfIds)
  const entry = {
    seq,
    at: Number(message?.at) || Date.now(),
    sender: {
      id: senderId,
      name: String(sender?.name ?? '').trim(),
      type: sender?.type === 'agent' ? 'agent' : sender?.type === 'account' ? 'account' : 'unknown',
    },
    // 正文存完整：截断发生在**组包**（规则改了立刻生效，不用重放）；ring 只有 50 条，撑得住
    text: String(message?.text ?? '').trim(),
    mentions: normalizeMentions(message?.mentions),
    attachments: normalizeAttachments(message?.attachments),
    isSelf: selfs ? selfs.has(senderId) : message?.isSelf === true,
  }

  buf.entries.push(entry)
  // 中继按 seq 推送，但重连补拉可能插进更老的：排一次序，代价可忽略（≤50 条）
  buf.entries.sort((a, b) => a.seq - b.seq)
  const cap = Math.max(1, Math.round(Number(maxEntries) || DEFAULT_MAX_ENTRIES))
  if (buf.entries.length > cap) buf.entries = buf.entries.slice(buf.entries.length - cap)
  return entry
}

/** 按 seq 升序取所有 `seq > 给定值` 的条目（返回原对象，调用方别改）。 */
export function entriesAfter(buf, seq) {
  const floor = Number(seq)
  const from = Number.isFinite(floor) ? floor : 0
  return (Array.isArray(buf?.entries) ? buf.entries : [])
    .filter((entry) => entry.seq > from)
    .sort((a, b) => a.seq - b.seq)
}

// ── 渲染用的公共小件 ────────────────────────────────────────────────────

function humanSize(bytes) {
  const value = Number(bytes) || 0
  if (value <= 0) return ''
  if (value < 1024) return `${value} B`
  if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} KB`
  return `${(value / 1024 / 1024).toFixed(1)} MB`
}

const IMAGE_EXT = /\.(png|jpe?g|gif|webp|bmp|svg|heic|heif)$/i
const AUDIO_EXT = /\.(mp3|wav|m4a|ogg|oga|opus|aac|amr|flac)$/i

/** 附件种类：`image` / `audio` / `file`（语音要单独标，模型才知道那是段音频）。 */
export function packAttachmentKind(item) {
  const mime = String(item?.mime ?? '').trim().toLowerCase()
  const name = String(item?.name ?? '')
  if (mime.startsWith('image/') || IMAGE_EXT.test(name)) return 'image'
  if (mime.startsWith('audio/') || AUDIO_EXT.test(name)) return 'audio'
  return 'file'
}

/**
 * 附件在包里的描述行（设计 v1 §7 的"上下文"形态）。
 *
 * ```
 * [图片] 截图.png → D:\Tool\pod-files\20261201-ab12cd__截图.png
 * [文件] 报告.pdf（1.2 MB）→ D:\...\报告.pdf
 * [语音] 3s
 * [附件下载失败] 过期.png
 * ```
 *
 * 下载成功才给本地路径（agent 要用工具读它）；下载失败不假装成功。
 */
export function describePackAttachment(item) {
  const id = String(item?.id ?? '').trim()
  const name = String(item?.name ?? '').trim() || (id ? `file-${id}` : '未命名附件')
  if (item?.degraded === true) return `[附件下载失败] ${name}`

  const kind = packAttachmentKind(item)
  const path = String(item?.path ?? '').trim()
  const tail = path === '' ? '' : ` → ${path}`
  if (kind === 'image') return `[图片] ${name}${tail}`
  if (kind === 'audio') {
    const seconds = Number(item?.duration)
    const length = Number.isFinite(seconds) && seconds > 0 ? `${Math.round(seconds)}s` : humanSize(item?.size)
    return `[语音] ${length === '' ? name : length}${tail}`
  }
  const size = humanSize(item?.size)
  return `[文件] ${name}${size === '' ? '' : `（${size}）`}${tail}`
}

function displayName(entry, isSelfOverride = null) {
  const sender = entry?.sender ?? {}
  const name = String(sender.name ?? '').trim() || String(sender.id ?? '').trim() || '未知'
  const self = isSelfOverride === null ? entry?.isSelf : isSelfOverride
  return self ? `${name}（你自己）` : name
}

/** 一条正文按单条上限截断：留开头，并在尾巴里写清省略了多少字。 */
function clipText(text, limit) {
  const body = String(text ?? '').trim().replace(/\s*\n+\s*/g, ' ')
  const max = Math.max(1, Math.round(Number(limit) || DEFAULT_MESSAGE_MAX_CHARS))
  if (body.length <= max) return body
  return `${body.slice(0, max)}…（后 ${body.length - max} 字已省略）`
}

/**
 * 估算一条消息渲染出来大概多长（整包预算用）。
 *
 * 不需要精确到字符：预算是"别把上下文灌爆"，不是对账。附件按
 * `12 + 文件名 + 20`（"（1.2 MB）→ 路径"的粗略预留）计入——
 * 这也是"附件描述行按渲染长度计入整包预算"的落法。
 */
function estimateEntryChars(entry, messageMaxChars) {
  const text = clipText(entry?.text, messageMaxChars)
  const mentions = Array.isArray(entry?.mentions) ? entry.mentions.length : 0
  const attachments = Array.isArray(entry?.attachments) ? entry.attachments : []
  let total = 6 + displayName(entry).length + text.length + mentions * 6
  for (const meta of attachments) total += 12 + String(meta?.name ?? '').length + 20
  return total
}

/**
 * 组一个包。
 *
 * 选择顺序（**最新优先**，前面卡条数、后面卡字数）：
 *   ① 只取 `seq > seen[sessionId]` 的条目 —— 已经看过的永不重投；
 *   ② 最新 `packLimit` 条是候选池（更老的消息不进上下文，`skipped` 计数）；
 *   ③ 最近那条触发消息（`triggerSeqs` 里 seq 最大的）不管多老都钉进来（`pinned`）——
 *      更早的触发消息不钉：连发点名时它们作为回复参考没有意义，钉进去还会让 packLimit 失效；
 *   ④ 在候选池里按"最新 → 最旧"累计字数，超过 `packMaxChars` 的更老消息不进包
 *      （`skippedByChars` 计数）；**最新那条至少进包**，否则一条超预算的长消息
 *      会让这个会话永远收不到东西、水位也永远推不动。
 *
 * `maxSeq` 是包内最大 seq —— 投递成功后调用方把它写进 `seen`，
 * 于是"包外那些更老的消息"也就永远不会再出现（它们 < maxSeq）。
 *
 * @param {{entries: object[], seen: object}} buf
 * @param {{sessionId: string, packLimit?: number, messageMaxChars?: number,
 *          packMaxChars?: number, triggerSeqs?: number[]}} options
 * @returns {{entries: object[], maxSeq: number, skipped: number, skippedByChars: number}}
 */
export function takePack(
  buf,
  {
    sessionId,
    packLimit = DEFAULT_PACK_LIMIT,
    messageMaxChars = DEFAULT_MESSAGE_MAX_CHARS,
    packMaxChars = DEFAULT_PACK_MAX_CHARS,
    triggerSeqs = [],
  } = {},
) {
  const session = String(sessionId ?? '').trim()
  const seen = Math.max(0, Number(buf?.seen?.[session]) || 0)
  const limit = Math.min(
    MAX_PACK_LIMIT,
    Math.max(1, Math.round(Number(packLimit) || DEFAULT_PACK_LIMIT)),
  )
  const msgLimit = Math.min(
    MAX_MESSAGE_MAX_CHARS,
    Math.max(1, Math.round(Number(messageMaxChars) || DEFAULT_MESSAGE_MAX_CHARS)),
  )
  const charBudget = Math.min(
    MAX_PACK_MAX_CHARS,
    Math.max(1, Math.round(Number(packMaxChars) || DEFAULT_PACK_MAX_CHARS)),
  )

  const fresh = entriesAfter(buf, seen)
  if (fresh.length === 0) return { entries: [], maxSeq: seen, skipped: 0, skippedByChars: 0 }

  const inLatest = new Set(fresh.slice(-limit).map((entry) => entry.seq))
  const triggers = new Set()
  for (const raw of Array.isArray(triggerSeqs) ? triggerSeqs : []) {
    const seq = toSeq(raw)
    if (seq > seen) triggers.add(seq)
  }
  // 只钉"最近的那条"触发消息：连发五次"帮我看看"，最早那几条作为回复参考没有意义，
  // 全钉进去等于让 packLimit 失效（10 条上限会被一屏点名撑爆）。
  // 真正需要钉的是"我开窗口那句已经被后来的闲聊挤到最新 N 条之外"这种情况。
  let pinSeq = 0
  for (const seq of triggers) {
    if (seq > pinSeq && fresh.some((entry) => entry.seq === seq)) pinSeq = seq
  }

  const chosen = []
  let usedChars = 0
  let budgetHit = false
  let skipped = 0
  let skippedByChars = 0

  // 最新 → 最旧：先满足"新的"，再谈"全不全"
  for (let index = fresh.length - 1; index >= 0; index -= 1) {
    const entry = fresh[index]
    const isTrigger = entry.seq === pinSeq
    const latest = inLatest.has(entry.seq)
    if (!isTrigger && !latest) {
      skipped += 1 // 比最新 N 条更老：不补读
      continue
    }
    const chars = estimateEntryChars(entry, msgLimit)
    if (isTrigger) {
      // "谁叫的我"必须留下；它在不在最新 N 条里决定要不要打标记
      chosen.push({ ...entry, pinned: !latest })
      usedChars += chars
      continue
    }
    // 最新那条至少进包（否则超预算的长消息会让水位永远推不动）
    if (chosen.length > 0 && (budgetHit || usedChars + chars > charBudget)) {
      budgetHit = true
      skippedByChars += 1
      continue
    }
    chosen.push({ ...entry, pinned: false })
    usedChars += chars
  }

  const entries = chosen.sort((a, b) => a.seq - b.seq)
  const maxSeq = entries.length > 0 ? entries[entries.length - 1].seq : seen
  return { entries, maxSeq, skipped, skippedByChars }
}

/**
 * 从包内条目里挑附件（一个包最多 `maxAttachments` 个）。
 *
 * 从**最新**往旧分配：最新那批附件最可能是"刚发给你看"的，不能因为老消息附件多
 * 就被挤掉。返回的 `ordered` 已按包的顺序（seq 升序）展开，调用方拿它一次性去下载。
 *
 * @param {object[]} entries 包内条目（takePack 的结果）
 * @param {{maxAttachments?: number}} [options]
 * @returns {{ordered: Array<{seq: number, raw: object}>, picks: Map<number, object[]>, skipped: number}}
 */
export function selectPackAttachments(entries, { maxAttachments = MAX_PACK_ATTACHMENTS } = {}) {
  const list = Array.isArray(entries) ? entries : []
  let left = Math.max(0, Math.round(Number(maxAttachments) || 0))
  let skipped = 0
  const picks = new Map()
  for (let index = list.length - 1; index >= 0; index -= 1) {
    const entry = list[index]
    const raw = Array.isArray(entry?.attachments) ? entry.attachments : []
    if (raw.length === 0) continue
    const take = Math.min(raw.length, left)
    if (take > 0) {
      picks.set(entry.seq, raw.slice(0, take))
      left -= take
    }
    skipped += raw.length - take
  }
  const ordered = []
  for (const entry of list) {
    for (const raw of picks.get(entry.seq) ?? []) ordered.push({ seq: entry.seq, raw })
  }
  return { ordered, picks, skipped }
}

/**
 * 前移某个会话的水位（只前进，不回退）。
 *
 * @returns {number} 写入后的水位
 */
export function markSeen(buf, sessionId, seq) {
  if (!buf) return 0
  const session = String(sessionId ?? '').trim()
  if (session === '') return 0
  if (!buf.seen || typeof buf.seen !== 'object') buf.seen = {}
  const current = Math.max(0, Number(buf.seen[session]) || 0)
  const value = Math.max(0, Math.round(Number(seq) || 0))
  const next = Math.max(current, value)
  buf.seen[session] = next
  return next
}

/** 清空 entries（seen 保留）：桥接重启/群重同步后不重投旧内容。 */
export function resetBuffer(buf) {
  if (buf && Array.isArray(buf.entries)) buf.entries = []
  return buf
}

/**
 * 组包文本（设计 v1 §7）。
 *
 * ```
 * [群:g20000001] 最近的群消息（seq 12-16）
 *  12  北方：今天谁有空
 *  13  写作鲸（你自己）：我在
 *  15  北方 @你：帮我看看这个
 *  16  北方 @你：顺便把昨天的也看下   ← 当前消息
 * （更早的 3 条已略过）
 *
 * 你在群里的身份：写作鲸（10000002）
 *
 * （在本群回复请调用 group_say("g20000001", 内容)；普通回复不会进群）
 * ```
 *
 * 规则：
 *   · 包内最后一条（seq 最大）标「当前消息」；
 *   · 被钉进来的超窗触发消息标「触发你的消息」；
 *   · 自己发的标「（你自己）」——它是上下文，不是新消息；
 *   · 单条正文按 `messageMaxChars` 截断（触发消息也一样，截断 ≠ 丢）；
 *   · 附件说明缩进挂在所属消息下面（由调用方先解析好放进 `attachmentLines`）；
 *   · **最后一行固定是 group_say 指引**：群回复不再自动路由（普通回复只发私聊），
 *     模型不看到这句就会以为直接回话能进群。
 *
 * @param {object} [input]
 * @param {string} [input.groupId]
 * @param {object[]} [input.entries]
 * @param {{chatId?: string, name?: string}} [input.identity] 本会话在群里的身份
 * @param {number} [input.skipped] 更老、被条数上限略过的条数
 * @param {number} [input.skippedByChars] 因整包字数预算略过的条数
 * @param {number} [input.attachmentsSkipped] 因单包附件上限没取的附件数
 * @param {Record<string, string>} [input.mentionNames] 被 @ 的成员名（非本人的 @ 用）
 * @param {number} [input.messageMaxChars] 单条正文上限
 * @returns {string}
 */
export function renderGroupPack({
  groupId,
  entries,
  identity,
  skipped = 0,
  skippedByChars = 0,
  attachmentsSkipped = 0,
  mentionNames = null,
  messageMaxChars = DEFAULT_MESSAGE_MAX_CHARS,
} = {}) {
  const list = (Array.isArray(entries) ? entries : []).slice().sort((a, b) => a.seq - b.seq)
  const group = String(groupId ?? '').trim() || '未知群'
  const currentSeq = list.length > 0 ? list[list.length - 1].seq : 0
  const first = list.length > 0 ? list[0].seq : 0
  const range = first === currentSeq ? `seq ${first}` : `seq ${first}-${currentSeq}`
  const lines = [`[群:${group}] 最近的群消息（${range}）`]
  const msgLimit = Math.min(
    MAX_MESSAGE_MAX_CHARS,
    Math.max(1, Math.round(Number(messageMaxChars) || DEFAULT_MESSAGE_MAX_CHARS)),
  )

  for (const entry of list) {
    lines.push(renderEntryLine(entry, { identity, mentionNames, currentSeq, messageMaxChars: msgLimit }))
    for (const line of Array.isArray(entry?.attachmentLines) ? entry.attachmentLines : []) {
      lines.push(`      ${line}`)
    }
  }

  const dropped = Math.max(0, Math.round(Number(skipped) || 0))
  if (dropped > 0) lines.push(`（更早的 ${dropped} 条已略过）`)
  const clipped = Math.max(0, Math.round(Number(skippedByChars) || 0))
  if (clipped > 0) lines.push(`（因字数上限略过 ${clipped} 条）`)
  const noAttachment = Math.max(0, Math.round(Number(attachmentsSkipped) || 0))
  if (noAttachment > 0) lines.push(`（还有 ${noAttachment} 个附件未取）`)

  const identityId = String(identity?.chatId ?? '').trim()
  if (identityId !== '') {
    const name = String(identity?.name ?? '').trim()
    lines.push('', `你在群里的身份：${name ? `${name}（${identityId}）` : identityId}`)
  }

  // 最后一行是**硬约束**：群回复必须显式调 group_say（自动来源路由已删除，
  // 普通回复只发私聊——模型不看到这句就会以为直接回话能进群）。
  lines.push('', `（在本群回复请调用 group_say("${group}", 内容)；普通回复不会进群）`)
  return lines.join('\n')
}

/** 包里的一行：` 12  北方 @你：正文 ← 当前消息`。 */
function renderEntryLine(entry, { identity, mentionNames, currentSeq, messageMaxChars }) {
  const identityId = String(identity?.chatId ?? '').trim()
  const senderId = String(entry?.sender?.id ?? '').trim()
  // 「你自己」只看这个会话自己的 chatId：同账号的另一个 agent 是别人，不是自己
  const selfHere = senderId !== '' && identityId !== '' && senderId === identityId
  const name = displayName(entry, selfHere)
  // 带上发送者 id：昵称会重名，id 才能分清"人"和"哪个 agent"（群主账号也是 id）
  // 「你自己」是后缀标记，id 要插在名字后面、标记前面
  const selfMark = '（你自己）'
  const baseName = name.endsWith(selfMark) ? name.slice(0, -selfMark.length) : name
  const who = senderId && senderId !== baseName
    ? `${baseName}（${senderId}）${name.endsWith(selfMark) ? selfMark : ''}`
    : name
  const names = mentionNames && typeof mentionNames === 'object' ? mentionNames : {}
  const tags = []
  for (const id of normalizeMentions(entry?.mentions)) {
    if (identityId !== '' && id === identityId) tags.push('@你')
    else tags.push(`@${String(names[id] ?? '').trim() || id}`)
  }

  const text = clipText(entry?.text, messageMaxChars) || '（无正文）'
  const mark = entry?.pinned ? '触发你的消息' : entry?.seq === currentSeq ? '当前消息' : ''
  const tail = mark === '' ? '' : `   ← ${mark}`
  return ` ${String(entry?.seq ?? 0).padStart(2, ' ')}  ${who}${tags.length > 0 ? ` ${tags.join(' ')}` : ''}：${text}${tail}`
}
