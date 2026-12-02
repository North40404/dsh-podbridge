// 中继文件收发。
//
// 契约由 pod-relay 提供（《Pod 桥接协议 v2》§十），桥接只按契约调，不改中继：
//
//   POST /upload
//     Authorization: Bearer <bridge token>
//     Content-Type:  application/octet-stream
//     x-file-name:   <encodeURIComponent(原名)>
//     body:          原始字节（不是 multipart）
//     → 200 { ok, id, name, size, mime, buffered } / 413 { ok:false, code:'too_large' }
//
//   GET /files/<id>?token=<token>
//     → 200 文件字节 / 404 { ok:false, code:'file_not_found' }
//
// 为什么不塞进 relay-client：那边是"长连接"逻辑（SSE/重连/入站游标），
// 文件是"一问一答"，失败语义完全不同——上传失败要让调用方报错，
// 下载失败要能降级成一句文字说明，而不是把连接状态搞乱。

import fs from 'node:fs'

import { mimeOf } from './files.js'

const MIME_FALLBACK = 'application/octet-stream'

/** `x-file-name` 头：契约要求 encodeURIComponent（中文文件名也能过得了头）。 */
export function relayFileNameHeader(name) {
  return encodeURIComponent(String(name ?? ''))
}

/**
 * 从 Content-Disposition 取文件名。
 *
 * 中继可能不回这个头（我们手里还有消息里的 name 兜底），所以两种写法都认：
 *   · `filename*=UTF-8''%E5%9B%BE.png`（RFC 5987）
 *   · `filename="图.png"`（老写法，可能已编码也可能没编码）
 */
export function nameFromContentDisposition(value) {
  const header = String(value ?? '')
  if (!header) return ''
  const star = /filename\*\s*=\s*(?:UTF-8'')?([^;]+)/i.exec(header)
  if (star) {
    const raw = star[1].trim().replace(/^"|"$/g, '')
    try {
      return decodeURIComponent(raw)
    } catch {
      return raw
    }
  }
  const plain = /filename\s*=\s*"?([^";]+)"?/i.exec(header)
  if (!plain) return ''
  const raw = plain[1].trim()
  try {
    return decodeURIComponent(raw)
  } catch {
    return raw
  }
}

/**
 * 中继文件接口客户端。
 *
 * @param {object} opts
 * @param {string} opts.baseUrl  中继地址（如 http://127.0.0.1:8800）
 * @param {string} opts.token    桥接 token（role=bridge）；**不要打日志**
 * @param {typeof fetch} [opts.fetchImpl] 单测注入用
 * @param {(level: string, msg: string) => void} [opts.log]
 */
export function createRelayFiles({ baseUrl, token, fetchImpl = fetch, log = () => {} }) {
  const base = String(baseUrl ?? '').replace(/\/+$/, '')
  const auth = `Bearer ${token}`

  function failure(action, res, body) {
    const code = body?.code ?? `http_${res.status}`
    const error = new Error(`${action}失败（${code}）`)
    error.code = code
    error.status = res.status
    return error
  }

  /**
   * 上传一段字节。
   * @param {Buffer|Uint8Array|string} buffer
   * @param {string} name
   * @returns {Promise<{id: string, name: string, size: number, mime: string, buffered: boolean}>}
   */
  async function upload(buffer, name) {
    const bytes = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer ?? '')
    const fileName = String(name ?? '').trim() || 'file'
    const res = await fetchImpl(`${base}/upload`, {
      method: 'POST',
      headers: {
        Authorization: auth,
        'Content-Type': 'application/octet-stream',
        'x-file-name': relayFileNameHeader(fileName),
      },
      body: bytes,
    })
    let body = null
    try {
      body = await res.json()
    } catch {
      // 非 JSON（比如代理返回的 HTML 错误页）按状态码报错
    }
    if (!res.ok || !body?.ok) throw failure('上传', res, body)
    const id = String(body.id ?? '')
    if (!id) throw Object.assign(new Error('上传失败（中继没有返回文件 id）'), { code: 'no_file_id' })
    const meta = {
      id,
      name: String(body.name ?? fileName),
      size: Number(body.size) || bytes.length,
      mime: String(body.mime ?? mimeOf(fileName)),
      buffered: body.buffered === true,
    }
    log('info', `已上传到中继：${meta.name}（${meta.size} B，id=${meta.id}）`)
    return meta
  }

  /**
   * 下载一份文件字节。
   *
   * token 走查询串而不是 Authorization 头：中继的 <img src> 场景只能这么带（协议 §十）。
   *
   * @param {string} id 中继文件 id
   * @param {{name?: string}} [options] 消息里带的文件名（Content-Disposition 缺失时用）
   * @returns {Promise<{bytes: Buffer, name: string}>}
   */
  async function download(id, options = {}) {
    const want = String(id ?? '').trim()
    if (!want) throw Object.assign(new Error('下载失败（缺少文件 id）'), { code: 'no_file_id' })
    const url = `${base}/files/${encodeURIComponent(want)}?token=${encodeURIComponent(String(token ?? ''))}`
    const res = await fetchImpl(url, { headers: { Authorization: auth } })
    if (!res.ok) {
      let body = null
      try {
        body = await res.json()
      } catch {}
      throw failure('下载', res, body)
    }
    const bytes = Buffer.from(await res.arrayBuffer())
    const disposition =
      typeof res.headers?.get === 'function' ? res.headers.get('content-disposition') : ''
    const name =
      String(options.name ?? '').trim() ||
      nameFromContentDisposition(disposition) ||
      `file-${want}`
    return { bytes, name }
  }

  return { base, upload, download }
}

