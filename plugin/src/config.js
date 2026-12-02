// 配置：自管 settings.json。
//
// 为什么不用 `export const Config`：本地 link 安装的插件解析不到
// `@deepseek-ai/schemastery`（tick 上踩过），所以配置持久化与校验都在这里做。

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

/**
 * 分段提示的出厂文本。清空 = 不注入。
 *
 * 两个约束决定了写法：
 *   1. 上下文宝贵 → 尽可能短（48 字）
 *   2. 绑定会话也被 DSH 界面使用 → 必须用 `[chat]` 前缀限定，
 *      否则模型在 GUI 里也会打 [[split]]（那里没人解析它）
 */
export const DEFAULT_SPLIT_PROMPT =
  '消息以 [chat] 开头时可分段：断开处独占一行写 [[split]]（≤4 条，代码块/表格内不用）；否则正常回复。'

/** 出厂默认。 */
export const DEFAULTS = Object.freeze({
  enabled: false,
  /** 旧版单会话绑定；V2 起只作迁移来源，实际投递以 bindings 为准 */
  sessionId: '',
  /**
   * 会话 ↔ chatId 配对表（V2）——**唯一的身份字典**，私聊和群聊共用。
   *
   * chatId 由**中继发号**（v2 起；8 位数字，像 QQ 号），桥接只负责"这个 chatId 投给哪个会话"。
   * 同一 chatId 不能出现两行（否则投递不知给谁）。
   * 业务规则是「一个会话只接一个号」，由绑定操作（src/relay-bind.js）强制；
   * 这里只校验形状——旧文件里可能残留同会话多行，读的时候不该整份回落默认。
   *
   * 群聊不另存映射：群是**成员 chatId 的集合**，成员就在这张表里查。
   *   · 入站：群成员 ∩ 这张表 → 候选会话；
   *   · 出站：sessionId 反查 chatId → 它就是群里的发送身份。
   */
  bindings: [],
  listenPort: 8787,
  messageMaxChars: 4000,
  debounceEnabled: true,
  silenceSec: 6,
  maxWindowSec: 15,
  maxMsgs: 10,
  /**
   * 群消息的安静窗口（毫秒）。
   *
   * 群消息不再逐条注入：一条消息到达、且它能唤醒某个会话时，先等这么久；
   * 期间再有"能唤醒"的消息就顺延（有人在继续说就等他说完），窗口结束才把
   * 这段时间的群消息**组一个包**投一次。0 = 立即组包。
   *
   * 中继不需要知道它：组包完全是桥接侧的事（中继只负责存/推消息）。
   */
  groupBatchQuietMs: 4000,
  splitPrompt: DEFAULT_SPLIT_PROMPT,
  // ── 文件 ──
  /** 文件存放根目录；留空用默认值（见 filesDir） */
  fileDir: '',
  /** 单文件大小上限（MB） */
  maxFileMB: 25,
  /** 出站白名单开关：true=只允许白名单目录，false=允许任意路径（危险，需用户明示） */
  fileWhitelist: true,
  /** 出站白名单目录（换行分隔）。留空用默认：工作区 + 下载目录 */
  fileAllowDirs: '',
  /**
   * 是否开放 HTTP 发文件端点（POST /api/dsh-podbridge/send-file）。
   *
   * 默认关闭：它是给"没有模型的调用方（脚本 / 定时任务 / 服务）"用的通道，
   * 正常对话用 pod_send_file 就够了。开着等于在本机管理面上多开一个
   * "能把白名单内文件推到手机"的入口，所以默认不留。
   */
  sendFileEndpoint: false,
  // ── 中继（V3）──
  /** 中继地址；空 = 不连中继，只用调试直连 */
  relayUrl: '',
  /** 桥接 token（role=bridge），由 `POST /bridge/register` 签发 */
  relayToken: '',
  /**
   * 中继分配的 serverId。
   *
   * **v2 起是遗留字段**：中继不再发号，桥接也不再读写（读旧文件时仍接受，但不再落盘）。
   * 保留键是为了旧 settings.json 仍能通过校验，不至于整份配置回落默认。
   */
  relayServerId: '',
  /** 归属账号 id（中继侧） */
  relayAccountId: '',
})

/** 默认文件目录：`<目录>\pod-files`（非 Windows 退回家目录下 pod-files）。 */
export function defaultFileDir() {
  if (process.platform === 'win32') return 'D:\\Tool\\pod-files'
  return path.join(os.homedir(), 'pod-files')
}

