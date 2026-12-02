// 出站中继客户端。
//
// 这是 V3 桥接的传输层：不再是"被连的 HTTP 服务"，而是"主动连中继的客户端"。
//
// 职责：
//   · 连中继的 SSE，解析帧
//   · 断线指数退避重连；401/403 不重试（凭据问题，重试没用）
//   · 维护每个 chatId 的入站游标并落盘，重连带 since（否则重放会重复注入会话）
//   · 发消息用 POST /send
//
// 不依赖 DSH：可独立单测。

import fs from 'node:fs'
import path from 'node:path'

const CURSOR_SAVE_MS = 500

/**
 * @param {object} opts
 * @param {string} opts.baseUrl      中继地址，如 http://127.0.0.1:8800
 * @param {string} opts.token        role=bridge 的 token
 * @param {string} [opts.cursorFile] 入站游标落盘路径；省略则不持久化
 * @param {(frame: object) => void|Promise<void>} opts.onFrame
 * @param {(state: object) => void} [opts.onState]
 * @param {{now: () => number}} [opts.clock]
 * @param {(level: string, msg: string) => void} [opts.log]
 * @param {typeof fetch} [opts.fetchImpl]
 * @param {{baseMs?: number, maxMs?: number, sleep?: (ms:number)=>Promise<void>}} [opts.retry]
 */
