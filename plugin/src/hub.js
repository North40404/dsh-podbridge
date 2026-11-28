// 消息中枢：分配 seq、维护最近消息、向所有已连接的客户端广播。
//
// V2（多 agent）：**每个 chatId 一条独立数轴 + 一份独立缓冲**。
//   · seq 只在对话内可比，跨对话没有共同序号（客户端按到达序/时间排，见客户端文档）
//   · 缓冲按 chat 分区：某个对话刷屏不会挤掉别的对话的历史
//   · 一个会话可对应多个 chatId（多设备），投递时由调用方逐个 publish
//
// 传输仍是单条 SSE（见 index.js），消息带 chatId，客户端自己分组。

/** 每个对话保留多少条历史，用于重连补拉。 */
const BUFFER_SIZE = 500

/**
 * @param {{clock: {now: () => number}}} args
 * @param {string} [args.defaultChatId] 没给 chatId 时落到哪个对话（兼容旧调用）
 * @param {Record<string, number>} [args.initialSeqs] 各对话的起始 seq（重启续号，避免撞号）
 * @param {(chatId: string, seq: number) => void} [args.onSeq] 每次分配后回调（用于持久化）
 * @param {number} [args.bufferSize] 每个对话的缓冲上限
 */
export function createHub({
  clock,
  defaultChatId = 'private',
  initialSeqs = {},
  onSeq = () => {},
  bufferSize = BUFFER_SIZE,
}) {
  /** chatId -> 消息数组（按 seq 递增，超出容量丢最旧）。 */
  const buffers = new Map()
  /** chatId -> 已分配到的最大 seq。 */
  const seqs = new Map()
  /** 已连接的 SSE 响应对象 -> 它用的 token（用于按设备断开）。 */
  const clients = new Map()

  for (const [chatId, value] of Object.entries(initialSeqs ?? {})) {
    const n = Math.max(0, Number(value) || 0)
    if (n > 0) seqs.set(String(chatId), n)
  }

  function normalizeChatId(value) {
    const text = String(value ?? '').trim()
    return text === '' ? defaultChatId : text
  }

  function bufferOf(chatId) {
    let list = buffers.get(chatId)
    if (!list) {
      list = []
      buffers.set(chatId, list)
    }
    return list
  }

  // 从上次的编号继续，而不是从 0 重来：
  // 否则桥接一重启，新消息的 seq 会和客户端缓存里的旧消息撞号，
  // 客户端会把它当成"重复"丢掉（表现为重启后收不到任何新消息）。
  function nextSeq(chatId) {
    const next = (seqs.get(chatId) ?? 0) + 1
    seqs.set(chatId, next)
    onSeq(chatId, next)
    return next
  }

  /** 按协议构造一条 message。 */
  function makeMessage(role, text, chatId) {
    return { chatId, seq: nextSeq(chatId), role, text: String(text ?? ''), at: clock.now() }
  }

  function writeFrame(res, frame) {
    try {
      res.write(`data: ${JSON.stringify(frame)}\n\n`)
      return true
    } catch {
      return false
    }
  }

  /**
   * 广播一条消息：先入该对话的缓冲，再推给所有客户端。
   * @param {string} role
   * @param {string} text
   * @param {{chatId?: string, attachments?: object[]}} [extra]
   * @returns {object} 刚发出的 message
   */
  function publish(role, text, extra = {}) {
    const chatId = normalizeChatId(extra?.chatId)
    const message = makeMessage(role, text, chatId)
    // 附件随消息一起推：客户端按 id 去 /files/<id> 取回
    if (Array.isArray(extra?.attachments) && extra.attachments.length > 0) {
      message.attachments = extra.attachments.map((item) => ({
        id: String(item.id ?? ''),
        name: String(item.name ?? ''),
        size: Number(item.size) || 0,
        mime: String(item.mime ?? 'application/octet-stream'),
      }))
    }
    const list = bufferOf(chatId)
    list.push(message)
    if (list.length > bufferSize) list.shift()
    for (const [res] of clients) {
      if (!writeFrame(res, { type: 'msg', message })) clients.delete(res)
    }
    return message
  }

  /**
   * 补拉：`since` 之后的消息。
   *
   * @param {number | Record<string, number>} since
   *   数字 = 只补 defaultChatId（兼容旧客户端）；对象 = 每个对话各自的游标。
   * @returns {object[] | null} 追不上（缓冲已淘汰）就回 null，由调用方发 system 提示
   */
  function backlogSince(since) {
    const map = typeof since === 'number' ? { [defaultChatId]: since } : since ?? {}
    const chats = Object.keys(map)
    if (chats.length === 0) return bufferOf(defaultChatId).slice(-50)

    const out = []
    for (const chatId of chats) {
      const list = bufferOf(chatId)
      const from = Math.max(0, Number(map[chatId]) || 0)
      if (from === 0) {
        out.push(...list.slice(-50))
        continue
      }
      const oldest = list.length > 0 ? list[0].seq : 0
      if (list.length > 0 && from + 1 < oldest) return null
      out.push(...list.filter((message) => message.seq > from))
    }
    // 跨对话合并：按时间排序；同一时间用 chatId + seq 兜底，保证稳定
    return out.sort((a, b) => a.at - b.at || a.chatId.localeCompare(b.chatId) || a.seq - b.seq)
  }

  /** 分页历史：某对话 `beforeSeq` 之前、最多 `limit` 条，按 seq 升序。 */
  function history({ chatId, beforeSeq, limit = 50 } = {}) {
    const target = normalizeChatId(chatId)
    const before =
      Number.isInteger(beforeSeq) && beforeSeq > 0 ? beforeSeq : Number.MAX_SAFE_INTEGER
    const max = Math.min(Math.max(Number(limit) || 50, 1), 100)
    return bufferOf(target)
      .filter((message) => message.seq < before)
      .slice(-max)
  }

  /** 注册一个 SSE 客户端（记下它的 token，便于按设备断开）。 */
  function addClient(res, token) {
    clients.set(res, String(token ?? ''))
  }

  function removeClient(res) {
    clients.delete(res)
  }

  /** 只断开某个 token 的连接（按设备吊销时用）。 */
  function closeByToken(token, reason) {
    const want = String(token ?? '')
    let closed = 0
    for (const [res, owner] of clients) {
      if (owner !== want) continue
      writeFrame(res, { type: 'closed', reason })
      try {
        res.end()
      } catch {
        // 已断开
      }
      clients.delete(res)
      closed += 1
    }
    return closed
  }

  function clientCount() {
    return clients.size
  }

  /** 主动断开所有客户端（插件卸载/关闭开关时用）。 */
  function closeAll(reason) {
    for (const [res] of clients) {
      writeFrame(res, { type: 'closed', reason })
      try {
        res.end()
      } catch {
        // 已断开，忽略
      }
    }
    clients.clear()
  }

  /** 某个对话的当前 seq（默认对话可省略参数）。 */
  function lastSeq(chatId = defaultChatId) {
    return seqs.get(normalizeChatId(chatId)) ?? 0
  }

  /** 所有对话的 seq 快照，用于持久化 / welcome。 */
  function lastSeqByChat() {
    return Object.fromEntries([...seqs.entries()].map(([chatId, seq]) => [chatId, seq]))
  }

  return {
    publish,
    backlogSince,
    history,
    addClient,
    removeClient,
    closeByToken,
    clientCount,
    closeAll,
    lastSeq,
    lastSeqByChat,
  }
}
