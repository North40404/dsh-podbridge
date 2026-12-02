// dsh-podbridge —— Pod App 与 DSH 会话之间的桥接（Host 侧）。
//
// 边界：
//   · 桥接拥有**消息路径**；dsh-tick 拥有触发路径；两者互不知道
//   · 桥接不向客户端下发任何界面；客户端自带 UI
//   · 与客户端的唯一契约是《Pod 桥接协议 v1》
//
// 传输选择：用 SSE + POST 而不是 WebSocket。
//   原因：link 安装的插件解析不到 `ws` 依赖（profile 里没有这个包），
//   而 Node 自带 http 足够实现"服务端推 + 客户端发"。协议语义完全一致。

import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'

import { DEFAULTS, defaultAllowDirs, defaultFileDir, effectiveBindings, loadSettings, saveSettings, validatePatch } from './src/config.js'
import { createHub } from './src/hub.js'
import { createFiles } from './src/files.js'  // 文件存盘
import { createRelayClient } from './src/relay-client.js'
import { bindContact, mergeContactRows } from './src/relay-bind.js'
import { createRelayFiles, publishStoredFile, resolveInboundAttachments } from './src/relay-files.js'
import { extractText, renderBatch, renderInbound, splitBubbles } from './src/envelope.js'
import { appendEntry, createBuffer, describePackAttachment, markSeen, renderGroupPack, selectPackAttachments, takePack } from './src/group-buffer.js'
import {
  canWakeNow,
  checkGroupMentions,
  describeGroupMembers,
  groupSendBody,
  isGroupMessage,
  mergeGroupRows,
  normalizeGroupPackLimits,
  planGroupCandidates,
  readGroupMembersArgs,
  readGroupSayArgs,
  recordWake,
  resolveGroupToolAccess,
} from './src/groups.js'
import { createGroupRulesHandler } from './src/group-rules.js'

export const name = 'podbridge'

// sessionController 可缺省：缺席时消息收不了，但设置页仍能用（不整插件失活）。
export const inject = []

const TIME_ZONE = 'Asia/Shanghai'
const PROMPT_TIMEOUT_MS = 15_000
const BODY_LIMIT = 64 * 1024
/** 让设置页能跨源调用的响应头（与 tick 一致）。 */
const CONFIG_CORS = {
  'access-control-allow-origin': '*',
  'access-control-allow-methods': 'GET,POST,OPTIONS',
  'access-control-allow-headers': 'content-type,authorization,x-file-name',
  'cache-control': 'no-store',
}

function systemClock() {
  return { now: () => Date.now() }
}

/**
 * 群消息「缓冲 + 组包」运行器（设计 v1 §6.1 / §7）。
 *
 * 为什么抽成工厂而不是直接写在 apply() 里：安静窗口要能被测试**手动推进**——
 * 4 秒的等待没法在单测里真等，所以时钟、计时器、投递全部从外面注入。
 * apply() 里那一份用真的 setTimeout；test/group-batch.test.js 用假计时器。
 *
 * 一次唤醒的生命周期：
 *
 *   收到消息 → 进缓冲（一律进，规则不拦内容）
 *            → 逐会话判定：① 适用范围 ② 触发器 ③ 免打扰 / 每分钟频率
 *                ├ 能唤醒 → 该会话进 pending，重置安静窗口（有人继续说就顺延）
 *                └ 不能   → 只留缓冲，什么都不做（**不再逐条注入上下文**）
 *   窗口到点 → pending 里每个会话各自 takePack（最新 N 条 ∪ 触发消息）
 *            → deliver（一个回合）→ markSeen（同一个会话不重复投递）
 *
 * pending 按会话分开、seenSeq 也各一份：一个群里可以接多个 agent，
 * 它们看到的进度互不影响（缓冲的 entries 共享，没必要每条消息存多份）。
 *
 * @param {object} [options]
 * @param {{now: () => number}} [options.clock] 可注入时钟（免打扰 / 频率判定用）
 * @param {Function} [options.setTimeout] 可注入计时器（测试要能手动推进）
 * @param {Function} [options.clearTimeout]
 * @param {() => number} [options.quietMs] 安静窗口时长（读配置，热生效）
 * @param {number} [options.maxEntries] 每群环形缓冲上限
 * @param {() => boolean} [options.enabled] 桥接总开关
 * @param {(level: string, message: string) => void} [options.log]
 * @param {(input: {groupId: string, sessionId: string, plan: object, pack: object, trigger: object})
 *   => Promise<{ok: boolean, error?: string}>} [options.deliver] 真正投递一个包
 *
 * 限额（roundBudget / packLimit / messageMaxChars / packMaxChars / ratePerMinute /
 * quietHours）全部从 `group.rules.limits` 读，不在选项里重复配置一份——群规则只有
 * 一个来源，两处配置迟早对不上。
 */
export function createGroupInbound({
  clock = systemClock(),
  setTimeout: setTimer = (...args) => globalThis.setTimeout(...args),
  clearTimeout: clearTimer = (timer) => globalThis.clearTimeout(timer),
  quietMs = () => 4000,
  maxEntries = 50,
  enabled = () => true,
  log = () => {},
  deliver = async () => ({ ok: true }),
} = {}) {
  /** groupId → {buf, pending, timer, chain, limits, lastWoken} */
  const states = new Map()

  function stateOf(groupId) {
    let state = states.get(groupId)
    if (!state) {
      state = {
        buf: createBuffer(),
        pending: new Map(),
        timer: null,
        chain: null,
        // 最近一次判定时读到的限额：组包发生在窗口结束，规则可能已经改过，
        // 但用"这条消息到达时"的规则更可解释（也避免半路换预算）
        limits: normalizeGroupPackLimits(null),
        /** sessionId → 上次被唤醒的时间：单批预算不够时按"最久没说过话"排序，避免饿死 */
        lastWoken: new Map(),
      }
      states.set(groupId, state)
    }
    return state
  }

  function stopTimer(state) {
    if (!state?.timer) return
    try {
      clearTimer(state.timer)
    } catch {
      // 计时器可能已经被触发/清理
    }
    state.timer = null
  }

  function armTimer(groupId) {
    const state = stateOf(groupId)
    stopTimer(state)
    const delay = Math.max(0, Number(quietMs()) || 0)
    state.timer = setTimer(() => {
      state.timer = null
      void flush(groupId)
    }, delay)
    try {
      state.timer?.unref?.()
    } catch {
      // 假计时器返回数字，没有 unref
    }
  }

  /**
   * 安静窗口结束：把 pending 的会话各自组一个包投出去。
   *
   * 串行执行（同一个群不并发），否则同一个会话可能被组两次包、投两遍。
   */
  async function drain(groupId) {
    const state = stateOf(groupId)
    stopTimer(state)
    if (state.pending.size === 0) return { delivered: 0, skipped: 0 }

    const pending = [...state.pending.values()]
    state.pending.clear()
    const limits = state.limits
    const budget = Math.max(0, Math.round(Number(limits.roundBudget) || 0))
    // 单批预算不够时先照顾"最久没被唤醒"的会话：否则第一个会话永远排前面，
    // 后面的会话会被一直饿着（roundBudget=1 + 群里两个 agent 时最明显）。
    const orderOf = (plan) => Number(state.lastWoken.get(plan.sessionId) ?? 0)
    pending.sort((a, b) => orderOf(a) - orderOf(b))
    let delivered = 0
    let skipped = 0

    for (const plan of pending) {
      const pack = takePack(state.buf, {
        sessionId: plan.sessionId,
        packLimit: limits.packLimit,
        messageMaxChars: limits.messageMaxChars,
        packMaxChars: limits.packMaxChars,
        triggerSeqs: plan.triggerSeqs,
      })
      const trigger = plan.lastTrigger ?? { seq: 0, senderName: '未知', mentions: [] }
      const head = `群 ${groupId} #${trigger.seq || '?'} ${trigger.senderName} mentions=[${(trigger.mentions ?? []).join(',')}]`

      if (pack.entries.length === 0) {
        // 只有触发消息、但它已经被 ring 挤掉：不造包，也不怪谁
        log('info', `群 ${groupId} → 会话 ${String(plan.sessionId).slice(0, 12)} 没有可投递的新消息（seq 之后是空的）`)
        continue
      }
      if (delivered >= budget) {
        skipped += 1
        log('info', `${head} → 缓冲（round-budget 一次组包最多唤醒 ${budget} 个会话；成员 ${plan.chatId}）`)
        continue
      }

      let result
      try {
        result = await deliver({ groupId, sessionId: plan.sessionId, plan, pack, trigger, limits })
      } catch (error) {
        result = { ok: false, error: String(error?.message ?? error) }
      }
      if (!result?.ok) {
        log('warn', `群投递失败（${groupId} #${trigger.seq || '?'} → ${String(plan.sessionId).slice(0, 12)}）：${result?.error ?? '未知错误'}`)
        continue
      }
      // 投递成功才前移水位：失败时这包消息留着，下次唤醒一起带上
      markSeen(state.buf, plan.sessionId, pack.maxSeq)
      recordWake(plan.chatId, clock.now())
      state.lastWoken.set(plan.sessionId, clock.now())
      delivered += 1
      log('info', `${head} → prompt（${plan.reason}；组包 ${pack.entries.length} 条）`)
    }

    if (skipped > 0) {
      log('info', `群 ${groupId} 有 ${skipped} 个会话因单批预算没被唤醒（消息留在缓冲，下次唤醒会补上）`)
    }
    return { delivered, skipped }
  }

  /** 立即结束窗口（计时器到点、测试手动推进、卸载前都用它）。 */
  function flush(groupId) {
    const state = stateOf(groupId)
    stopTimer(state)
    const run = () => drain(groupId)
    state.chain = (state.chain ?? Promise.resolve()).then(run).catch((error) => {
      log('warn', `群组包异常（${groupId}）：${error?.message ?? error}`)
      return { delivered: 0, skipped: 0 }
    })
    return state.chain
  }

  /** 把"能唤醒的会话"放进 pending 并重置安静窗口（触发消息的 seq 记下来，组包时要钉）。 */
  function request(groupId, plans, trigger) {
    const state = stateOf(groupId)
    for (const plan of plans) {
      const sessionId = String(plan?.sessionId ?? '').trim()
      if (sessionId === '') continue
      let slot = state.pending.get(sessionId)
      if (!slot) {
        slot = {
          sessionId,
          chatId: plan.chatId,
          name: plan.name ?? '',
          reason: plan.reason ?? '',
          triggerSeqs: [],
          lastTrigger: trigger ?? null,
        }
        state.pending.set(sessionId, slot)
      }
      slot.chatId = plan.chatId
      if (plan.name) slot.name = plan.name
      slot.reason = plan.reason ?? slot.reason
      const seq = Number(trigger?.seq) || 0
      if (seq > 0 && !slot.triggerSeqs.includes(seq)) {
        slot.triggerSeqs.push(seq)
        // 触发消息只留最近 20 条：窗口再长也不会无限攒
        if (slot.triggerSeqs.length > 20) slot.triggerSeqs.shift()
      }
      if (trigger) slot.lastTrigger = trigger
    }
    if (state.pending.size > 0) armTimer(groupId)
  }

  /**
   * 处理一条群消息（唯一入口）。
   *
   * 群元信息由调用方查好传进来（桥接那边缓存着 relayGroups）：这个函数不碰 ctx，
   * 才能被单测直接调。
   */
  function handle(message, { group, bindings = [] } = {}) {
    const groupId = String(message?.chatId ?? '').trim()
    const seq = Number(message?.seq) || 0
    if (groupId === '') return { ok: false, reason: 'missing_group' }
    if (!group) {
      log('info', `群 ${groupId} #${seq || '?'} 不在同步到的群列表里，已忽略`)
      return { ok: false, reason: 'unknown_group' }
    }

    const sender = message?.sender ?? {}
    const senderName =
      String(sender?.name ?? '').trim() || String(sender?.id ?? '').trim() || '未知'
    const mentions = (Array.isArray(message?.mentions) ? message.mentions : [])
      .map((id) => String(id ?? '').trim())
      .filter(Boolean)
    const head = `群 ${groupId} #${seq || '?'} ${senderName} mentions=[${mentions.join(',')}]`

    if (!enabled()) {
      log('info', `${head} → 丢弃（桥接已关闭）`)
      return { ok: false, reason: 'disabled' }
    }

    const text = String(message?.text ?? '').trim()
    const attachments = Array.isArray(message?.attachments) ? message.attachments : []
    if (text === '' && attachments.length === 0) {
      log('info', `${head} → 丢弃（没有正文也没有附件）`)
      return { ok: false, reason: 'empty' }
    }

    const state = stateOf(groupId)
    // 群规则的限额一次读齐（含组包的两个字数闸门）。正**文超长不再丢消息**：
    // 单条上限在组包渲染时截断（触发消息也一样），丢消息等于把"叫我"的那句吞掉。
    state.limits = normalizeGroupPackLimits(group?.rules?.limits)
    // "自己"= 本机在这个群里的身份（bindings ∩ 群成员）。自己发的也进缓冲（上下文），
    // 但规则层不会拿它开回合（见 evaluateGroupTrigger）。
    const selfIds = describeGroupMembers({ group, bindings })
      .filter((member) => member.type === 'chat' && member.attached)
      .map((member) => member.id)
    const entry = appendEntry(state.buf, message, { maxEntries, selfIds })
    if (!entry) {
      log('info', `${head} → 丢弃（seq 缺失或重复，已在缓冲里）`)
      return { ok: false, reason: 'duplicate' }
    }

    const plans = planGroupCandidates({ group, bindings, message })
    if (plans.length === 0) {
      log('info', `${head} → 缓冲（没有候选：成员未接入 / 发送方就是本会话 / 被例外规则排除）`)
      return { ok: true, buffered: true, woken: 0 }
    }

    const now = clock.now()
    const suffix = (plan) => (plans.length > 1 ? `；成员 ${plan.chatId}` : '')
    const woken = []
    for (const plan of plans) {
      if (plan.action !== 'prompt') {
        log('info', `${head} → 缓冲（${bufferReasonOf(plan)}${suffix(plan)}）`)
        continue
      }
      // ③ 限额：免打扰 / 每分钟次数（只读判定；真正的记账在投递成功后）
      const gate = canWakeNow({
        chatId: plan.chatId,
        quietHours: state.limits.quietHours,
        ratePerMinute: state.limits.ratePerMinute,
        now,
      })
      if (!gate.ok) {
        log('info', `${head} → 缓冲（${gate.reason}${suffix(plan)}）`)
        continue
      }
      woken.push(plan)
    }
    if (woken.length === 0) return { ok: true, buffered: true, woken: 0 }

    request(groupId, woken, { seq, senderName, mentions })
    return { ok: true, queued: woken.length }
  }

  return {
    handle,
    flush,
    /** 等当前那次组包投完（测试用；也是"卸载前别丢消息"的把手）。 */
    settled(groupId) {
      return stateOf(groupId).chain ?? Promise.resolve()
    },
    /** 这个群里有哪些会话在等窗口结束（测试/诊断用）。 */
    pendingOf(groupId) {
      return [...stateOf(groupId).pending.keys()]
    },
    bufferOf(groupId) {
      return stateOf(groupId).buf
    },
    groupIds() {
      return [...states.keys()]
    },
    /** 群解散 / 桥接关闭：这个群的状态整份丢掉（缓冲、水位、待唤醒）。 */
    clearGroup(groupId) {
      const state = states.get(groupId)
      if (state) stopTimer(state)
      states.delete(groupId)
    },
    /** 会话断开：它不该再收到任何群包（缓冲里的 entries 留给别的会话）。 */
    dropSession(sessionId) {
      const want = String(sessionId ?? '').trim()
      if (want === '') return
      for (const state of states.values()) {
        state.pending.delete(want)
        state.lastWoken.delete(want)
        delete state.buf.seen[want]
      }
    },
    /** 配对表变了：只保留还接着的会话（其余的水位与待唤醒一起清掉）。 */
    retainSessions(sessionIds) {
      const alive = new Set([...(sessionIds ?? [])].map((id) => String(id ?? '').trim()))
      for (const state of states.values()) {
        for (const sessionId of [...state.pending.keys()]) {
          if (!alive.has(sessionId)) state.pending.delete(sessionId)
        }
        for (const sessionId of [...state.lastWoken.keys()]) {
          if (!alive.has(sessionId)) state.lastWoken.delete(sessionId)
        }
        for (const sessionId of Object.keys(state.buf.seen)) {
          if (!alive.has(sessionId)) delete state.buf.seen[sessionId]
        }
      }
    },
    clearAll() {
      for (const state of states.values()) stopTimer(state)
      states.clear()
    },
  }
}