/** 默认出站白名单目录：工作区 + 用户下载目录。 */
export function defaultAllowDirs() {
  const list = []
  const workspace = process.env.DSH_WORKSPACE
  if (workspace) list.push(workspace)
  // 进程当前目录：DSH 里通常是工作区，作为兜底的"工作区"
  try {
    list.push(process.cwd())
  } catch {
    // 忽略
  }
  // 不依赖 electron：测试环境里也能算出来
  list.push(path.join(os.homedir(), 'Downloads'))
  if (process.platform === 'win32') list.push('D:\\Downloads')
  return [...new Set(list.filter(Boolean))]
}

/** 数值型字段的取值范围。 */
const RANGES = {
  listenPort: [1, 65535],
  messageMaxChars: [50, 100000],
  silenceSec: [0, 60],
  maxWindowSec: [0, 300],
  maxMsgs: [1, 100],
  maxFileMB: [1, 1024],
  /** 群里"还有人在说就再等等"的窗口；0 = 立即组包，上限 60 秒 */
  groupBatchQuietMs: [0, 60_000],
}

const KNOWN = new Set(Object.keys(DEFAULTS))

/**
 * 已删除的旧配置键：群 ↔ 会话接入表。
 *
 * V2 重构后群不再是"需要单独绑会话的房间"，而是成员 chatId 的集合，
 * 会话映射一律走 `bindings`。旧 settings.json / 旧面板仍可能带着这个键：
 * 读的时候**忽略**（不报"未知配置项"，更不整份回落默认），写的时候丢弃。
 */
const LEGACY_GROUP_BINDINGS = 'groupBindings'

/**
 * 校验并归一化一次配置补丁。
 *
 * @returns {{ok: true, value: object} | {ok: false, errors: Record<string,string>}}
 */
export function validatePatch(patch) {
  const errors = {}
  const value = {}
  for (const [key, raw] of Object.entries(patch ?? {})) {
    // 旧版的群接入表：已删除的模型产物，读到就丢（见 LEGACY_GROUP_BINDINGS）
    if (key === LEGACY_GROUP_BINDINGS) continue
    if (!KNOWN.has(key)) {
      errors[key] = '未知配置项'
      continue
    }
    if (key === 'enabled') {
      if (typeof raw !== 'boolean') errors[key] = '必须是 true 或 false'
      else value[key] = raw
      continue
    }
    if (key === 'sessionId') {
      if (typeof raw !== 'string') errors[key] = '必须是字符串'
      else value[key] = raw.trim()
      continue
    }
    if (key === 'splitPrompt') {
      if (typeof raw !== 'string') errors[key] = '必须是字符串'
      else if (raw.length > 2000) errors[key] = '不能超过 2000 字'
      else value[key] = raw
      continue
    }
    if (key === 'debounceEnabled') {
      if (typeof raw !== 'boolean') errors[key] = '必须是 true 或 false'
      else value[key] = raw
      continue
    }
    if (key === 'sendFileEndpoint') {
      if (typeof raw !== 'boolean') errors[key] = '必须是 true 或 false'
      else value[key] = raw
      continue
    }
    if (key === 'fileWhitelist') {
      if (typeof raw !== 'boolean') errors[key] = '必须是 true 或 false'
      else value[key] = raw
      continue
    }
    if (key === 'bindings') {
      if (!Array.isArray(raw)) {
        errors[key] = '必须是数组'
        continue
      }
      if (raw.length > 50) {
        errors[key] = '最多 50 条配对'
        continue
      }
      const rows = []
      const seen = new Set()
      let bad = null
      for (const [index, item] of raw.entries()) {
        if (!item || typeof item !== 'object') { bad = `第 ${index + 1} 条不是对象`; break }
        const chatId = String(item.chatId ?? '').trim()
        const sessionId = String(item.sessionId ?? '').trim()
        const label = String(item.label ?? '').trim()
        if (chatId === '') { bad = `第 ${index + 1} 条缺 chatId`; break }
        if (chatId.length > 64) { bad = `第 ${index + 1} 条的 chatId 过长`; break }
        if (sessionId === '') { bad = `第 ${index + 1} 条缺会话`; break }
        if (label.length > 64) { bad = `第 ${index + 1} 条的备注过长`; break }
        if (seen.has(chatId)) { bad = `chatId「${chatId}」出现了两次`; break }
        seen.add(chatId)
        rows.push({ chatId, sessionId, label })
      }
      if (bad) errors[key] = bad
      else value[key] = rows
      continue
    }
    if (key === 'fileDir') {
      if (typeof raw !== 'string') errors[key] = '必须是字符串'
      else if (raw.length > 500) errors[key] = '路径过长'
      else value[key] = raw.trim()
      continue
    }
    if (key === 'fileAllowDirs') {
      if (typeof raw !== 'string') errors[key] = '必须是字符串'
      else if (raw.length > 4000) errors[key] = '目录列表过长'
      else value[key] = raw
      continue
    }
    if (key === 'relayUrl') {
      if (typeof raw !== 'string') errors[key] = '必须是字符串'
      else {
        const url = raw.trim()
        if (url !== '' && !/^https?:\/\/\S+$/i.test(url)) errors[key] = '必须是 http:// 或 https:// 地址（留空表示不连中继）'
        else if (url.length > 500) errors[key] = '地址过长'
        else value[key] = url.replace(/\/+$/, '')
      }
      continue
    }
    if (key === 'relayToken' || key === 'relayServerId' || key === 'relayAccountId') {
      if (typeof raw !== 'string') errors[key] = '必须是字符串'
      else if (raw.trim().length > 500) errors[key] = '过长'
      else value[key] = raw.trim()
      continue
    }
    // 兜底：没有专门分支的字段必须有数值范围，否则报错而不是崩
    const range = RANGES[key]
    if (!range) {
      errors[key] = '这个配置项缺少校验规则（插件内部错误）'
      continue
    }
    const num = Number(raw)
    const [min, max] = range
    if (!Number.isInteger(num)) {
      errors[key] = '必须是整数'
    } else if (num < min || num > max) {
      errors[key] = `必须在 ${min}~${max} 之间`
    } else {
      value[key] = num
    }
  }
  return Object.keys(errors).length > 0 ? { ok: false, errors } : { ok: true, value }
}