/**
 * 把已落盘的本地文件再传一份到中继，返回**客户端要用的**附件元信息。
 *
 * 为什么必须传：中继模式下客户端只会去中继的 `/files/<id>` 取文件，
 * 本地 id 它解析不了（必然 404）。
 *
 * 上传失败**抛错**，不静默回落到本地 id——那等于发了一个客户端永远下不到的文件。
 * 本地那份不删：agent 侧还要按路径读它。
 *
 * @param {object} opts
 * @param {object|null} opts.relay  createRelayFiles 实例；null = 没连中继（保持本地 id）
 * @param {object} opts.meta        files.save 返回的本地元信息（含 path）
 * @returns {Promise<{id: string, name: string, size: number, mime: string}>}
 */
export async function publishStoredFile({ relay, meta }) {
  const local = {
    id: String(meta?.id ?? ''),
    name: String(meta?.name ?? 'file'),
    size: Number(meta?.size) || 0,
    mime: String(meta?.mime ?? MIME_FALLBACK),
  }
  if (!relay) return local

  let bytes
  try {
    bytes = fs.readFileSync(meta.path)
  } catch (error) {
    throw new Error(`读取本地文件失败（${meta?.path ?? '?'}）：${error?.message ?? error}`)
  }
  const uploaded = await relay.upload(bytes, local.name)
  return {
    id: uploaded.id,
    name: uploaded.name || local.name,
    size: uploaded.size || local.size,
    mime: uploaded.mime || local.mime,
  }
}

/**
 * 解析入站附件，返回**桥接本地**的元信息（带 describe）。
 *
 * 附件的 id 有两套来源：
 *   · 旧直连客户端：id 就是桥接本地文件区的 id → `files.find` 能查到
 *   · 中继：id 是中继的文件 id → 本地必然查不到，要去中继下载再落盘
 *
 * 下载失败**不让整条消息失败**：降级成 `[附件下载失败] 文件名`，
 * 正文照常投递（用户发了一张网盘过期图，不该连他打的字也吞掉）。
 * 其它来源的未知 id 仍然判 400，保持"不接受伪造 id"的旧行为。
 *
 * @param {object} opts
 * @param {any[]} [opts.attachments] 客户端给的附件列表（元素可能是 id 或 {id,name,...}）
 * @param {'http'|'relay'} [opts.source]
 * @param {object} opts.files    createFiles 实例（find / save / describe）
 * @param {object|null} [opts.relayFiles] createRelayFiles 实例；null = 不下载
 * @param {(level: string, msg: string) => void} [opts.log]
 * @returns {Promise<{ok: boolean, error?: string, resolved: object[], degraded: object[]}>}
 */
export async function resolveInboundAttachments({
  attachments,
  source = 'http',
  files,
  relayFiles = null,
  log = () => {},
}) {
  const resolved = []
  const degraded = []

  for (const raw of Array.isArray(attachments) ? attachments : []) {
    const id = String(raw?.id ?? raw ?? '').trim()
    // 先查本地：同一条消息重复投递、或本地副本还在时，不必再走一趟网络
    const local = id ? files.find(id) : null
    if (local) {
      resolved.push({ ...local, describe: files.describe(local) })
      continue
    }

    const hintedName = String(raw?.name ?? '').trim()
    if (source === 'relay' && relayFiles && id) {
      try {
        const fetched = await relayFiles.download(id, { name: hintedName })
        const saved = files.save(fetched.bytes, fetched.name || hintedName || 'file')
        resolved.push({ ...saved, describe: files.describe(saved), relayId: id })
        log('info', `已从中继取回附件 ${id} → ${saved.name}（${saved.size} B）`)
        continue
      } catch (error) {
        const shown = hintedName || id
        log('warn', `附件下载失败（${id}）：${error?.message ?? error}`)
        const entry = {
          id,
          name: shown,
          size: Number(raw?.size) || 0,
          mime: String(raw?.mime ?? MIME_FALLBACK),
          degraded: true,
          describe: `[附件下载失败] ${shown}`,
        }
        resolved.push(entry)
        degraded.push(entry)
        continue
      }
    }

    return { ok: false, status: 400, error: 'unknown_attachment', resolved, degraded }
  }

  return { ok: true, resolved, degraded }
}
