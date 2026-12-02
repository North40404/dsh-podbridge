// 中继「接入联系人」的规则（协议 v2 §3.4）。
//
// 分工（这是整个文件存在的理由）：
//   · 中继只知道「这个号接上了没有」（`attached`），不知道接到哪个会话；
//   · `chatId → sessionId` 的映射只存在桥接本地 `settings.bindings`；
//   · 所以 `POST /contacts/:chatId/bind` 的请求体里**永远不能出现 `sessionId`**——
//     会话是注入能力，跟着桥接走，不该上传。
//
// 把这三条规则放在 src/ 里而不是塞进 index.js：绑定/接入是纯逻辑，
// 能用假 fetch 直接测（index.js 的 apply 闭包测不了）。

/**
 * 中继同步下来的联系人 → 面板/投递用的行。
 *
 * `attached` 来自中继（它只知道“接上了没有”）；
 * `sessionId` 来自本地绑定表（中继不知道，也不该知道）。
 * 中继即使还带着旧的 `sessionId` 字段也不读——那是 v1 的遗产。
 */
export function mergeContactRows({ contacts, bindings } = {}) {
  const local = new Map()
  for (const row of Array.isArray(bindings) ? bindings : []) {
    const chatId = String(row?.chatId ?? '').trim()
    if (chatId) local.set(chatId, row)
  }
  const rows = []
  for (const contact of Array.isArray(contacts) ? contacts : []) {
    const chatId = String(contact?.chatId ?? '').trim()
    if (!chatId) continue
    const bound = local.get(chatId)
    rows.push({
      chatId,
      sessionId: String(bound?.sessionId ?? '').trim(),
      label: String(contact?.label ?? bound?.label ?? '').trim(),
      attached: contact?.attached === true,
    })
  }
  return rows
}

/**
 * 同一会话只能接一个号：找出已经指向该会话的**别的** chatId。
 *
 * 返回冲突行（用来拼提示「该会话已绑定 10000003，请先解除」），没有冲突返回 null。
 * 重新绑同一个 chatId 是幂等的，不算冲突。
 */
export function sessionConflict(bindings, chatId, sessionId) {
  const session = String(sessionId ?? '').trim()
  const chat = String(chatId ?? '').trim()
  if (!session) return null
  for (const row of Array.isArray(bindings) ? bindings : []) {
    const rowChat = String(row?.chatId ?? '').trim()
    const rowSession = String(row?.sessionId ?? '').trim()
    if (rowSession === session && rowChat !== chat) return row
  }
  return null
}

/** `/bind` 请求体：只有可选的 label；sessionId 是本地的事，不上传。 */
export function bindPayload(label) {
  const text = String(label ?? '').trim()
  return text === '' ? {} : { label: text }
}

/**
 * 调中继把联系人接到本桥接（不传会话）。
 *
 * @param {{baseUrl: string, token: string, accountId: string, chatId: string,
 *          label?: string, fetchImpl?: typeof fetch}} input
 * @returns {Promise<object>} 中继返回体（`{ok, chatId, attached}`）
 */
export async function requestBind({ baseUrl, token, accountId, chatId, label = '', fetchImpl }) {
  const doFetch = typeof fetchImpl === 'function' ? fetchImpl : fetch
  const base = String(baseUrl ?? '').replace(/\/+$/, '')
  const url = `${base}/accounts/${encodeURIComponent(accountId)}/contacts/${encodeURIComponent(chatId)}/bind`
  const res = await doFetch(url, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(bindPayload(label)),
  })
  let body = null
  try {
    body = await res.json()
  } catch {
    // 非 JSON 响应按失败处理，错误信息里给状态码
  }
  if (!body?.ok) {
    const error = new Error(body?.message ?? `HTTP ${res.status}`)
    error.code = body?.code ?? `http_${res.status}`
    throw error
  }
  return body
}

/**
 * 「把这个号接到这个会话」的完整前置校验 + 中继调用。
 *
 * 校验在调用中继**之前**：会话冲突是本地规则，中继上查不到，也不该查。
 *
 * @returns {Promise<object>} 中继返回体
 * @throws {Error & {code: 'session_taken'}} 会话已被别的 chatId 占用
 */
export async function bindContact({ bindings, chatId, sessionId, label = '', ...rest }) {
  const conflict = sessionConflict(bindings, chatId, sessionId)
  if (conflict) {
    const error = new Error(`该会话已绑定 ${conflict.chatId}，请先解除`)
    error.code = 'session_taken'
    throw error
  }
  return requestBind({ chatId, label, ...rest })
}