export function createRelayClient(opts) {
  const {
    baseUrl,
    token,
    cursorFile = '',
    onFrame,
    onState = () => {},
    clock = { now: () => Date.now() },
    log = () => {},
    fetchImpl = fetch,
    retry = {},
  } = opts

  const baseMs = retry.baseMs ?? 1000
  const maxMs = retry.maxMs ?? 30_000
  const sleep = retry.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)))

  const base = String(baseUrl).replace(/\/+$/, '')
  const authHeader = `Bearer ${token}`

  let cursors = loadCursors()
  let running = false
  let controller = null
  let retryMs = baseMs
  let lastError = ''
  let saveTimer = null
  let connected = false

  function loadCursors() {
    if (!cursorFile) return {}
    try {
      const parsed = JSON.parse(fs.readFileSync(cursorFile, 'utf8'))
      const out = {}
      for (const [chatId, seq] of Object.entries(parsed ?? {})) {
        const n = Number(seq)
        if (Number.isFinite(n) && n >= 0) out[String(chatId)] = n
      }
      return out
    } catch {
      return {}
    }
  }

  function scheduleCursorSave() {
    if (!cursorFile || saveTimer) return
    saveTimer = setTimeout(() => {
      saveTimer = null
      try {
        fs.mkdirSync(path.dirname(cursorFile), { recursive: true })
        fs.writeFileSync(cursorFile, JSON.stringify(cursors), 'utf8')
      } catch (error) {
        log('warn', `写入站游标失败：${error?.message ?? error}`)
      }
    }, CURSOR_SAVE_MS)
    saveTimer.unref?.()
  }

  function encodeSince() {
    const parts = Object.entries(cursors)
      .filter(([, seq]) => seq > 0)
      .map(([chatId, seq]) => `${chatId}:${seq}`)
    return parts.join(',')
  }

  let lastStateKey = ''

  function state(next, extra = {}) {
    connected = next === 'connected'
    // 去重：loop 正常结束和 stop() 都会报 stopped，只报一次
    const key = `${next}:${extra.message ?? ''}`
    if (key === lastStateKey) return
    lastStateKey = key
    onState({ state: next, ...extra })
  }

  async function readStream(body) {
    const reader = body.getReader()
    const decoder = new TextDecoder()
    let buffer = ''
    try {
      while (true) {
        const { value, done } = await reader.read()
        if (done) break
        buffer += decoder.decode(value, { stream: true })
        let idx
        while ((idx = buffer.indexOf('\n\n')) >= 0) {
          const block = buffer.slice(0, idx)
          buffer = buffer.slice(idx + 2)
          for (const line of block.split('\n')) {
            // SSE 注释（: keep-alive / : connected）不产生事件
            if (!line.startsWith('data:')) continue
            const payload = line.slice(5).trim()
            if (!payload) continue
            let frame
            try {
              frame = JSON.parse(payload)
            } catch {
              log('warn', `无法解析的中继帧：${payload.slice(0, 80)}`)
              continue
            }
            if (frame.kind === 'msg' && frame.message?.chatId) {
              // 先推进游标再交给上层：即使上层抛错，也不会因重连重复投递
              cursors[frame.message.chatId] = frame.message.seq
              scheduleCursorSave()
            }
            await onFrame(frame)
          }
        }
      }
    } finally {
      try {
        await reader.cancel()
      } catch {}
    }
  }

  async function connectOnce(signal) {
    const since = encodeSince()
    const url = `${base}/events${since ? `?since=${encodeURIComponent(since)}` : ''}`
    const res = await fetchImpl(url, { headers: { Authorization: authHeader }, signal })

    if (res.status === 401 || res.status === 403) {
      const err = new Error(`中继拒绝连接（${res.status}）`)
      err.authFailed = true
      throw err
    }
    if (!res.ok) throw new Error(`中继返回 ${res.status}`)

    state('connected')
    retryMs = baseMs
    await readStream(res.body)
  }

  async function loop() {
    while (running) {
      const local = new AbortController()
      controller = local
      try {
        await connectOnce(local.signal)
        if (!running) break
        lastError = ''
        state('closed')
        log('info', '中继连接已断开，准备重连')
      } catch (error) {
        if (!running) break
        if (error?.authFailed) {
          lastError = error.message
          state('auth-failed', { message: error.message })
          log('error', `${error.message}：不再重试，请重新登录`)
          running = false
          return
        }
        if (error?.name === 'AbortError') break
        lastError = error?.message ?? String(error)
        state('error', { message: lastError })
        log('warn', `中继连接失败：${lastError}（${retryMs}ms 后重试）`)
      }
      if (!running) break
      await sleep(retryMs)
      retryMs = Math.min(retryMs * 2, maxMs)
    }
    state('stopped')
  }

  function start() {
    if (running) return
    running = true
    retryMs = baseMs
    loop()
  }

  async function stop() {
    running = false
    try {
      controller?.abort()
    } catch {}
    controller = null
    try {
      await saveNow()
    } catch {}
    state('stopped')
  }

  async function send(message) {
    const res = await fetchImpl(`${base}/send`, {
      method: 'POST',
      headers: { Authorization: authHeader, 'Content-Type': 'application/json' },
      body: JSON.stringify({ kind: 'msg', ...message }),
    })
    let body = null
    try {
      body = await res.json()
    } catch {}
    if (!body?.ok) {
      const code = body?.code ?? `http_${res.status}`
      const error = new Error(`发送失败（${code}）`)
      error.code = code
      throw error
    }
    return body
  }

  /** 拉全量状态文档（bindings / contacts / servers）。 */
  async function fetchSync() {
    const res = await fetchImpl(`${base}/sync?since_rev=0`, { headers: { Authorization: authHeader } })
    let body = null
    try {
      body = await res.json()
    } catch {}
    if (!body?.ok) {
      const code = body?.code ?? `http_${res.status}`
      const error = new Error(`拉取同步文档失败（${code}）`)
      error.code = code
      throw error
    }
    return body.doc ?? null
  }

  async function saveNow() {
    if (!cursorFile) return
    try {
      fs.mkdirSync(path.dirname(cursorFile), { recursive: true })
      fs.writeFileSync(cursorFile, JSON.stringify(cursors), 'utf8')
    } catch (error) {
      log('warn', `写入站游标失败：${error?.message ?? error}`)
    }
  }

  return {
    start,
    stop,
    send,
    fetchSync,
    get cursors() {
      return { ...cursors }
    },
    get connected() {
      return connected
    },
    get lastError() {
      return lastError
    },
  }
}