/**
 * 读配置。文件不存在或损坏时回落默认值，并把原因报给调用方（不静默吞）。
 */
export function loadSettings(file, log = () => {}) {
  let text
  try {
    text = fs.readFileSync(file, 'utf8')
  } catch (error) {
    if (error?.code !== 'ENOENT') log('warn', `读取 settings.json 失败：${error?.message ?? error}`)
    return { ...DEFAULTS }
  }
  let raw
  try {
    raw = JSON.parse(text.replace(/^\uFEFF/, ''))
  } catch (error) {
    log('warn', `settings.json 不是合法 JSON：${error?.message ?? error}（已回落到出厂默认）`)
    return { ...DEFAULTS }
  }
  const checked = validatePatch(raw)
  if (!checked.ok) {
    log('warn', `settings.json 校验未通过：${JSON.stringify(checked.errors)}（本次已回落到出厂默认；原文件未改动）`)
    return { ...DEFAULTS }
  }
  return { ...DEFAULTS, ...checked.value }
}

/**
 * 原子写：先写临时文件再 rename，避免半截文件。
 *
 * 写入前丢掉两个遗留键：
 *   · `relayServerId`：中继 v2 不再发号，桥接保存配置时不该把旧值抄回磁盘；
 *   · `groupBindings`：群聊模型重构后已删除（群 = 成员 chatId 的集合），
 *     旧值必须在这里彻底消失，否则每次启动都要再过滤一遍。
 * 读旧文件仍兼容（见 DEFAULTS 与 LEGACY_GROUP_BINDINGS 的说明）。
 */
export function saveSettings(file, settings) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const { relayServerId: _legacyIgnored, [LEGACY_GROUP_BINDINGS]: _legacyGroupsIgnored, ...persisted } = settings ?? {}
  const tmp = `${file}.tmp`
  fs.writeFileSync(tmp, JSON.stringify(persisted, null, 2), 'utf8')
  fs.renameSync(tmp, file)
}

/**
 * 生效的配对表 = 设置里那一张表。
 *
 * V2 之后不存在"隐式配对"：chatId 由客户端生成、由人抄进设置页，
 * 桥接不替任何人猜"该投给哪个会话"。私聊与群聊都只认这一张表
 * （群成员就是这张表里的 chatId，见 src/groups.js）。
 */
export function effectiveBindings(settings) {
  return Array.isArray(settings?.bindings) ? settings.bindings : []
}

/** 按 chatId 找配对；找不到返回 null。 */
export function bindingOf(settings, chatId) {
  const want = String(chatId ?? '').trim()
  if (want === '') return null
  return effectiveBindings(settings).find((row) => row.chatId === want) ?? null
}

/** 按会话找所有 chatId（多设备时一个会话会对应多条）。 */
export function chatIdsOf(settings, sessionId) {
  const want = String(sessionId ?? '').trim()
  if (want === '') return []
  return effectiveBindings(settings)
    .filter((row) => row.sessionId === want)
    .map((row) => row.chatId)
}