/** 日志里的降级原因：mention-only 未命中说人话，其余原样带出。 */
function bufferReasonOf(plan) {
  const reason = String(plan?.reason ?? '')
  if (reason.includes('mention-only 未命中')) return '未点名'
  return reason || '未命中触发规则'
}

/**
 * 出站回复路由：**普通回复只发私聊**，群发言必须显式调 `group_say`。
 *
 * 为什么删掉自动来源路由（pendingSource / activeSource + turn/start 快照）：
 * 实测两次失败——群回合的回复被写进私聊漫游。不再猜"这条消息从哪来"，
 * 改成一条硬规则：
 *
 *   · 本回合调过 `group_say` → 普通回复整段丢弃（否则会跑私聊）；
 *   · 没调 → 普通回复只发私聊，群那边静默（工具没发就说明不想说）。
 *
 * 抽成工厂是为了能单测"标记 → 跳过"这条规则：apply() 里那份注入真发送器，
 * test/group-reply.test.js 注入收集器。
 *
 * @param {object} [options]
 * @param {(chatId: string, bubble: string) => Promise<void>} [options.sendPrivate]
 *   发一个私聊气泡（中继或本地 hub 由调用方决定）
 * @param {(level: string, message: string) => void} [options.log]
 */
export function createReplyRouter({ sendPrivate = async () => {}, log = () => {} } = {}) {
  /**
   * 本回合已经用 group_say 说过话的会话：sessionId → true。
   * 只影响"这一回合的普通回复"，turn/end 清掉。
   */
  const groupSaidInTurn = new Map()

  const keyOf = (sessionId) => String(sessionId ?? '').trim()

  return {
    /** group_say 成功发送后调用（标记只对这次回合有效）。 */
    markGroupSaid(sessionId) {
      const id = keyOf(sessionId)
      if (id !== '') groupSaidInTurn.set(id, true)
    },
    /** 本回合是否已经用 group_say 说过话。 */
    groupSaidInTurn(sessionId) {
      return groupSaidInTurn.get(keyOf(sessionId)) === true
    },
    /** turn/end：清标记，下一回合的普通回复照常发。 */
    endTurn(sessionId) {
      groupSaidInTurn.delete(keyOf(sessionId))
    },
    /** 桥接关闭 / 卸载：全部清掉（别把标记带到重启后的回合）。 */
    clearAll() {
      groupSaidInTurn.clear()
    },
    /**
     * 发普通回复（只走私聊；**不再按来源自动回群**）。
     *
     * @returns {boolean} 是否真的发布了（false = 本回合用过 group_say，整段跳过）
     */
    publish({ chatIds = [], text = '', sessionId = '' } = {}) {
      const id = keyOf(sessionId)
      if (id !== '' && groupSaidInTurn.get(id) === true) {
        log('info', `本回合已用 group_say 发过群消息，跳过普通回复（session=${id.slice(0, 12)}）`)
        return false
      }
      void (async () => {
        for (const chatId of chatIds ?? []) {
          for (const bubble of splitBubbles(text, 2000)) {
            try {
              await sendPrivate(chatId, bubble)
            } catch (error) {
              log('warn', `发往中继失败（${chatId}）：${error?.message ?? error}`)
            }
          }
        }
      })()
      return true
    },
  }
}

