// 群收发规则的写入路径（桥接 → 中继）。
//
// 分工：
//   · 中继只**存**规则（POST /accounts/:a/groups/:g/rules，只有群主能改）；
//   · 桥接负责**执行**规则（src/groups.js 的 planGroupDelivery）；
//   · 这个模块负责第三件事：校验面板提交的规则、带 relay token 转发、
//     把中继的错误码（forbidden_owner 之类）原样交回面板。
//
// 为什么要经过桥接而不是让面板直连中继：面板不知道 relay token（桥接从不下发），
// 也不该知道。所有"代填中继"的活都收在这一个入口。

import { parseQuietHours, readQuietHoursObject } from './groups.js'

/** 可识别的触发策略（与中继 groupRulesOf 的校验一致）。 */
const TRIGGERS = new Set(['mention-only', 'all', 'human-only'])
/** 可识别的例外模式。 */
const EXCEPTION_MODES = new Set(['all', 'allow', 'deny'])

function fail(code, hint) {
  return { ok: false, error: code, hint }
}

function readLimitInt(value, key) {
  if (value === undefined || value === null || value === '') return { ok: true, value: undefined }
  const n = Number(value)
  if (!Number.isInteger(n) || n < 0) {
    return fail('invalid_rules', `limits.${key} 必须是 ≥0 的整数`)
  }
  return { ok: true, value: n }
}

/**
 * 校验并归一化面板提交的 `{groupId, rules}`。
 *
 * 只放行三个已知字段（trigger / exceptions / limits），其余一律丢掉：
 * 中继会把 rules 原样存盘，别把面板的临时字段写进群数据。
 *
 * limits 的字段可以缺省（缺省 = 不改，中继会沿用 base 里的值）；
 * quietHours 支持 null（关闭）、旧字符串 `"23:00-08:00"`、以及新面板的结构化
 * `{start, end, tz}`（start == end 当空窗口，存 null）。
 *
 * @returns {{ok: true, value: {groupId: string, rules: object}} |
 *           {ok: false, error: string, hint: string}}
 */
export function readGroupRulesBody(body) {
  const groupId = String(body?.groupId ?? '').trim()
  if (groupId === '') return fail('missing_groupId', '缺少群号（例如 g20000001）')

  const raw = body?.rules
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    return fail('invalid_rules', 'rules 必须是对象：{trigger, exceptions, limits}')
  }

  const trigger = String(raw.trigger ?? '')
  if (!TRIGGERS.has(trigger)) {
    return fail('invalid_rules', 'trigger 只能是 mention-only | all | human-only')
  }

  const exceptionsSrc =
    raw.exceptions !== null && typeof raw.exceptions === 'object' && !Array.isArray(raw.exceptions)
      ? raw.exceptions
      : {}
  const mode = String(exceptionsSrc.mode ?? 'all')
  if (!EXCEPTION_MODES.has(mode)) {
    return fail('invalid_rules', 'exceptions.mode 只能是 all | allow | deny')
  }
  const members = [
    ...new Set(
      (Array.isArray(exceptionsSrc.members) ? exceptionsSrc.members : [])
        .map((id) => String(id ?? '').trim())
        .filter(Boolean),
    ),
  ]

  const rules = { trigger, exceptions: { mode, members } }
  // agent 互唤醒：off / mention（只 @）/ any（任意消息）
  if (raw.agentWakeMode !== undefined) {
    if (!['off', 'mention', 'any'].includes(raw.agentWakeMode)) {
      return fail('invalid_rules', 'agentWakeMode 只能是 off | mention | any')
    }
    rules.agentWakeMode = raw.agentWakeMode
  } else if (raw.allowAgentTrigger !== undefined) {
    // 兼容旧字段：true 等价于 any
    if (typeof raw.allowAgentTrigger !== 'boolean') {
      return fail('invalid_rules', 'allowAgentTrigger 只能是 true / false')
    }
    rules.allowAgentTrigger = raw.allowAgentTrigger
    rules.agentWakeMode = raw.allowAgentTrigger ? 'any' : 'off'
  }

  const limitsSrc =
    raw.limits !== null && typeof raw.limits === 'object' && !Array.isArray(raw.limits) ? raw.limits : null
  if (limitsSrc) {
    const limits = {}
    for (const key of ['roundBudget', 'ratePerMinute']) {
      const checked = readLimitInt(limitsSrc[key], key)
      if (!checked.ok) return checked
      if (checked.value !== undefined) limits[key] = checked.value
    }
    // packLimit（一次组包最多带几条历史）是 1–20，和面板/中继的 clamp 一致。
    // 缺省不传 = 不改（中继沿用 base 里的值），所以不能像上面两个那样用 0 兜底。
    if (limitsSrc.packLimit !== undefined && limitsSrc.packLimit !== null && limitsSrc.packLimit !== '') {
      const packLimit = Number(limitsSrc.packLimit)
      if (!Number.isInteger(packLimit) || packLimit < 1 || packLimit > 20) {
        return fail('invalid_rules', 'limits.packLimit 必须是 1~20 的整数')
      }
      limits.packLimit = packLimit
    }
    // 组包的两个字数闸门：单条上限 1–2000、整包预算 1–10000（缺省同样 = 不改）
    for (const [key, min, max] of [
      ['messageMaxChars', 1, 2000],
      ['packMaxChars', 1, 10000],
    ]) {
      const value = limitsSrc[key]
      if (value === undefined || value === null || value === '') continue
      const n = Number(value)
      if (!Number.isInteger(n) || n < min || n > max) {
        return fail('invalid_rules', `limits.${key} 必须是 ${min}~${max} 的整数`)
      }
      limits[key] = n
    }
    if (Object.prototype.hasOwnProperty.call(limitsSrc, 'quietHours')) {
      const quiet = limitsSrc.quietHours
      if (quiet === null || quiet === undefined || (typeof quiet === 'string' && quiet.trim() === '')) {
        limits.quietHours = null
      } else if (typeof quiet === 'string') {
        // 旧客户端/脚本提交字符串：校验通过就**原样存字符串**（执行层两种形状都认）。
        // 不替调用方改写数据：中继把 quietHours 当不透明字段存，旧值就该保持旧形状。
        if (parseQuietHours(quiet) === null) {
          return fail('invalid_rules', '免打扰格式应为 HH:MM-HH:MM（如 23:00-08:00），留空表示不启用')
        }
        limits.quietHours = quiet.trim()
      } else if (typeof quiet === 'object' && !Array.isArray(quiet)) {
        // 新面板提交 {start, end, tz}：校验后存规范形状（start==end → null = 关闭；
        // 非法时区回退 Asia/Shanghai，不因此拒绝整条规则）
        const checked = readQuietHoursObject(quiet)
        if (!checked.ok) return fail('invalid_rules', checked.hint)
        limits.quietHours = checked.quietHours
      } else {
        return fail(
          'invalid_rules',
          'quietHours 只能是 null、字符串 "HH:MM-HH:MM" 或 {start, end, tz}',
        )
      }
    }
    rules.limits = limits
  }

  return { ok: true, value: { groupId, rules } }
}