export function apply(ctx) {
  const clock = systemClock()
  const dataDir = path.join(os.homedir(), '.dsh', 'dsh-podbridge-data')
  fs.mkdirSync(dataDir, { recursive: true })

  const LOG_FILE = path.join(dataDir, 'bridge.log')
  /** 日志上限：超过就轮转成 bridge.log.1（只保留一份备份）。 */
  const LOG_MAX_BYTES = 2 * 1024 * 1024
  let logCheckedAt = 0

  function rotateLogIfNeeded() {
    const now = Date.now()
    if (now - logCheckedAt < 60_000) return
    logCheckedAt = now
    try {
      if (fs.statSync(LOG_FILE).size < LOG_MAX_BYTES) return
      const backup = `${LOG_FILE}.1`
      fs.rmSync(backup, { force: true })
      fs.renameSync(LOG_FILE, backup)
    } catch {
      // 轮转失败不影响写日志
    }
  }

  function log(level, message) {
    rotateLogIfNeeded()
    const line = `${new Date().toISOString()} [${level}] ${message}`
    try {
      fs.appendFileSync(LOG_FILE, `${line}\n`)
    } catch {
      // 日志失败不影响主流程
    }
    if (level === 'warn' || level === 'error') console.warn(`[podbridge] ${message}`)
  }

  const SETTINGS_FILE = path.join(dataDir, 'settings.json')

  let settings = loadSettings(SETTINGS_FILE, log)

  // 消息编号持久化：桥接重启后接着数，避免和客户端缓存里的旧 seq 撞号
  const HUB_STATE_FILE = path.join(dataDir, 'hub-state.json')
  // V2：每个对话各自一条数轴，持久化成 { seqs: { chatId: n } }
  // 旧文件是 { lastSeq: n }（单对话时代的产物）：无法判断归属，忽略即可。
  let persistedSeqs = {}
  try {
    const parsed = JSON.parse(fs.readFileSync(HUB_STATE_FILE, 'utf8'))
    if (parsed && typeof parsed.seqs === 'object' && parsed.seqs !== null) {
      for (const [chatId, value] of Object.entries(parsed.seqs)) {
        const n = Math.max(0, Number(value) || 0)
        if (n > 0) persistedSeqs[String(chatId)] = n
      }
    } else if (parsed?.lastSeq) {
      // 旧格式是单对话水位；V2 无法判断它属于哪个 chatId，直接忽略
      log('warn', 'hub-state.json 是旧的单对话格式，已忽略（各对话会从 1 重新开始编号）')
    }
  } catch {
    // 首次运行或文件损坏：从 0 开始
  }
  let seqSaveTimer = null
  let seqDirty = false
  function saveSeq() {
    seqDirty = true
    if (seqSaveTimer) return
    seqSaveTimer = setTimeout(() => {
      seqSaveTimer = null
      if (!seqDirty) return
      seqDirty = false
      try {
        fs.writeFileSync(HUB_STATE_FILE, JSON.stringify({ seqs: hub.lastSeqByChat() }), 'utf8')
      } catch (error) {
        log('warn', `写 hub-state.json 失败：${error?.message ?? error}`)
      }
    }, 1000)
    seqSaveTimer.unref?.()
  }
  const hub = createHub({ clock, initialSeqs: persistedSeqs, onSeq: saveSeq })

  /**
   * 中继同步下来的联系人（中继是权威）。
   *
   * 行形状 `{ chatId, sessionId, label, attached }`：
   *   · `attached` 来自中继（它只知道“接上了没有”）；
   *   · `sessionId` 来自本地 settings.bindings（中继不知道，也不该知道）。
   * 没连中继、或还没同步成功时回落本地 settings.bindings（调试直连模式）。
   */
  let relayBindings = []
  let relaySynced = false
  /**
   * 中继同步下来的群（`doc.groups` join 本机配对表后的行）。
   *
   * 与联系人同理：群名/成员/规则来自中继，成员"接到了哪个会话"只来自本机 bindings。
   * 群本身就是**成员 chatId 的集合**——没有独立的"群接入"这一层：
   * 成员接上了会话，这个群就对那个会话可用；一个成员都没接，群就只显示、不投递。
   * 没连中继或还没同步成功时为空——没有中继就没有群可谈。
   */
  let relayGroups = []

  /** 生效的配对表：有中继用中继的联系人 + 本地会话映射，否则用本地的。 */
  function bindingsNow() {
    return relaySynced ? relayBindings : effectiveBindings(settings)
  }

  /** 群号 → 中继给的群元信息（名字、成员、规则、成员接入状态）。 */
  function groupMetadataOf(groupId) {
    const want = String(groupId ?? '').trim()
    if (!want) return null
    return relayGroups.find((row) => row.groupId === want) ?? null
  }

  /** 按 chatId 找配对；找不到返回 null。 */
  function findBinding(chatId) {
    const want = String(chatId ?? '').trim()
    if (!want) return null
    return bindingsNow().find((row) => row.chatId === want) ?? null
  }

  /** 按会话找所有 chatId（多设备时一个会话对应多条）。 */
  function chatIdsFor(sessionId) {
    const want = String(sessionId ?? '').trim()
    if (!want) return []
    return bindingsNow().filter((row) => row.sessionId === want).map((row) => row.chatId)
  }

  /**
   * 默认对话：配对表的第一行。
   *
   * `/health`、`/history` 不带参数时、发文件端点不带 chatId 时用它。
   * 没有任何配对时返回空串，调用方要按"没有默认目标"处理。
   */
  function primaryChatId() {
    // 只算“真的接上了会话”的行：未接入的联系人没法投递，不能当默认目标
    const rows = bindingsNow().filter((row) => String(row.sessionId ?? '').trim() !== '')
    return rows.length > 0 ? rows[0].chatId : ''
  }

  /** 文件存储：配置改了目录/上限后重建。 */
  function makeFiles() {
    return createFiles({
      dir: String(settings.fileDir ?? '').trim() || defaultFileDir(),
      maxBytes: Math.max(1, Number(settings.maxFileMB) || 25) * 1024 * 1024,
      clock,
      log,
    })
  }
  let files = makeFiles()

  /**
   * 归档会话集合。
   *
   * `sessionController.list` 不排除归档会话，唯一来源是
   * `workspaceController.follow()` 的 baseline 帧（结构：`{type:'baseline', value:{archivedSessionIds}}`）。
   * 这里按需拉一次并缓存 30 秒——设置页打开频率很低，不值得常驻订阅。
   */
  const ARCHIVE_CACHE_MS = 30_000
  let archivedCache = { at: 0, ids: new Set() }

  async function archivedSessionIds() {
    const now = clock.now()
    if (now - archivedCache.at < ARCHIVE_CACHE_MS) return archivedCache.ids

    const workspaceController = ctx.get('workspaceController')
    if (typeof workspaceController?.follow !== 'function') return archivedCache.ids

    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), 3000)
    let iterator
    try {
      // 手动迭代，只取 baseline 一帧。不用 for await：从它里面 return 会先调
      // iterator.return()，紧随其后的 abort 可能让流内部挂起的 promise 拒绝而无人接管。
      iterator = workspaceController.follow(controller.signal)[Symbol.asyncIterator]()
      const first = await iterator.next()
      if (first?.done) return archivedCache.ids
      const frame = first.value
      if (frame?.type !== 'baseline') return archivedCache.ids
      const ids = new Set((frame.value?.archivedSessionIds ?? []).map(String))
      archivedCache = { at: now, ids }
      return ids
    } catch (error) {
      log('warn', `读取归档集合失败（沿用上次结果）：${error?.message ?? error}`)
      return archivedCache.ids
    } finally {
      try {
        await iterator?.return?.()
      } catch {
        // 迭代器已结束
      }
      clearTimeout(timer)
      controller.abort()
    }
  }

  // ── HTTP 小工具 ────────────────────────────────────────────────────────
  function sendJson(res, status, body) {
    try {
      if (res.headersSent || res.writableEnded) return
      res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', ...CONFIG_CORS })
      res.end(JSON.stringify(body))
    } catch (error) {
      log('warn', `写回响应失败（客户端可能已断开）：${error?.message ?? error}`)
    }
  }

  function readJson(req) {
    return new Promise((resolve, reject) => {
      const chunks = []
      let size = 0
      req.on('data', (chunk) => {
        size += chunk.length
        if (size > BODY_LIMIT) {
          reject(new Error('请求体过大'))
          req.destroy()
          return
        }
        chunks.push(chunk)
      })
      req.on('end', () => {
        if (chunks.length === 0) return resolve({})
        try {
          resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')))
        } catch {
          reject(new Error('请求体不是合法 JSON'))
        }
      })
      req.on('error', reject)
    })
  }

  function bearer(req) {
    const header = String(req.headers.authorization ?? '')
    return header.startsWith('Bearer ') ? header.slice(7).trim() : ''
  }

  // ── 限流：每 IP 每分钟 ──────────────────────────────────────────────────
  const RATE_PER_MIN = 60
  const PAIR_PER_MIN = 10
  const rateHits = new Map()

  function allowRate(ip, limit) {
    const now = clock.now()
    const cutoff = now - 60_000
    const list = (rateHits.get(ip) ?? []).filter((at) => at > cutoff)
    if (list.length >= limit) {
      rateHits.set(ip, list)
      return false
    }
    list.push(now)
    rateHits.set(ip, list)
    return true
  }

  function clientIp(req) {
    return String(req.socket?.remoteAddress ?? 'unknown')
  }

  // ── 投递到会话 ─────────────────────────────────────────────────────────
  /**
   * 投递文本到指定会话。
   * @returns {Promise<{ok: boolean, error?: string}>}
   */
  async function deliverToSession(sessionId, text, requestId) {
    const sessionController = ctx.get('sessionController')
    if (typeof sessionController?.prompt !== 'function') {
      return { ok: false, error: 'sessionController 不可用' }
    }
    if (!sessionId) return { ok: false, error: '未绑定会话' }
    try {
      await sessionController.prompt(
        {
          sessionId,
          requestId,
          mode: 'queue',
          content: [{ type: 'text', text }],
          clientTimeZone: TIME_ZONE,
        },
        AbortSignal.timeout(PROMPT_TIMEOUT_MS),
      )
      return { ok: true }
    } catch (error) {
      return { ok: false, error: String(error?.message ?? error) }
    }
  }

  // ── 入站聚合（V2：每个 chat 各自计时与入队）──────────────────────────────
  // 满足任一条件就把该对话攒下的消息合成一次投递：
  //   · 静默 silenceSec 秒（该对话每条新消息重置）
  //   · 窗口总时长 maxWindowSec 秒
  //   · 攒满 maxMsgs 条
  //
  // **参数是全局一套，但计时与队列按 chatId 分开**：
  // A 对话的消息不会被 B 的流量提前冲掉，也不会被 B 的静默拖住。
  /** @type {Map<string, {items: object[], windowStartAt: number, timer: any, flushing: boolean}>} */
  const inboundByChat = new Map()

  function inboundOf(chatId) {
    let state = inboundByChat.get(chatId)
    if (!state) {
      state = { items: [], windowStartAt: 0, timer: null, flushing: false }
      inboundByChat.set(chatId, state)
    }
    return state
  }

  function clearInboundTimer(state) {
    if (state.timer) {
      clearTimeout(state.timer)
      state.timer = null
    }
  }

  // ── 分段约定：注册到「每个已绑定会话」的系统提示 ────────────────────────
  //
  // 为什么不用 prompt 里附一句：上下文压缩会把那条说明压掉，模型随后就"忘了"约定。
  // 系统提示的 section **每一步都会重新装配**，压缩不掉。
  //
  // 为什么不用全局 section：`systemPrompt.section()` 注册在调用者作用域，
  // 插件在根作用域注册就会污染所有会话（包括开发会话）。
  const SPLIT_SECTION_NAME = 'podbridge-split'
  /** sessionId -> disposer */
  const splitDisposers = new Map()
  /** 已经给哪些对话附过一次兜底说明（拿不到 agent 作用域时用） */
  const hintDelivered = new Set()

  function disposeSplitSections() {
    for (const [sessionId, dispose] of splitDisposers) {
      try {
        dispose?.()
      } catch {
        // 作用域可能已随 agent 销毁
      }
      splitDisposers.delete(sessionId)
    }
  }

  function registerSplitSection(agent) {
    const sessionId = String(agent?.id ?? '')
    if (sessionId === '' || splitDisposers.has(sessionId)) return
    const promptText = String(settings.splitPrompt ?? '').trim()
    if (!promptText) return // 管理员清空了提示 → 不注入
    const target = agent?.ctx?.systemPrompt
    if (!target || typeof target.section !== 'function') return
    try {
      const dispose = target.section({ name: SPLIT_SECTION_NAME, order: 900, text: promptText }) ?? null
      splitDisposers.set(sessionId, dispose)
      log('info', `分段提示已注册到会话 ${sessionId.slice(0, 12)}（${promptText.length} 字，压缩后仍有效）`)
    } catch (error) {
      const message = String(error?.message ?? error)
      if (message.includes('already registered')) {
        // 上一代插件实例注册的 section 会在 agent 作用域里残留（旧版本没保存 disposer）。
        // 它不致命：功能仍在，只是文本是注册那一刻的版本；agent 重建后自然清理。
        // 记一个空标记：表示"这个会话已经有 section"，否则每轮都会给消息尾巴追加兜底说明。
        splitDisposers.set(sessionId, null)
        log('warn', '分段提示已存在（上一代实例残留），本次沿用旧文本；重启 DSH 或会话重建后会用新文本')
      } else {
        log('warn', `分段提示注册失败：${message}`)
      }
    }
  }

  function ensureSplitSections() {
    const agents = ctx.get('agents')
    for (const row of bindingsNow()) registerSplitSection(agents?.get?.(row.sessionId))
  }

  /** 配置里的提示文本变了 → 先撤旧的再注册新的。 */
  function refreshSplitSections() {
    const agents = ctx.get('agents')
    disposeSplitSections()
    for (const row of bindingsNow()) registerSplitSection(agents?.get?.(row.sessionId))
  }

  // 会话恢复/新建时补挂：agent 可能在插件加载之后才出现
  const offAgentCreated = ctx.on('agent/created', (agent) => {
    const sessionId = String(agent?.id ?? '')
    if (sessionId === '') return
    if (bindingsNow().some((row) => row.sessionId === sessionId)) registerSplitSection(agent)
  })

  async function flushInbound(chatId, trigger) {
    const state = inboundOf(chatId)
    clearInboundTimer(state)
    if (state.flushing) return
    const items = state.items
    state.items = []
    state.windowStartAt = 0
    if (items.length === 0) return

    state.flushing = true
    try {
      if (!settings.enabled) {
        hub.publish('system', '桥接已关闭，消息未投递', { chatId })
        return
      }
      const binding = findBinding(chatId)
      if (!binding) {
        log('warn', `对话 ${chatId} 没有配对，${items.length} 条消息未投递`)
        hub.publish('system', '这个对话没有配对到任何会话（去设置页登记 chatId）', { chatId })
        return
      }
      ensureSplitSections()
      let payload = renderBatch(items, { gapSec: settings.silenceSec })
      const fallback = String(settings.splitPrompt ?? '').trim()
      if (!splitDisposers.has(binding.sessionId) && !hintDelivered.has(chatId) && fallback) {
        payload += `\n（桥接说明，仅此一次：${fallback}）`
        hintDelivered.add(chatId)
      }
      const requestId = items[0].clientMsgId || `pod_${Date.now()}`
      const result = await deliverToSession(binding.sessionId, payload, requestId)
      if (!result.ok) {
        log('warn', `投递失败（${chatId}）：${result.error}`)
        hub.publish('system', `投递失败：${result.error}`, { chatId })
        return
      }
      log('info', `聚合投递（${chatId} ${trigger}）：${items.length} 条 → ${payload.slice(0, 50)}`)
    } catch (error) {
      log('warn', `聚合投递异常：${error?.message ?? error}`)
    } finally {
      state.flushing = false
    }
  }

  function scheduleInbound(chatId) {
    const state = inboundOf(chatId)
    clearInboundTimer(state)
    const now = clock.now()
    const silence = Math.max(0, settings.silenceSec) * 1000
    let delay = silence
    if (settings.maxWindowSec > 0) {
      const windowLeft = state.windowStartAt + settings.maxWindowSec * 1000 - now
      if (windowLeft <= 0) {
        void flushInbound(chatId, 'window')
        return
      }
      delay = Math.min(delay, windowLeft)
    }
    if (delay <= 0) {
      void flushInbound(chatId, 'immediate')
      return
    }
    state.timer = setTimeout(() => {
      void flushInbound(chatId, 'silence')
    }, delay)
    state.timer.unref?.()
    if (state.items.length >= settings.maxMsgs) void flushInbound(chatId, 'count')
  }

  function queueInbound(chatId, text, clientMsgId, attachments = []) {
    const state = inboundOf(chatId)
    if (state.items.length === 0) state.windowStartAt = clock.now()
    // 附件跟着消息一起进聚合缓冲：文本 + 附件在同一次投递里给模型
    state.items.push({ text, at: clock.now(), clientMsgId, attachments })
    // 记下入队与窗口起点，便于事后核对"静默到底从哪条算起"
    const offset = ((clock.now() - state.windowStartAt) / 1000).toFixed(1)
    log('info', `入队 ${chatId} #${state.items.length}（窗口 +${offset}s）：${text.slice(0, 30)}`)
    scheduleInbound(chatId)
  }

  /** 系统提示：有中继就发中继（role=system），否则走旧 SSE。 */
  function publishSystem(chatId, text) {
    if (relayClient && chatId) {
      relayClient.send({ chatId, text, role: 'system' }).catch((error) => {
        log('warn', `系统提示发往中继失败：${error?.message ?? error}`)
      })
      return
    }
    hub.publish('system', text, chatId ? { chatId } : {})
  }

  // ── 入站消息：HTTP 直连与中继共用 ─────────────────────────────────────
  /** 已处理的 clientMsgId → 时间；只用于去重（防 bug 循环刷屏）。 */
  const seen = new Map()
  const SEEN_TTL_MS = 60 * 60_000

  /**
   * 所有入站消息的唯一入口。
   *
   * 为什么要抽出来：V3 有两条入站路径（旧 HTTP 直连、中继帧）。
   * 校验/去重/聚合只写一份，避免两条路各写一套、迟早不一致。
   *
   * @param {{chatId: string, text: string, clientMsgId?: string, attachments?: any[], source?: 'http'|'relay'}} input
   * @returns {Promise<{ok: boolean, status?: number, error?: string, hint?: string, delivered?: boolean, queued?: boolean, duplicate?: boolean, chatId?: string}>}
   */
  async function ingestInbound({ chatId, text, clientMsgId, attachments, source = 'http' }) {
    const chat = String(chatId ?? '').trim()
    const binding = chat === '' ? null : findBinding(chat)
    if (!binding) {
      return {
        ok: false,
        status: 400,
        error: 'unknown_chat',
        hint: chat === ''
          ? '客户端没有带 chatId（联系人资料页能看到自己的 chatId）'
          : `对话「${chat}」没有在桥接设置里登记`,
      }
    }
    if (String(binding.sessionId ?? '').trim() === '') {
      // 中继上联系人存在，但本地还没把它接到会话：这不是 404，是“未接入”
      return {
        ok: false,
        status: 409,
        error: 'not_attached',
        hint: `「${chat}」还没有接到 DSH 会话：在「Pod 桥接」里给它选一个会话并绑定`,
      }
    }

    // 附件：先查本地文件区（防止客户端伪造任意路径）；中继消息的 id 在**中继**上，
    // 本地查不到就下载一份落盘。下载失败降级成文字说明，不连累正文。
    const attachmentResult = await resolveInboundAttachments({
      attachments,
      source,
      files,
      relayFiles: source === 'relay' ? relayFileApi() : null,
      log,
    })
    if (!attachmentResult.ok) {
      return { ok: false, status: 400, error: attachmentResult.error }
    }
    const resolved = attachmentResult.resolved

    if (text === '' && resolved.length === 0) return { ok: false, status: 400, error: 'empty' }

    if (clientMsgId && seen.has(clientMsgId)) {
      log('info', `重复 ${clientMsgId}，已忽略`)
      return { ok: true, duplicate: true, delivered: false }
    }
    if (clientMsgId) seen.set(clientMsgId, clock.now())
    for (const [id, at] of seen) {
      if (clock.now() - at > SEEN_TTL_MS) seen.delete(id)
    }

    if (!settings.enabled) {
      publishSystem(chat, '桥接已关闭，消息未投递')
      return { ok: true, delivered: false }
    }
    if (text.length > settings.messageMaxChars) {
      publishSystem(chat, `消息超过 ${settings.messageMaxChars} 字，未投递`)
      return { ok: true, delivered: false }
    }

    // 回显只给旧 SSE 客户端：中继已经广播给所有设备了，再发一次会重复
    if (source !== 'relay') hub.publish('user', text, { chatId: chat, attachments: resolved })

    if (!settings.debounceEnabled) {
      const delivered = await deliverToSession(
        binding.sessionId,
        renderInbound(text),
        clientMsgId || `pod_${Date.now()}`,
      )
      if (!delivered.ok) {
        log('warn', `投递失败（${chat}）：${delivered.error}`)
        publishSystem(chat, `投递失败：${delivered.error}`)
        return { ok: true, delivered: false, error: delivered.error }
      }
      log('info', `已投递 ${clientMsgId || '(no id)'}：${text.slice(0, 40)}`)
      return { ok: true, delivered: true }
    }

    // 聚合模式：先进缓冲，窗口结束后统一投递
    queueInbound(chat, text, clientMsgId, resolved)
    return { ok: true, queued: true, chatId: chat }
  }

  // ── 中继（V3：出站连接）────────────────────────────────────────────────
  // 配了 relayUrl + relayToken 就走中继；都没配就只保留旧直连（调试/过渡）。
  // 原则：同时只走一条数据路径，避免同一条消息发两遍。
  const RELAY_CURSOR_FILE = path.join(dataDir, 'relay-cursors.json')
  let relayClient = null
  let relayState = { state: 'off', message: '' }

  /**
   * 出站回复路由：普通回复只发私聊；群发言必须显式走 `group_say`。
   *
   * 自动来源路由（pendingSource / activeSource + turn/start 快照）已删除：
   * 实测两次把群回复写进私聊漫游。群回合里调过 group_say 的，普通回复整段丢弃。
   */
  const replyRouter = createReplyRouter({
    log,
    sendPrivate: async (chatId, bubble) => {
      if (relayClient) {
        await relayClient.send({ chatId, text: bubble })
        return
      }
      hub.publish('agent', bubble, { chatId })
    },
  })

  function relayConfigured() {
    return Boolean(String(settings.relayUrl ?? '').trim() && String(settings.relayToken ?? '').trim())
  }

  /**
   * 中继文件接口（/upload、/files/<id>）。
   *
   * 没连中继时返回 null：文件只在本地那一套里转，行为与旧版一致。
   * 每次新建实例是廉价的（没有连接/缓存），省得在重连、换 token 时维护生命周期。
   */
  function relayFileApi() {
    const baseUrl = String(settings.relayUrl ?? '').trim()
    const token = String(settings.relayToken ?? '').trim()
    if (!relayClient || !baseUrl || !token) return null
    return createRelayFiles({ baseUrl, token, log })
  }

  /**
   * 把本地文件再传一份到中继，返回消息里该用的附件元信息。
   *
   * 本地那份不删（agent 侧还要按路径读）；但消息里的 id 必须是中继的，
   * 否则中继模式下的客户端去 /files/<localId> 必然 404。
   */
  function publishFileToRelay(meta) {
    return publishStoredFile({ relay: relayFileApi(), meta })
  }

  /**
   * 把「附件 + 说明」发到一个对话。
   *
   * 有中继就走中继：中继模式下的客户端只连中继，本地 SSE 那条路它收不到。
   * 没中继（调试直连）仍走 hub。
   */
  async function sendAgentFile(chatId, caption, attachment) {
    if (relayClient) {
      await relayClient.send({ chatId, text: caption, attachments: [attachment] })
      return
    }
    hub.publish('agent', caption, { chatId, attachments: [attachment] })
  }

  /**
   * 群消息的唯一出口：只有 `group_say` 工具会走到这里。
   *
   * 不再有"自动回复"这条路径（自动来源路由已删除）：群里的回答必须由 agent 显式调
   * group_say 发出，普通回复只发私聊。
   *
   * 必须带 `senderChatId`（群绑定里的身份 chatId）——中继靠它填 sender，
   * 群里才知道这话是哪个 agent 说的。群消息只走中继：没有中继就没有群。
   *
   * @param {{groupId: string, senderChatId: string, text: string, mentions?: string[]}} input
   * @returns {Promise<object>} 中继返回体（含 seq）
   */
  async function sendGroupMessage({ groupId, senderChatId, text, mentions }) {
    if (!relayClient) {
      const error = new Error('还没连中继，群消息发不出去')
      error.code = 'no_relay'
      throw error
    }
    return relayClient.send(groupSendBody({ groupId, senderChatId, text, mentions }))
  }

  function startRelay() {
    if (relayClient || !relayConfigured()) return
    relayClient = createRelayClient({
      baseUrl: settings.relayUrl,
      token: settings.relayToken,
      cursorFile: RELAY_CURSOR_FILE,
      log,
      onState: (next) => {
        relayState = next
        const level = next.state === 'error' || next.state === 'auth-failed' ? 'warn' : 'info'
        log(level, `中继状态：${next.state}${next.message ? `（${next.message}）` : ''}`)
        if (next.state === 'connected') void refreshRelayBindings()
      },
      onFrame: handleRelayFrame,
    })
    relayClient.start()
    log('info', `连接中继：${settings.relayUrl}（账号 ${settings.relayAccountId || '?'}）`)
  }

  function stopRelay() {
    if (!relayClient) return
    const closing = relayClient
    relayClient = null
    relayState = { state: 'stopped', message: '' }
    // 断开后回落到本地 bindings（调试直连模式），别继续用中继的旧缓存
    relaySynced = false
    relayBindings = []
    relayGroups = []
    // 没有中继就没有群：缓冲里的东西也不可能再补齐，整份丢掉
    groupInbound.clearAll()
    closing.stop().catch(() => {})
  }

  /**
   * 群消息入站（设计 v1 §6.1 / §7）：**缓冲 + 组包**，不再逐条注入上下文。
   *
   * 群不是"接在哪个会话上"，而是"成员 chatId ∩ 本地 bindings"：
   * 一条群消息可能同时被多个会话听到（全员响应时），每个会话的唤醒与水位各自独立。
   *
   * 分工：
   *   · 规则判定（① 适用范围 ② 触发器 ③ 限额）：src/groups.js 的 planGroupCandidates /
   *     canWakeNow —— 顺序固定、纯函数；
   *   · 缓冲、安静窗口、组包：createGroupInbound（本文件的工厂，时钟/计时器可注入）；
   *   · 一个包长什么样、附件怎么解析：deliverGroupPack（下面）。
   *
   * 消息**一律进缓冲**：不唤醒只意味着"不进上下文"，不意味着"没收到"。
   * 客户端永远不做这个判定（它没有唤醒 agent 的能力）。
   */
  const groupInbound = createGroupInbound({
    clock,
    // 4 秒（默认）：有人在继续说就顺延，停了才组包
    quietMs: () => Number(settings.groupBatchQuietMs) || 0,
    maxEntries: 50,
    enabled: () => settings.enabled === true,
    log,
    deliver: deliverGroupPack,
  })

  /**
   * 投一个群包到一个会话（组包的唯一出口）。
   *
   * 附件在**这一层**一次性解析：先从包里挑附件（单包最多 10 个，从最新的往前分），
   * 再合成一次 resolveInboundAttachments——不唤醒、没进包的消息一条都不下载。
   * 下载失败只降级成文字（`[附件下载失败] 名称`），不连累正文。
   *
   * @returns {Promise<{ok: boolean, error?: string}>}
   */
  async function deliverGroupPack({ groupId, sessionId, plan, pack, trigger, limits }) {
    const group = groupMetadataOf(groupId)
    const mentionNames = {}
    for (const member of Array.isArray(group?.members) ? group.members : []) {
      if (member?.id) mentionNames[member.id] = String(member?.name ?? '')
    }
    const identity = {
      chatId: plan.chatId,
      name: plan.name || mentionNames[plan.chatId] || '',
    }

    // 先把包内条目的附件挑出来（单包上限 10 个），再一次性解析
    const picked = selectPackAttachments(pack.entries)
    const linesBySeq = new Map()
    if (picked.ordered.length > 0) {
      const resolved = await resolveInboundAttachments({
        attachments: picked.ordered.map((item) => item.raw),
        source: 'relay',
        files,
        relayFiles: relayFileApi(),
        log,
      })
      if (!resolved.ok) log('warn', `群附件解析失败（${groupId}）：${resolved.error}`)
      const resolvedList = resolved.ok ? resolved.resolved : []
      let cursor = 0
      for (const item of picked.ordered) {
        const hit = resolvedList[cursor++] ?? null
        // 元信息（含 duration）来自消息，路径/大小来自下载结果；下载失败保留降级行
        const merged = hit ? { ...item.raw, ...hit } : { ...item.raw, degraded: true }
        const line = describePackAttachment(merged)
        if (!linesBySeq.has(item.seq)) linesBySeq.set(item.seq, [])
        linesBySeq.get(item.seq).push(line)
      }
    }
    const entries = pack.entries.map((entry) => ({
      ...entry,
      attachmentLines: linesBySeq.get(entry.seq) ?? [],
    }))

    const text = renderGroupPack({
      groupId,
      entries,
      identity,
      skipped: pack.skipped,
      skippedByChars: pack.skippedByChars,
      attachmentsSkipped: picked.skipped,
      mentionNames,
      // 用"这条消息到达时"的规则渲染，和 takePack 的选择口径保持一致
      messageMaxChars: limits?.messageMaxChars ?? normalizeGroupPackLimits(group?.rules?.limits).messageMaxChars,
    })
    if (String(text ?? '').trim() === '') return { ok: false, error: '组包为空' }

    // 注意：这里**不记录来源**。群回复不能自动路由（见 createReplyRouter），
    // 组包里已经明确写了"回复必须调 group_say"。
    const requestId = `group_${groupId}_${pack.maxSeq}_${plan.chatId}`
    const result = await deliverToSession(sessionId, text, requestId)
    if (!result.ok) {
      log('warn', `群投递失败（${groupId} #${trigger?.seq ?? '?'} → ${String(sessionId).slice(0, 12)}）：${result.error}`)
    }
    return result
  }

  /** 群消息入口：查群元信息，交给组包器（判定、缓冲、窗口都在那边）。 */
  async function handleGroupMessage(message) {
    const groupId = String(message?.chatId ?? '').trim()
    return groupInbound.handle(message, {
      group: groupMetadataOf(groupId),
      bindings: bindingsNow(),
    })
  }

  async function handleRelayFrame(frame) {
    if (frame.kind === 'state') {
      // 中继说"有变化"，去拉一次全量（绑定表、联系人）
      void refreshRelayBindings()
      return
    }
    if (frame.kind === 'msg' && frame.message) {
      const message = frame.message
      // 群消息走单独的判定路径（kind=group 或 g 前缀群号）：
      // 它不该套用私聊的「role=user 才投递」，因为群里的人/agent 都可能发。
      if (isGroupMessage(message)) {
        if (!relaySynced) await refreshRelayBindings()
        await handleGroupMessage(message)
        return
      }
      // 只投递用户消息：agent 的消息是中继给其他设备的回显，回投会自激
      if (message.role !== 'user') return
      // 刚连上时绑定表还没同步完，先拉一次再投递——否则会误报 unknown_chat
      if (!relaySynced) await refreshRelayBindings()
      const result = await ingestInbound({
        chatId: message.chatId,
        text: String(message.text ?? ''),
        clientMsgId: '',
        // 中继转发的附件 id 属于中继：ingestInbound 会按 source=relay 去下载
        attachments: Array.isArray(message.attachments) ? message.attachments : [],
        source: 'relay',
      })
      if (!result.ok) log('warn', `中继消息未投递（${message.chatId}）：${result.error}`)
      return
    }
    if (frame.kind === 'closed') {
      log('warn', `中继主动断开：${frame.reason ?? '未说明'}`)
      return
    }
    if (frame.kind === 'error') {
      log('warn', `中继错误：${frame.code ?? '?'} ${frame.message ?? ''}`)
    }
  }

  /**
   * 普通回复统一从这里出去：**只发私聊**。
   *
   * 群发言不再自动路由（自动来源路由已删除），必须由 agent 显式调用 group_say：
   *   · 本回合调过 group_say → 这里整段跳过（否则群回复会跑进私聊漫游）；
   *   · 没调 → 只发私聊，群那边静默。
   *
   * 串行发送，避免气泡乱序。
   */
  function publishAgentBubbles(chatIds, text, sessionId = '') {
    replyRouter.publish({ chatIds, text, sessionId })
  }

  /**
   * 从中继拉联系人 + 群，和本地配对表合成"可展示 + 可投递"的两张表。
   *
   * 中继给的只有 `{chatId, label, attached}` 和 `{groupId, name, members, rules}`；
   * 会话在旁边那张本地配对表里，所以这里必须 join，不能指望中继告诉我们
   * "这个号/这个群的成员属于哪个会话"。
   *
   * 顺序有讲究：先算联系人表（它是生效的配对表），再用它 join 群——
   * 这样"群成员是否已接入"和实际投递用的是同一份映射，不会出现两套说法。
   */
  async function refreshRelayBindings() {
    if (!relayClient) return
    try {
      const doc = await relayClient.fetchSync()
      const contacts = Array.isArray(doc?.contacts) ? doc.contacts : []
      const groups = Array.isArray(doc?.groups) ? doc.groups : []
      relayBindings = mergeContactRows({ contacts, bindings: effectiveBindings(settings) })
      relayGroups = mergeGroupRows({
        groups,
        bindings: relayBindings,
        accountId: settings.relayAccountId,
      })
      relaySynced = true
      // 群被解散/退出：它那份缓冲与水位没有意义了（重建同名群也不该续上旧内容）
      const alive = new Set(relayGroups.map((row) => row.groupId))
      for (const groupId of groupInbound.groupIds()) {
        if (!alive.has(groupId)) {
          groupInbound.clearGroup(groupId)
          log('info', `群 ${groupId} 已不在中继的群列表里，丢弃它的缓冲`)
        }
      }
      const attached = relayBindings.filter((row) => row.attached).length
      const joined = relayGroups.filter((row) => row.attached).length
      log(
        'info',
        `已从中继同步 ${relayBindings.length} 个联系人（${attached} 个已接入）、${relayGroups.length} 个群（${joined} 个有已接入的成员）`,
      )
    } catch (error) {
      log('warn', `拉取联系人失败：${error?.message ?? error}`)
    }
  }

  /**
   * 把「这个号接到这个会话」落地：先本地校验会话是否已被占用，再让中继标 attached，
   * 最后把 chatId → sessionId 写进本机 settings.bindings（这层映射中继不知道）。
   *
   * 群聊不需要单独接入：成员号接上了会话，群消息自然就投到那个会话
   * （"已接入的群"是这条绑定 + 中继群成员 join 出来的结果）。
   *
   * `label` 可选：不传就不改中继上的联系人名字（app 建的号通常已经有名字）。
   */
  async function bindOnRelay(chatId, sessionId, label = '') {
    if (!relayClient) throw new Error('还没连中继')
    const knownLabel = relayBindings.find((row) => row.chatId === chatId)?.label ?? ''
    const body = await bindContact({
      baseUrl: settings.relayUrl,
      token: settings.relayToken,
      accountId: settings.relayAccountId,
      chatId,
      sessionId,
      label,
      bindings: effectiveBindings(settings),
    })
    // 中继只记 attached；映射写本机（同一个 chatId 改了会话就替换那一行）
    const rows = effectiveBindings(settings).filter((row) => row.chatId !== chatId)
    rows.push({ chatId, sessionId, label: String(label || knownLabel).trim() })
    settings = { ...settings, bindings: rows }
    saveSettings(SETTINGS_FILE, settings)
    await refreshRelayBindings()
    return body
  }

  /**
   * 用账号密码登录中继并注册本桥接，结果写进 settings。
   * 只在面板点「连接」时调用；token 落盘，密码不落盘。
   */
  async function relayLogin({ url, accountId, password, serverName }) {
    const checked = validatePatch({ relayUrl: url })
    if (!checked.ok) throw Object.assign(new Error(checked.errors.relayUrl), { code: 'invalid_relay_url' })
    const base = checked.value.relayUrl
    if (!base) throw Object.assign(new Error('请先填中继地址'), { code: 'invalid_relay_url' })

    const loginRes = await fetch(`${base}/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ accountId, password }),
    })
    const login = await loginRes.json().catch(() => null)
    if (!login?.ok) throw Object.assign(new Error(login?.message ?? '登录失败'), { code: login?.code ?? 'login_failed' })

    const bridgeRes = await fetch(`${base}/bridge/register`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${login.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: serverName || 'Pod 桥接' }),
    })
    const bridge = await bridgeRes.json().catch(() => null)
    if (!bridge?.ok) throw Object.assign(new Error(bridge?.message ?? '桥接注册失败'), { code: bridge?.code ?? 'bridge_failed' })

    settings = {
      ...settings,
      relayUrl: base,
      relayToken: bridge.token,
      relayAccountId: login.accountId,
    }
    saveSettings(SETTINGS_FILE, settings)
    stopRelay()
    startRelay()
    log('info', `已连接中继：${base}（账号 ${login.accountId}）`)
    return { accountId: login.accountId }
  }

  /** 解除：把中继上这个联系人软删（号不回收，历史漫游还在），并删掉本机映射。 */
  async function unbindOnRelay(chatId) {
    if (!relayClient) throw new Error('还没连中继')
    const base = String(settings.relayUrl).replace(/\/+$/, '')
    // 用 /detach 而不是 DELETE：解除接入只把这个号从桥接上摘下来，
    // 联系人和号都留在中继上（app 里还能看到「未接入」）。删联系人是另一件事。
    const url = `${base}/accounts/${encodeURIComponent(settings.relayAccountId)}/contacts/${encodeURIComponent(chatId)}/detach`
    const res = await fetch(url, {
      method: 'POST',
      headers: { Authorization: `Bearer ${settings.relayToken}` },
    })
    let body = null
    try {
      body = await res.json()
    } catch {}
    if (!body?.ok) {
      const error = new Error(body?.message ?? `HTTP ${res.status}`)
      error.code = body?.code
      throw error
    }
    // 会话映射在本机：解除了就把这行删掉，否则这个会话会被一条死号占着、
    // 想换号时会一直报「该会话已绑定 xxx」
    const before = effectiveBindings(settings)
    const rows = before.filter((row) => row.chatId !== chatId)
    const removed = before.find((row) => row.chatId === chatId)
    if (rows.length !== before.length) {
      settings = { ...settings, bindings: rows }
      saveSettings(SETTINGS_FILE, settings)
    }
    // 会话在这个群里已经没有身份了：安静窗口到点时不该再给它投群包
    if (removed?.sessionId && !rows.some((row) => row.sessionId === removed.sessionId)) {
      groupInbound.dropSession(removed.sessionId)
    }
    await refreshRelayBindings()
    return body
  }

  /** 断开中继：清掉凭据并停连，回到直连模式（本地 bindings 原样保留）。 */
  function relayLogout() {
    settings = { ...settings, relayUrl: '', relayToken: '', relayAccountId: '' }
    saveSettings(SETTINGS_FILE, settings)
    stopRelay()
    log('info', '已断开中继，回到直连模式')
  }

  // ── 客户端服务面（自有端口）────────────────────────────────────────────

  async function handleClientRequest(req, res) {
    const url = new URL(req.url ?? '/', 'http://localhost')
    if (req.method === 'OPTIONS') {
      res.writeHead(204, CONFIG_CORS)
      res.end()
      return
    }

    if (url.pathname === '/health') {
      const rows = bindingsNow()
      sendJson(res, 200, {
        ok: true,
        enabled: settings.enabled,
        bound: rows.length > 0,
        chats: rows.length,
        clients: hub.clientCount(),
        lastSeq: hub.lastSeq(primaryChatId()),
        lastSeqByChat: Object.fromEntries(
          bindingsNow().map((row) => [row.chatId, hub.lastSeq(row.chatId)]),
        ),
      })
      return
    }

    // 其余直连接口（/pair /events /history /upload /files /send）已删除：
    // 客户端现在只走中继，这个端口只剩本机调试用的 /health。
    sendJson(res, 404, { ok: false, error: 'not_found', hint: '直连接口已移除，客户端请连中继' })
  }

  // ── 自有 HTTP 服务 ──────────────────────────────────────────────────────
  let server = null
  let listeningPort = 0
  /** 非空表示这次没监听成功（设置页会用红字提示） */
  let listenError = ''

  /**
   * 关掉上一代实例残留的监听。
   *
   * 为什么需要：插件重载时 dispose 不一定触发（实测日志里从没出现"已卸载"），
   * 旧代的 http.Server 会一直占着 8787，新代 listen 必然 EADDRINUSE。
   * 所以把 server 挂到 globalThis 上，新代启动前主动关掉它。
   */
  function takeOverPreviousServer() {
    const previous = globalThis.__podbridgeLive
    if (!previous) return false
    globalThis.__podbridgeLive = null
    try {
      previous.closeAll?.()
    } catch {
      // 旧代可能已失效
    }
    try {
      previous.server?.closeAllConnections?.()
    } catch {
      // 同上
    }
    try {
      previous.server?.close()
    } catch {
      // 同上
    }
    return true
  }

  function startServer() {
    if (server) return
    if (takeOverPreviousServer()) log('info', '已接管上一代实例的监听（重载残留）')
    server = http.createServer((req, res) => {
      handleClientRequest(req, res).catch((error) => {
        log('warn', `请求处理异常：${error?.message ?? error}`)
        sendJson(res, 500, { ok: false, error: String(error?.message ?? error) })
      })
    })
    // 重载插件时旧监听可能还没释放（Windows 上尤其明显）。
    // 这里给足 15 秒：SSE 是长连接，旧实例释放端口需要时间。
    let listenRetries = 0
    listenError = ''
    server.on('error', (error) => {
      if (error?.code === 'EADDRINUSE' && listenRetries < 15) {
        listenRetries += 1
        if (listenRetries === 1) log('warn', `端口 ${settings.listenPort} 被占用，开始重试（最多 15 次）…`)
        setTimeout(() => {
          try {
            server.listen(settings.listenPort, '127.0.0.1')
          } catch {
            // 下次 error 事件再试
          }
        }, 1000)
        return
      }
      listenError = `端口 ${settings.listenPort} 被占用（${error?.message ?? error}）`
      log('error', `监听 ${settings.listenPort} 失败：${error?.message ?? error}`)
    })
    server.listen(settings.listenPort, '127.0.0.1', () => {
      listeningPort = settings.listenPort
      listenError = ''
      // 供下一代接管（dispose 不保证触发，见 takeOverPreviousServer）
      globalThis.__podbridgeLive = {
        server,
        closeAll: () => hub.closeAll('replaced'),
      }
      log('info', `桥接服务已启动：http://127.0.0.1:${listeningPort}（仅本机调试）`)
    })
  }

  function stopServer() {
    if (!server) return
    hub.closeAll('server-shutdown')
    // 关键：SSE 是长连接，只 close() 会一直等连接结束，端口释放不掉，
    // 重载插件时新实例就会 EADDRINUSE。先强制断开所有连接。
    const closing = server
    try {
      closing.closeAllConnections?.()
    } catch {
      // 老版本 Node 没有这个方法，退回普通 close
    }
    closing.close()
    if (globalThis.__podbridgeLive?.server === closing) globalThis.__podbridgeLive = null
    server = null
    listeningPort = 0
  }

  // 服务**始终监听**：总开关只控制"要不要投递"，不控制能不能连。
  // 否则关着开关时客户端连配对都做不了，而配对恰恰是开启前的准备工作。
  startServer()
  // 配了中继就连（没配就是纯直连，行为与旧版一致）
  startRelay()

  // 出站工具：让模型能把本地文件发到客户端
  registerSendFileTool()
  // 群聊工具：group_say / group_members（只在已接入的群里可用）
  registerGroupTools()

  // ── 管理面（DSH 设置页用）──────────────────────────────────────────────
  const CONFIG_PATH = '/api/dsh-podbridge/config'
  const SESSIONS_PATH = '/api/dsh-podbridge/sessions'
  const SEND_FILE_PATH = '/api/dsh-podbridge/send-file'
  const BIND_PATH = '/api/dsh-podbridge/bind'
  const RELAY_LOGIN_PATH = '/api/dsh-podbridge/relay-login'
  const UNBIND_PATH = '/api/dsh-podbridge/unbind'
  const RELAY_LOGOUT_PATH = '/api/dsh-podbridge/relay-logout'
  // 群收发规则的写入入口：中继只存不执行，但 token 不下发面板，
  // 所以面板提交到这里，由桥接带 relay token 转发到中继。
  const GROUP_RULES_PATH = '/api/dsh-podbridge/group-rules'

  function currentConfig() {
    return {
      enabled: settings.enabled,
      // 旧字段：只读镜像，V2 起投递以 bindings 为准
      sessionId: settings.sessionId,
      bindings: bindingsNow(),
      // 群：中继给元信息、本机给成员接入状态，已 join（只读展示；接入在 bindings 里做）
      groups: relayGroups,
      listenPort: settings.listenPort,
      messageMaxChars: settings.messageMaxChars,
      debounceEnabled: settings.debounceEnabled,
      silenceSec: settings.silenceSec,
      maxWindowSec: settings.maxWindowSec,
      maxMsgs: settings.maxMsgs,
      // 群消息"还有人在说就再等等"的窗口（毫秒）：组包在桥接侧做，中继不知道它
      groupBatchQuietMs: settings.groupBatchQuietMs,
      splitPrompt: settings.splitPrompt,
      sendFileEndpoint: settings.sendFileEndpoint === true,
      // 中继：token 不下发到面板，只报"有没有"
      relayUrl: settings.relayUrl,
      relayAccountId: settings.relayAccountId,
      relayTokenSet: Boolean(settings.relayToken),
    }
  }

  function runtimeView() {
    return {
      listening: Boolean(server) && listeningPort > 0,
      listenError,
      port: listeningPort,
      clients: hub.clientCount(),
      lastSeq: hub.lastSeq(),
      anyArchived: archivedCache.ids.size,
      relay: {
        configured: relayConfigured(),
        state: relayState.state,
        message: relayState.message ?? '',
        // 中继 v2 不再有 serverId（一个账号一个桥接），只报归属账号
        accountId: settings.relayAccountId,
      },
    }
  }

  const scoped = ctx.inject(['webServer'], (s) => {
    s.effect(() =>
      s.webServer.register({
        kind: 'exact',
        path: CONFIG_PATH,
        handler: async (req, res) => {
          try {
            if (req.method === 'OPTIONS') {
              res.writeHead(204, CONFIG_CORS)
              res.end()
              return
            }
            if (req.method === 'GET') {
              sendJson(res, 200, { ok: true, config: currentConfig(), defaults: { ...DEFAULTS }, runtime: runtimeView() })
              return
            }
            if (req.method === 'POST') {
              const patch = await readJson(req)
              const checked = validatePatch(patch)
              if (!checked.ok) {
                sendJson(res, 400, { ok: false, errors: checked.errors })
                return
              }
              const previous = { ...settings }
              const next = { ...settings, ...checked.value }
              // 换端口 / 换总开关要重启服务
              const needRestart =
                next.enabled !== previous.enabled || next.listenPort !== previous.listenPort
              const rebind = next.sessionId !== previous.sessionId
              const promptChanged = next.splitPrompt !== previous.splitPrompt
              const fileSettingsChanged =
                 next.fileDir !== previous.fileDir || next.maxFileMB !== previous.maxFileMB
              // 群成员的"已接入"取决于配对表：改了就要重算群行（否则面板与投递不一致）
              const bindingsChanged =
                JSON.stringify(next.bindings ?? []) !== JSON.stringify(previous.bindings ?? [])
              settings = next
              saveSettings(SETTINGS_FILE, settings)
              // 中继地址/凭据变了 → 断开重连（新 token 必须生效）
              const relayChanged =
                next.relayUrl !== previous.relayUrl || next.relayToken !== previous.relayToken
              if (relayChanged) {
                stopRelay()
                startRelay()
              }
              // 换文件目录或上限 → 重建存储实例（旧文件仍在旧目录，不迁移）
              if (fileSettingsChanged) files = makeFiles()
              if (needRestart) {
                stopServer()
                startServer()
              }
              // 换绑定或改提示文本 → 旧 section 撤掉、按新值重挂
              if (rebind) {
                hintDelivered = false
                // 换绑定 → 工作区缓存立刻失效，否则白名单会继续用旧会话的 cwd
                cwdCache = { at: 0, value: '' }
              }
              if (rebind || promptChanged) refreshSplitSections()
              if (bindingsChanged && relayConfigured()) void refreshRelayBindings()
              // 群消息的运行期状态跟着这两件事走：
              //   · 总开关关掉 → 缓冲/水位全部作废（再开也不该把关闭期间的消息补投出去），
              //     "本回合用过 group_say"的标记也一起清（别带到重启后的回合）；
              //   · 配对表变了 → 不再接会话的水位与待唤醒清掉。
              if (previous.enabled === true && settings.enabled !== true) {
                groupInbound.clearAll()
                replyRouter.clearAll()
              }
              if (bindingsChanged) {
                groupInbound.retainSessions(effectiveBindings(settings).map((row) => row.sessionId))
              }
              log('info', `配置已更新：${Object.keys(checked.value).join(',') || '(无变化)'}`)
              sendJson(res, 200, { ok: true, config: currentConfig(), runtime: runtimeView() })
              return
            }
            sendJson(res, 405, { ok: false, error: 'method_not_allowed' })
          } catch (error) {
            log('warn', `配置接口异常：${error?.message ?? error}`)
            sendJson(res, 500, { ok: false, error: String(error?.message ?? error) })
          }
        },
      }),
    )

    s.effect(() =>
      s.webServer.register({
        kind: 'exact',
        path: SESSIONS_PATH,
        handler: async (req, res) => {
          try {
            const sessionController = ctx.get('sessionController')
            if (typeof sessionController?.list !== 'function') {
              sendJson(res, 503, { ok: false, error: 'sessionController 不可用' })
              return
            }
            const signal = AbortSignal.timeout(8000)
            const value = await sessionController.list({}, signal)
            const archived = await archivedSessionIds()
            const rawItems = Array.isArray(value?.items) ? value.items : []
            let archivedCount = 0
            const items = rawItems
              // 空白占位会话与子代理会话不作为绑定目标
              .filter((item) => item && item.blank !== true && item.origin !== 'subagent')
              .filter((item) => {
                if (!archived.has(String(item.sessionId))) return true
                archivedCount += 1
                return false
              })
              .map((item) => {
                // 标题没有独立字段，只能从投影里按 key 名匹配
                const values =
                  item.projections && typeof item.projections.values === 'object' && item.projections.values
                    ? item.projections.values
                    : {}
                const titleKey = Object.keys(values).find(
                  (key) => /title/i.test(key) && typeof values[key] === 'string' && values[key].trim(),
                )
                const cwd = typeof item.cwd === 'string' ? item.cwd : ''
                return {
                  sessionId: String(item.sessionId),
                  title: titleKey ? values[titleKey] : '',
                  cwd,
                  updatedAt: Number(item.updatedAt) || 0,
                  running: item.running === true,
                }
              })
              .sort((a, b) => b.updatedAt - a.updatedAt)
            sendJson(res, 200, { ok: true, items, archivedCount, total: rawItems.length })
          } catch (error) {
            log('warn', `会话列表失败：${error?.message ?? error}`)
            sendJson(res, 500, { ok: false, error: String(error?.message ?? error) })
          }
        },
      }),
    )

    // 配对码 / 设备列表 / 吊销 已删除：直连模式的设备管理已由中继接管（/admin/*），
    // 桥接只负责出站连接与绑定。

    // 发文件给客户端。
    //
    // 为什么不只依赖 pod_send_file 工具：没有模型的调用方（脚本 / 定时任务）调不了工具，
    // 已经存在的会话拿不到之后注册的工具——而桥接绑定的往往正是这种会话。
    // 端点不受这个限制，脚本与定时任务也能用。
    s.effect(() =>
      s.webServer.register({
        kind: 'exact',
        path: SEND_FILE_PATH,
        handler: async (req, res) => {
          if (req.method !== 'POST') {
            sendJson(res, 405, { ok: false, error: 'method_not_allowed' })
            return
          }
          let raw = ''
          for await (const chunk of req) raw += chunk
          let body
          try {
            body = raw ? JSON.parse(raw) : {}
          } catch {
            sendJson(res, 400, { ok: false, error: 'invalid_json' })
            return
          }
          // 热生效开关：每次请求都读当前配置，改设置立刻起作用，不用重载插件
          if (!settings.sendFileEndpoint) {
            sendJson(res, 403, {
              ok: false,
              error: 'endpoint_disabled',
              hint: '发文件端点默认关闭。到桥接设置页打开「开放发文件端点」后再试。',
            })
            return
          }
          try {
            const wanted = String(body?.chatId ?? '').trim()
            const chatId = wanted || primaryChatId()
            if (!findBinding(chatId)) {
              sendJson(res, 400, { ok: false, error: 'unknown_chat', hint: `对话「${chatId}」没有在桥接设置里登记` })
              return
            }
            const meta = await deliverLocalFile(body?.path)
            const caption = String(body?.caption ?? '').trim()
            // 中继模式：先传中继再用中继的 id；上传失败就报错，
            // 不能拿本地 id 糊过去（客户端下不到）
            const attachment = await publishFileToRelay(meta)
            await sendAgentFile(chatId, caption, attachment)
            log('info', `端点发送文件 ${meta.name}（id=${attachment.id}）→ 客户端（${chatId}）`)
            sendJson(res, 200, { ok: true, ...attachment, localId: meta.id })
          } catch (error) {
            sendJson(res, 400, { ok: false, error: String(error?.message ?? error) })
          }
        },
      }),
      s.webServer.register({
        kind: 'exact',
        path: BIND_PATH,
        handler: async (req, res) => {
          if (req.method === 'OPTIONS') {
            res.writeHead(204, CONFIG_CORS)
            res.end()
            return
          }
          if (req.method !== 'POST') {
            sendJson(res, 405, { ok: false, error: 'method_not_allowed' })
            return
          }
          if (!relayClient) {
            sendJson(res, 400, { ok: false, error: 'no_relay', hint: '先在「中继」里配置地址并登录' })
            return
          }
          const body = await readJson(req)
          const chatId = String(body?.chatId ?? '').trim()
          const sessionId = String(body?.sessionId ?? '').trim()
          const label = String(body?.label ?? '').trim()
          if (!chatId || !sessionId) {
            sendJson(res, 400, { ok: false, error: 'missing_fields', hint: '会话和号码都要填' })
            return
          }
          try {
            await bindOnRelay(chatId, sessionId, label)
            log('info', `绑定成功：${chatId} → ${sessionId.slice(0, 12)}`)
            sendJson(res, 200, { ok: true, config: currentConfig(), runtime: runtimeView() })
          } catch (error) {
            log('warn', `绑定失败：${error?.message ?? error}`)
            sendJson(res, 400, {
              ok: false,
              error: error?.code ?? 'bind_failed',
              message: String(error?.message ?? error),
            })
          }
        },
      }),
      s.webServer.register({
        kind: 'exact',
        path: RELAY_LOGIN_PATH,
        handler: async (req, res) => {
          if (req.method === 'OPTIONS') {
            res.writeHead(204, CONFIG_CORS)
            res.end()
            return
          }
          if (req.method !== 'POST') {
            sendJson(res, 405, { ok: false, error: 'method_not_allowed' })
            return
          }
          const body = await readJson(req)
          const url = String(body?.url ?? '').trim()
          const accountId = String(body?.accountId ?? '').trim()
          const password = String(body?.password ?? '')
          if (!url || !accountId || !password) {
            sendJson(res, 400, { ok: false, error: 'missing_fields', hint: '地址、账号（如 u1）、密码都要填' })
            return
          }
          try {
            const result = await relayLogin({ url, accountId, password, serverName: String(body?.serverName ?? '') })
            sendJson(res, 200, { ok: true, ...result, config: currentConfig(), runtime: runtimeView() })
          } catch (error) {
            log('warn', `中继登录失败：${error?.message ?? error}`)
            sendJson(res, 400, {
              ok: false,
              error: error?.code ?? 'relay_login_failed',
              message: String(error?.message ?? error),
            })
          }
        },
      }),
      s.webServer.register({
        kind: 'exact',
        path: UNBIND_PATH,
        handler: async (req, res) => {
          if (req.method === 'OPTIONS') {
            res.writeHead(204, CONFIG_CORS)
            res.end()
            return
          }
          if (req.method !== 'POST') {
            sendJson(res, 405, { ok: false, error: 'method_not_allowed' })
            return
          }
          if (!relayClient) {
            sendJson(res, 400, { ok: false, error: 'no_relay', hint: '先在「中继」里配置地址并登录' })
            return
          }
          const body = await readJson(req)
          const chatId = String(body?.chatId ?? '').trim()
          if (!chatId) {
            sendJson(res, 400, { ok: false, error: 'missing_fields', hint: '缺少 chatId' })
            return
          }
          try {
            await unbindOnRelay(chatId)
            log('info', `已解除联系人：${chatId}`)
            sendJson(res, 200, { ok: true, config: currentConfig(), runtime: runtimeView() })
          } catch (error) {
            log('warn', `解除失败：${error?.message ?? error}`)
            sendJson(res, 400, {
              ok: false,
              error: error?.code ?? 'unbind_failed',
              message: String(error?.message ?? error),
            })
          }
        },
      }),
      // 注意：群没有"接入"接口（协议里也从来没有）。群是成员 chatId 的集合，
      // 成员号在「会话 ↔ chatId 配对」里接上会话，群就自动可用——`/group-bind` 已删除。
      s.webServer.register({
        kind: 'exact',
        path: RELAY_LOGOUT_PATH,
        handler: async (req, res) => {
          if (req.method === 'OPTIONS') {
            res.writeHead(204, CONFIG_CORS)
            res.end()
            return
          }
          if (req.method !== 'POST') {
            sendJson(res, 405, { ok: false, error: 'method_not_allowed' })
            return
          }
          relayLogout()
          sendJson(res, 200, { ok: true, config: currentConfig(), runtime: runtimeView() })
        },
      }),
      // 群收发规则：面板提交 → 桥接用 relay token 转发到中继（中继只存，执行在桥接）。
      // 成功后就地刷新群缓存，返回最新的 config/runtime，面板不用再拉一次。
      s.webServer.register({
        kind: 'exact',
        path: GROUP_RULES_PATH,
        handler: createGroupRulesHandler({
          relay: () =>
            relayClient
              ? {
                  baseUrl: settings.relayUrl,
                  token: settings.relayToken,
                  accountId: settings.relayAccountId,
                }
              : null,
          refresh: refreshRelayBindings,
          snapshot: () => ({ config: currentConfig(), runtime: runtimeView() }),
          readJson,
          sendJson,
          cors: CONFIG_CORS,
          log,
        }),
      }),
    )
  })

  // ── 出站：pod_send_file 工具 ──────────────────────────────────────────
  // 让模型能把本地文件发到 Pod App。
  // 安全：路径白名单（默认开），列表来自配置；**模型无法修改配置**，
  // 关闭白名单只能在设置页由人操作。
  /** 所有已绑定会话的工作目录（默认白名单要用它们）。60 秒缓存，失败不缓存。 */
  let cwdCache = { at: 0, value: [] }
  async function boundSessionCwds() {
    const rows = bindingsNow()
    if (rows.length === 0) return []
    if (clock.now() - cwdCache.at < 60_000) return cwdCache.value
    try {
      const sc = ctx.get('sessionController')
      if (typeof sc?.list !== 'function') return []
      const value = await sc.list({}, AbortSignal.timeout(5000))
      const items = value?.items ?? []
      const dirs = []
      for (const row of rows) {
        // 未接入的联系人没有会话，取不到工作区——不是错误，跳过
        if (String(row.sessionId ?? '').trim() === '') continue
        const item = items.find((one) => String(one?.sessionId) === String(row.sessionId))
        if (item && typeof item.cwd === 'string' && item.cwd) dirs.push(item.cwd)
        else log('warn', `绑定会话不在列表里：${row.sessionId.slice(0, 12)}`)
      }
      cwdCache = { at: clock.now(), value: dirs }
      return dirs
    } catch (error) {
      log('warn', `取会话工作区失败：${error?.message ?? error}`)
      return []
    }
  }
  function registerSendFileTool() {
    // tools 服务可能晚于 apply，用 inject 等待它；已就绪时走直接路径
    const direct = ctx.get?.('tools')
    if (direct?.register) {
      mountTool(direct)
      return
    }
    ctx.inject?.(['tools'], (s) => mountTool(s.get('tools')))
  }

  /**
   * 把本地文件投递给客户端。工具与 HTTP 端点共用这一份实现，
   * 避免"白名单/上限"两处各写一遍而出现行为漂移。
   *
   * 只负责存进桥接本地文件区（返回带 path 的 meta）。
   * 中继模式还要再走一趟 `publishFileToRelay`：消息里的 id 必须是中继的，
   * 但本地这份要留着给 agent 按路径读。
   *
   * 失败时抛错，错误信息面向调用方（模型或脚本）可读。
   */
  async function deliverLocalFile(rawPath) {
    const target = String(rawPath ?? '').trim()
    if (!target) throw new Error('file_path 不能为空')

    const abs = path.resolve(target)
    if (!fs.existsSync(abs)) throw new Error(`文件不存在：${abs}`)
    const stat = fs.statSync(abs)
    if (!stat.isFile()) throw new Error(`不是文件：${abs}`)
    if (stat.size > files.maxBytes) {
      throw new Error(`文件超过上限（${files.humanSize(stat.size)} > ${files.humanSize(files.maxBytes)}）`)
    }

    // 白名单：配置优先；未配置时用默认（工作区 + 下载目录）
    if (settings.fileWhitelist) {
      const configured = String(settings.fileAllowDirs ?? '')
        .split('\n')
        .map((line) => line.trim())
        .filter(Boolean)
      const base = configured.length > 0 ? configured : defaultAllowDirs()
      const sessionCwds = await boundSessionCwds()
      // 文件目录本身永远允许：把收到的文件再发回去是常见需求
      const allow = [...new Set([...base, ...sessionCwds, files.root])].map((line) => path.resolve(line))
      const allowed = allow.some((dir) => abs === dir || abs.startsWith(dir + path.sep))
      if (!allowed) {
        throw new Error(`路径不在白名单内（${allow.join('、') || '未配置'}）`)
      }
    }

    return files.save(fs.readFileSync(abs), path.basename(abs))
  }

  function mountTool(tools) {
    if (!tools?.register) {
      log('warn', 'tools 服务不可用，pod_send_file 未注册')
      return
    }
    tools.register({
      name: 'pod_send_file',
      // 不设 deferLoading（延迟加载会让模型这轮看不到它）；
      // 也不设 when（条件注册求值失败会静默消失）——归属校验在 execute 里做
      description: '把本地文件发给用户的 Pod App。路径必须绝对；超出白名单会被拒绝。',
      parameters: {
        type: 'object',
        properties: {
          file_path: { type: 'string', description: '绝对路径' },
          caption: { type: 'string', description: '可选说明' },
        },
        required: ['file_path'],
        additionalProperties: false,
      },
      output: {
        schema: {
          type: 'object',
          properties: {
            fileName: { type: 'string' },
            fileSize: { type: 'integer' },
            fileId: { type: 'string' },
          },
          required: ['fileName', 'fileSize', 'fileId'],
          additionalProperties: false,
        },
        render: (_args, value) => [{ type: 'text', text: `已发送 ${value?.fileName ?? '文件'}` }],
      },
      async execute(args, exec) {
        // 归属校验放在运行期（对齐 qqbot 的做法）：工具对所有会话可见，
        // 但只有**在 bindings 里登记过**的会话能真正发送，且只能发到自己那个对话。
        const caller = String(exec?.agent?.id ?? '')
        const chatIds = chatIdsFor(caller)
        if (chatIds.length === 0) {
          const known = bindingsNow()
            .map((row) => String(row.sessionId ?? '').slice(0, 12))
            .filter(Boolean)
            .join(', ')
          throw new Error(
            `pod_send_file: 当前会话没有在桥接里登记（会话 ${caller.slice(0, 12) || '未知'}；已登记：${known || '无'}）`,
          )
        }

        let meta
        try {
          meta = await deliverLocalFile(args?.file_path)
        } catch (error) {
          throw new Error(`pod_send_file: ${error?.message ?? error}`)
        }
        const caption = String(args?.caption ?? '').trim()
        // 中继模式：再传一份到中继，消息里用中继的 id（本地那份留着给 agent 读）
        let attachment
        try {
          attachment = await publishFileToRelay(meta)
        } catch (error) {
          throw new Error(`pod_send_file: 上传到中继失败：${error?.message ?? error}`)
        }
        // 一个会话可能对应多个 chatId（多设备）：逐个投递，各自独立 seq
        for (const chatId of chatIds) {
          try {
            await sendAgentFile(chatId, caption, attachment)
          } catch (error) {
            throw new Error(`pod_send_file: 发给中继失败（${chatId}）：${error?.message ?? error}`)
          }
        }
        log('info', `已发送文件 ${meta.name}（id=${attachment.id}）→ 客户端（${chatIds.join(', ')}）`)
        return { fileName: meta.name, fileSize: meta.size, fileId: meta.id }
      },
    })
    log('info', 'pod_send_file 工具已注册（全局可见，运行期校验绑定会话）')
  }

  // ── 群聊工具（私有 schema，协议 §16 / 设计 v1 §10）──────────────────────
  // `group_say`：往已接入的群发消息；`group_members`：只读列成员。
  // 两个工具都全局注册、运行期校验「调用会话是否接入了这个群」——
  // 接入是运行期状态，注册时求值（when）会失败，工具会静默消失。
  function registerGroupTools() {
    const direct = ctx.get?.('tools')
    if (direct?.register) {
      mountGroupTools(direct)
      return
    }
    ctx.inject?.(['tools'], (s) => mountGroupTools(s.get('tools')))
  }

  function mountGroupTools(tools) {
    if (!tools?.register) {
      log('warn', 'tools 服务不可用，群聊工具未注册')
      return
    }

    /** 工具错误统一形状：ok=false + code + 给人看的 hint（不抛，模型能读到并改参数）。 */
    function failed(error) {
      return { ok: false, error: error.code, hint: error.hint || error.message }
    }

    function accessOf(exec, groupId) {
      return resolveGroupToolAccess({
        groups: relayGroups,
        bindings: bindingsNow(),
        sessionId: String(exec?.agent?.id ?? ''),
        groupId,
      })
    }

    const errorOutput = {
      type: 'object',
      properties: {
        ok: { type: 'boolean' },
        error: { type: 'string' },
        hint: { type: 'string' },
      },
      required: ['ok'],
      additionalProperties: false,
    }

    tools.register({
      name: 'group_say',
      description:
        '往一个 Pod 群发消息。**群里的回答必须用它发出**：普通回复只发私聊，不会进群（本回合调过它之后，普通回复不再发布）。' +
        'groupId 是群号（g 开头）；mentions 是要 @ 的成员 id 数组（可省略）。' +
        '本会话绑定的号必须是该群成员才能发（发送身份就是这个号）。',
      parameters: {
        type: 'object',
        properties: {
          groupId: { type: 'string', description: '群号，例如 g20000001' },
          text: { type: 'string', description: '消息正文' },
          mentions: {
            type: 'array',
            items: { type: 'string' },
            description: '要 @ 的成员 id（chatId / accountId），不是正文里的 @文字',
          },
        },
        required: ['groupId', 'text'],
        additionalProperties: false,
      },
      output: {
        schema: {
          type: 'object',
          properties: {
            ...errorOutput.properties,
            groupId: { type: 'string' },
            seq: { type: 'integer' },
          },
          required: ['ok'],
          additionalProperties: false,
        },
        render: (_args, value) =>
          value?.ok
            ? [{ type: 'text', text: `已发到群 ${value?.groupId ?? ''}` }]
            : [{ type: 'text', text: `没发出去：${value?.hint ?? value?.error ?? '未知错误'}` }],
      },
      async execute(args, exec) {
        const parsed = readGroupSayArgs(args)
        if (!parsed.ok) return failed(parsed.error)
        const { groupId, text, mentions } = parsed.value

        const access = accessOf(exec, groupId)
        if (!access.ok) return failed(access.error)
        const checked = checkGroupMentions(access.group?.members, mentions)
        if (!checked.ok) return failed(checked.error)

        try {
          const result = await sendGroupMessage({
            groupId,
            senderChatId: access.senderChatId,
            text,
            mentions: checked.mentions,
          })
          // 标记本回合已经用群工具说过话：出站路由会跳过这回合的普通回复（否则会跑私聊）
          replyRouter.markGroupSaid(String(exec?.agent?.id ?? ''))
          log('info', `group_say：${groupId} 发了一条 ${text.length} 字的消息（身份 ${access.senderChatId}）`)
          return { ok: true, groupId, seq: Number(result?.seq) || 0 }
        } catch (error) {
          return failed({
            code: error?.code ?? 'send_failed',
            message: String(error?.message ?? error),
            hint: String(error?.message ?? error),
          })
        }
      },
    })

    tools.register({
      name: 'group_members',
      description:
        '列出一个 Pod 群的成员（只读）。返回 [{id, type, name, attached}]：attached=true 表示本机已把这个号接到会话，@ 它可能唤醒会话；id 可直接用于 mentions。',
      parameters: {
        type: 'object',
        properties: {
          groupId: { type: 'string', description: '群号，例如 g20000001' },
        },
        required: ['groupId'],
        additionalProperties: false,
      },
      output: {
        schema: {
          type: 'object',
          properties: {
            ...errorOutput.properties,
            groupId: { type: 'string' },
            members: {
              type: 'array',
              items: {
                type: 'object',
                properties: {
                  id: { type: 'string' },
                  type: { type: 'string' },
                  name: { type: 'string' },
                  attached: { type: 'boolean' },
                },
                required: ['id', 'type', 'name', 'attached'],
                additionalProperties: false,
              },
            },
          },
          required: ['ok'],
          additionalProperties: false,
        },
        render: (_args, value) =>
          value?.ok
            ? [{ type: 'text', text: `${value?.groupId ?? ''}：${(value?.members ?? []).map((m) => `${m.name || m.id}${m.attached ? '' : '（未接入）'}`).join('、') || '无成员'}` }]
            : [{ type: 'text', text: `读不到成员：${value?.hint ?? value?.error ?? '未知错误'}` }],
      },
      async execute(args, exec) {
        const parsed = readGroupMembersArgs(args)
        if (!parsed.ok) return failed(parsed.error)
        const access = accessOf(exec, parsed.value.groupId)
        if (!access.ok) return failed(access.error)
        // attached 来自本机配对表：模型据此判断 @ 谁真的会唤醒会话
        const members = describeGroupMembers({ group: access.group, bindings: bindingsNow() })
        return {
          ok: true,
          groupId: parsed.value.groupId,
          members: members.map((member) => ({
            id: member.id,
            type: member.type,
            name: member.name,
            attached: member.attached,
          })),
        }
      },
    })
    log('info', '群聊工具已注册（group_say / group_members，运行期校验成员是否在群里）')
  }

  // ── 归档会话集合（订阅一次，持续更新）──────────────────────────────────
  // 归档集合改为按需拉取（见 archivedSessionIds），这里不再常驻订阅。

  // ── 出站：会话事件 → 客户端 ────────────────────────────────────────────
  // 不逐字流式：只消费 assistant/message（整条），符合设计需求 3.2。
  // 诊断：每种事件类型只记一次，便于确认订阅是否真的收到事件
  const seenEventTypes = new Set()
  let loggedMismatch = false
  const offSessionEvent = ctx.on('session/event', (session, event) => {
    const type = String(event?.type ?? '?')
    if (!seenEventTypes.has(type)) {
      seenEventTypes.add(type)
      log('info', `收到会话事件类型：${type}（session=${session?.id ?? '?'}）`)
    }
    const sessionId = String(session?.id ?? '')

    // 回合结束：清掉"本回合用过 group_say"的标记（下一回合的普通回复要照常发）。
    // 放在最前面：即使这个会话没有可发的私聊号，标记也必须清，否则会被误吞。
    if (type === 'turn/end') {
      replyRouter.endTurn(sessionId)
      return
    }

    const chatIds = chatIdsFor(sessionId)
    // 回复只走私聊；群发言由 group_say 工具自己发，不在这里路由
    if (!session || chatIds.length === 0) {
      if (!loggedMismatch) {
        loggedMismatch = true
        log('warn', `会话不匹配：事件来自 ${sessionId || '?'}，已登记的会话：${bindingsNow().map((r) => String(r.sessionId ?? '').slice(0, 12)).filter(Boolean).join(', ') || '无'}`)
      }
      return
    }
    if (!settings.enabled) return

    if (event?.type !== 'assistant/message') return
    const text = extractText(event.data?.message?.content)
    if (!text) {
      log('warn', 'assistant/message 里没取到文本')
      return
    }
    log('info', `推送回复（${text.length} 字 → ${chatIds.length} 个对话，中继${relayClient ? '已连' : '未连'}）`)
    publishAgentBubbles(chatIds, text, sessionId)
  })

  // 注：`system-prompt/assemble` 瀑布是**按作用域过滤**派发的，根作用域监听收不到
  // agent 的装配；要 hook 必须注册到 agent.ctx，与直接注册 section 等价。
  // 所以这里不挂 waterfall，改用 agent 作用域的 section（见 registerSplitSection）。

  ctx.effect(() => () => {
    try {
      offSessionEvent?.()
    } catch {
      // 已释放
    }
    try {
      offAgentCreated?.()
    } catch {
      // 已释放
    }
    disposeSplitSection()
    for (const state of inboundByChat.values()) clearInboundTimer(state)
    let pending = 0
    for (const state of inboundByChat.values()) {
      pending += state.items.length
      state.items = []
    }
    if (pending > 0) log('info', `卸载时丢弃 ${pending} 条未投递消息（聚合缓冲不落盘）`)
    // 群缓冲也只在内存里：卸载时把计时器停掉，别让它们在新实例起来后再投一次
    const groupIds = groupInbound.groupIds()
    groupInbound.clearAll()
    // "本回合用过 group_say"的标记同样只在内存里：卸载即清，别带进下一代实例
    replyRouter.clearAll()
    if (groupIds.length > 0) log('info', `卸载时丢弃 ${groupIds.length} 个群的缓冲（群消息不落盘）`)
    stopServer()
    stopRelay()
    log('info', '已卸载，服务已停止')
  })
}