/**
 * 把规则转发到中继。
 *
 * 错误形状与 relay-client 一致：`error.code` 是中继的 code（forbidden_owner / invalid_rules…），
 * 面板据此显示人话。中继返回的 `group` 原样带回。
 */
export async function forwardGroupRules({
  baseUrl,
  token,
  accountId,
  groupId,
  rules,
  fetchImpl = fetch,
} = {}) {
  const base = String(baseUrl ?? '').trim().replace(/\/+$/, '')
  if (base === '') {
    const error = new Error('中继地址为空')
    error.code = 'no_relay'
    throw error
  }
  const url =
    `${base}/accounts/${encodeURIComponent(String(accountId ?? '').trim())}` +
    `/groups/${encodeURIComponent(String(groupId ?? '').trim())}/rules`

  const res = await fetchImpl(url, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${String(token ?? '')}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ rules: rules ?? {} }),
  })
  let body = null
  try {
    body = await res.json()
  } catch {
    // 中继没回 JSON：下面按状态码报错
  }
  if (!body?.ok) {
    const code = String(body?.code ?? `http_${res?.status ?? 0}`)
    const error = new Error(String(body?.message ?? `改规则失败（${code}）`))
    error.code = code
    if (body?.hint) error.hint = String(body.hint)
    throw error
  }
  return body
}

/**
 * `/api/dsh-podbridge/group-rules` 的处理器（注入式：单测不碰真 HTTP、真中继）。
 *
 * @param {object} opts
 * @param {() => ({baseUrl: string, token: string, accountId: string}|null)} opts.relay
 *   返回当前中继连接；null = 没连（→ 400 no_relay）
 * @param {typeof fetch} [opts.fetchImpl]
 * @param {() => Promise<void>} [opts.refresh]  成功后刷新联系人/群缓存
 * @param {() => object} [opts.snapshot]        `{config, runtime}`，随 200 一起回给面板
 * @param {(req: object) => Promise<object>} [opts.readJson]
 * @param {(res: object, status: number, body: object) => void} [opts.sendJson]
 * @param {object} [opts.cors]                  OPTIONS 预检的响应头
 * @param {(level: string, message: string) => void} [opts.log]
 */
export function createGroupRulesHandler({
  relay = () => null,
  fetchImpl = fetch,
  refresh = async () => {},
  snapshot = () => ({}),
  readJson = async () => ({}),
  sendJson = () => {},
  cors = {},
  log = () => {},
} = {}) {
  return async function handleGroupRules(req, res) {
    if (req?.method === 'OPTIONS') {
      res.writeHead(204, cors)
      res.end()
      return
    }
    if (req?.method !== 'POST') {
      sendJson(res, 405, { ok: false, error: 'method_not_allowed' })
      return
    }

    const conn = relay()
    if (!conn || String(conn.baseUrl ?? '').trim() === '' || String(conn.token ?? '').trim() === '') {
      sendJson(res, 400, {
        ok: false,
        error: 'no_relay',
        hint: '先在「中继」里配置地址并登录；群规则存在中继上',
      })
      return
    }

    let body
    try {
      body = await readJson(req)
    } catch {
      sendJson(res, 400, { ok: false, error: 'invalid_json', hint: '请求体不是合法 JSON' })
      return
    }

    const checked = readGroupRulesBody(body)
    if (!checked.ok) {
      sendJson(res, 400, checked)
      return
    }
    const { groupId, rules } = checked.value

    try {
      const result = await forwardGroupRules({
        baseUrl: conn.baseUrl,
        token: conn.token,
        accountId: conn.accountId,
        groupId,
        rules,
        fetchImpl,
      })
      log(
        'info',
        `已更新群规则：${groupId}（trigger=${rules.trigger} 例外=${rules.exceptions.mode} 限额=${JSON.stringify(rules.limits ?? {})}）`,
      )
      await refresh()
      sendJson(res, 200, { ok: true, groupId, rules: result?.group?.rules ?? rules, ...snapshot() })
    } catch (error) {
      const code = String(error?.code ?? 'group_rules_failed')
      log('warn', `改群规则失败（${groupId}）：${code} ${String(error?.message ?? error)}`)
      sendJson(res, 400, {
        ok: false,
        error: code,
        message: String(error?.message ?? error),
        ...(error?.hint ? { hint: String(error.hint) } : {}),
      })
    }
  }
}
