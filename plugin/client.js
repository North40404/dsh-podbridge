// dsh-podbridge · Client 半：设置页（总开关 + 绑定会话 + 配对码 + 客户端状态）。
//
// 形状与 dsh-tick 一致：
//   · window.__ModuleLoader__.load 注册惰性工厂，id = 包名；
//   · ctx.slots.inject('settings.section', () => ctx.slots.register(...))；
//   · apply 必须 fail-soft。
//
// 只跟桥接的**管理面**说话（/api/dsh-podbridge/*），与聊天协议无关。

window.__ModuleLoader__.load({
  id: 'dsh-podbridge',
  factory(require) {
    const React = require('react')
    const h = React.createElement

    /** 粗略 token 估算：中文≈1 token/字，其余≈1/4。只为给用户一个量级感，不是精确值。 */
    function roughTokens(text) {
      const s = String(text ?? '')
      const cjk = (s.match(/[\u4e00-\u9fff]/g) ?? []).length
      const rest = s.length - cjk
      return Math.round(cjk + rest / 4)
    }

    /** 时间戳 -> MM/DD HH:mm；无效值显示破折号。 */
    function formatTime(ms) {
      const value = Number(ms)
      if (!Number.isFinite(value) || value <= 0) return '—'
      const date = new Date(value)
      const pad = (n) => String(n).padStart(2, '0')
      return `${date.getMonth() + 1}/${date.getDate()} ${pad(date.getHours())}:${pad(date.getMinutes())}`
    }
    /**
     * 后端错误 → 给人看的一句话。
     *
     * 优先 message（后端挑好的措辞），其次 hint（缺参数这类错误只有 hint），
     * **最后才退回状态码**——面板不该把 `invalid_credentials` 这种 code 甩给人。
     */
    function humanError(body, status) {
      const message = String(body?.message ?? '').trim()
      if (message) return message
      const hint = String(body?.hint ?? '').trim()
      if (hint) return hint
      return `请求失败（HTTP ${status}）`
    }

    /**
     * 中继状态 → 一句话 + 色调（ok=绿 / bad=红 / idle=灰）。
     *
     * state 取值见 runtime.relay.state：off/connected/error/auth-failed/stopped/closed。
     */
    function describeRelay(relay) {
      const state = String(relay?.state ?? 'off')
      const account = String(relay?.accountId ?? '').trim()
      const message = String(relay?.message ?? '').trim()
      if (state === 'connected') return { text: account ? `已连接（账号 ${account}）` : '已连接', tone: 'ok' }
      if (state === 'auth-failed') {
        return { text: message ? `认证失败：${message}` : '认证失败，点「连接」重新登录', tone: 'bad' }
      }
      if (state === 'error') return { text: message ? `连接失败：${message}` : '连接失败', tone: 'bad' }
      if (state === 'stopped') return { text: '未连接（点「连接」重新登录）', tone: 'idle' }
      if (state === 'closed') return { text: '连接已断开（会自动重连）', tone: 'idle' }
      return { text: '未配置', tone: 'idle' }
    }

    const CONFIG_PATH = '/api/dsh-podbridge/config'
    const SESSIONS_PATH = '/api/dsh-podbridge/sessions'
    const CODE_PATH = '/api/dsh-podbridge/pairing-code'
    const REVOKE_PATH = '/api/dsh-podbridge/revoke'
    const CLIENTS_PATH = '/api/dsh-podbridge/clients'
    const REVOKE_ONE_PATH = '/api/dsh-podbridge/revoke-one'
    const RELAY_LOGIN_PATH = '/api/dsh-podbridge/relay-login'
    const RELAY_LOGOUT_PATH = '/api/dsh-podbridge/relay-logout'
    const BIND_PATH = '/api/dsh-podbridge/bind'
    const UNBIND_PATH = '/api/dsh-podbridge/unbind'
    /** 群规则写入：桥接会带 relay token 转发到中继（面板从不知道 token） */
    const GROUP_RULES_PATH = '/api/dsh-podbridge/group-rules'

    /** 触发策略选项：value 与 src/groups.js 的 GROUP_TRIGGER_LABELS 对齐。 */
    const GROUP_TRIGGER_OPTIONS = [
      { value: 'mention-only', label: '仅被点名' },
      { value: 'all', label: '全员响应' },
      { value: 'human-only', label: '仅人发言时响应' },
    ]
    /** 例外模式选项（与协议/中继枚举一致）。 */
    const GROUP_EXCEPTION_OPTIONS = [
      { value: 'all', label: '全员' },
      { value: 'allow', label: '只允许名单内' },
      { value: 'deny', label: '排除名单内' },
    ]
    const RULE_TRIGGERS = new Set(GROUP_TRIGGER_OPTIONS.map((option) => option.value))
    const RULE_MODES = new Set(GROUP_EXCEPTION_OPTIONS.map((option) => option.value))

    /** 触发策略 → 折叠摘要里的短文案（后端 summary 缺失时的兜底）。 */
    function triggerLabelOf(trigger) {
      const found = GROUP_TRIGGER_OPTIONS.find((option) => option.value === trigger)
      return found ? found.label : GROUP_TRIGGER_OPTIONS[0].label
    }

    function limitInt(value, fallback) {
      const n = Number(value)
      return Number.isInteger(n) && n >= 0 ? n : fallback
    }

    /** 免打扰的默认时段（选「开启」时预填这三个值）。 */
    const QUIET_DEFAULT_START = '23:00'
    const QUIET_DEFAULT_END = '08:00'
    const QUIET_DEFAULT_TZ = 'Asia/Shanghai'

    /**
     * 常用时区（值必须是 IANA 名）。
     *
     * 中继只存不校验；执行层（src/groups.js）用 `Intl.DateTimeFormat` 认不认来判断，
     * 认不出就回退 Asia/Shanghai。配置里如果是别的时区，下拉会额外补一个
     * 「xxx（当前）」选项——不能静默把用户设的时区清成默认值。
     */
    const QUIET_TZ_OPTIONS = [
      { value: 'Asia/Shanghai', label: 'UTC+8（上海）' },
      { value: 'Asia/Tokyo', label: 'UTC+9（东京）' },
      { value: 'Asia/Singapore', label: 'UTC+8（新加坡）' },
      { value: 'UTC', label: 'UTC' },
      { value: 'Europe/London', label: 'UTC+0（伦敦）' },
      { value: 'America/New_York', label: 'UTC-5（纽约）' },
    ]

    /** `H:MM` / `HH:MM` → `HH:MM`（`<input type="time">` 只认两位小时）；非法返回 ''。 */
    function clockText(value) {
      const matched = /^(\d{1,2}):(\d{2})$/.exec(String(value ?? '').trim())
      if (!matched) return ''
      const hour = Number(matched[1])
      const minute = Number(matched[2])
      if (hour > 23 || minute > 59) return ''
      return `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`
    }

    /**
     * 后端存的 quietHours → 面板草稿字段（开关 + 开始/结束/时区）。
     *
     * 三种形状都认：null（关闭）、旧字符串 `"23:00-08:00"`（按默认时区展示）、
     * 结构化 `{start, end, tz}`。旧字符串不丢信息：用户保存时会升级成结构化形状。
     */
    function quietDraftOf(quietHours) {
      if (typeof quietHours === 'string') {
        const matched = /^(\d{1,2}:\d{2})\s*-\s*(\d{1,2}:\d{2})$/.exec(quietHours.trim())
        if (matched) {
          return {
            enabled: true,
            start: clockText(matched[1]) || QUIET_DEFAULT_START,
            end: clockText(matched[2]) || QUIET_DEFAULT_END,
            tz: QUIET_DEFAULT_TZ,
          }
        }
      }
      if (quietHours !== null && typeof quietHours === 'object' && !Array.isArray(quietHours)) {
        return {
          enabled: true,
          start: clockText(quietHours.start) || QUIET_DEFAULT_START,
          end: clockText(quietHours.end) || QUIET_DEFAULT_END,
          tz: String(quietHours.tz ?? '').trim() || QUIET_DEFAULT_TZ,
        }
      }
      return {
        enabled: false,
        start: QUIET_DEFAULT_START,
        end: QUIET_DEFAULT_END,
        tz: QUIET_DEFAULT_TZ,
      }
    }

    /** 时区下拉选项：常用几项 + 配置里已有的"当前值"（不在常用列表时补一个）。 */
    function quietTzChoices(current) {
      const want = String(current ?? '').trim()
      if (want === '' || QUIET_TZ_OPTIONS.some((option) => option.value === want)) {
        return QUIET_TZ_OPTIONS
      }
      return [...QUIET_TZ_OPTIONS, { value: want, label: `${want}（当前）` }]
    }

    /** 面板草稿 → quietHours 的提交值：关闭 / 起止相同都提交 null（空窗口 = 关闭）。 */
    function quietBodyOf(draft) {
      if (draft?.quietEnabled !== true) return null
      const start = clockText(draft?.quietStart) || QUIET_DEFAULT_START
      const end = clockText(draft?.quietEnd) || QUIET_DEFAULT_END
      if (start === end) return null
      return { start, end, tz: String(draft?.quietTz ?? '').trim() || QUIET_DEFAULT_TZ }
    }

    /**
     * 群规则 → 面板草稿。
     *
     * 后端（src/groups.js 的 normalizeGroupRules）已经补全过默认值，这里再兜一层：
     * 配置里可能是旧版本/手改的数据，渲染不能因为多一个 `undefined` 就崩。
     */
    function rulesDraftOf(rules) {
      const exceptions = rules?.exceptions ?? {}
      const limits = rules?.limits ?? {}
      const quiet = quietDraftOf(limits.quietHours)
      return {
        trigger: RULE_TRIGGERS.has(rules?.trigger) ? rules.trigger : 'mention-only',
        // agent 互唤醒（危险开关，默认关）：off / mention（只 @）/ any（任意消息）
        allowAgentTrigger: rules?.allowAgentTrigger === true,
        agentWakeEnabled:
          rules?.agentWakeMode === 'mention' ||
          rules?.agentWakeMode === 'any' ||
          rules?.allowAgentTrigger === true,
        agentWakeMode: rules?.agentWakeMode === 'any' ? 'any' : 'mention',
        mode: RULE_MODES.has(exceptions.mode) ? exceptions.mode : 'all',
        members: Array.isArray(exceptions.members) ? exceptions.members.map(String) : [],
        roundBudget: limitInt(limits.roundBudget, 3),
        ratePerMinute: limitInt(limits.ratePerMinute, 6),
        // 每次唤醒最多带多少条历史（组包上限），1–20，默认 10
        packLimit: Math.min(20, Math.max(1, limitInt(limits.packLimit, 10))),
        // 单条正文上限（超出截断）与整包字数预算，默认 100 / 500
        messageMaxChars: Math.min(2000, Math.max(1, limitInt(limits.messageMaxChars, 100))),
        packMaxChars: Math.min(10000, Math.max(1, limitInt(limits.packMaxChars, 500))),
        // 免打扰：开关 + 三个控件（旧字符串也会被摊成这三个字段）
        quietEnabled: quiet.enabled,
        quietStart: quiet.start,
        quietEnd: quiet.end,
        quietTz: quiet.tz,
      }
    }

    /** 面板草稿 → 提交给桥接的 rules（永远提交完整三项，避免中继把缺省项当默认值覆盖）。 */
    function rulesBodyOf(draft) {
      const mode = RULE_MODES.has(draft?.mode) ? draft.mode : 'all'
      return {
        trigger: RULE_TRIGGERS.has(draft?.trigger) ? draft.trigger : 'mention-only',
        allowAgentTrigger: draft?.agentWakeEnabled === true,
        agentWakeMode:
          draft?.agentWakeEnabled === true
            ? (draft?.agentWakeMode === 'any' ? 'any' : 'mention')
            : 'off',
        exceptions: {
          mode,
          members: mode === 'all' ? [] : (Array.isArray(draft?.members) ? draft.members.map(String) : []),
        },
        limits: {
          roundBudget: limitInt(draft?.roundBudget, 3),
          ratePerMinute: limitInt(draft?.ratePerMinute, 6),
          packLimit: Math.min(20, Math.max(1, limitInt(draft?.packLimit, 10))),
          messageMaxChars: Math.min(2000, Math.max(1, limitInt(draft?.messageMaxChars, 100))),
          packMaxChars: Math.min(10000, Math.max(1, limitInt(draft?.packMaxChars, 500))),
          // 关闭 / 起止相同 → null；否则 {start, end, tz}
          quietHours: quietBodyOf(draft),
        },
      }
    }

    const styles = {
      wrap: { display: 'flex', flexDirection: 'column', gap: '10px', padding: '4px 0' },
      row: { display: 'flex', flexDirection: 'column', gap: '4px' },
      actions: { display: 'flex', alignItems: 'center', gap: '8px', marginTop: '4px', flexWrap: 'wrap' },
      label: { fontSize: '13px', fontWeight: 600 },
      hint: { fontSize: '12px', color: 'var(--dsw-alias-text-secondary, #6b7280)' },
      error: { fontSize: '12px', color: 'var(--dsw-alias-text-danger, #dc2626)' },
      status: { fontSize: '12px', color: 'var(--dsw-alias-text-secondary, #6b7280)' },
      shortInput: { width: '180px', padding: '6px 8px', borderRadius: '6px', border: '1px solid var(--dsw-alias-border, #d1d5db)' },
      button: { padding: '6px 12px', borderRadius: '6px', border: '1px solid var(--dsw-alias-border, #d1d5db)', cursor: 'pointer' },
      code: { fontFamily: 'monospace', fontSize: '20px', letterSpacing: '4px', fontWeight: 700 },
      info: { fontSize: '12px', lineHeight: '1.6' },
      deviceList: { display: 'flex', flexDirection: 'column', gap: '6px' },
      deviceRow: { display: 'flex', alignItems: 'center', gap: '8px', padding: '6px 0', borderBottom: '1px solid var(--dsw-alias-border, #e5e7eb)' },
      deviceMain: { flex: 1, minWidth: 0 },
      deviceName: { fontSize: '13px', fontWeight: 600 },
      deviceId: { fontWeight: 400, color: 'var(--dsw-alias-text-secondary, #6b7280)' },
      bindRow: { display: 'flex', alignItems: 'center', gap: '8px', padding: '6px 0', borderBottom: '1px solid var(--dsw-alias-border, #e5e7eb)', flexWrap: 'wrap' },
      /** 群列表一行：折叠态只有「群名 + 群号 + 摘要 + 查看详情」，展开后才铺开明细与规则 */
      groupRow: { display: 'flex', flexDirection: 'column', gap: '6px', padding: '8px 0', borderBottom: '1px solid var(--dsw-alias-border, #e5e7eb)' },
      groupLine: { display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' },
      groupDetail: { display: 'flex', flexDirection: 'column', gap: '8px', padding: '8px 10px', borderRadius: '8px', border: '1px dashed var(--dsw-alias-border, #d1d5db)' },
      detailLine: { display: 'flex', alignItems: 'center', gap: '6px', fontSize: '12px', flexWrap: 'wrap' },
      rulesBox: { display: 'flex', flexDirection: 'column', gap: '8px', paddingTop: '8px', borderTop: '1px solid var(--dsw-alias-border, #e5e7eb)' },
      rulesLine: { display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap', fontSize: '12px' },
      ruleLabel: { fontSize: '12px', fontWeight: 600, minWidth: '48px' },
      // 判定顺序箭头：适用范围 ↓ 触发器 ↓ 限额
      ruleArrow: { fontSize: '12px', color: 'var(--dsw-alias-text-tertiary, #9ca3af)', paddingLeft: '6px', lineHeight: 1 },
      ruleNum: { width: '64px', padding: '4px 6px', borderRadius: '6px', border: '1px solid var(--dsw-alias-border, #d1d5db)' },
      ruleQuiet: { width: '150px', padding: '4px 6px', borderRadius: '6px', border: '1px solid var(--dsw-alias-border, #d1d5db)' },
      /** 免打扰的开始/结束：`<input type="time">` 原生选择器（移动端也能用） */
      ruleClock: { width: '96px', padding: '3px 6px', borderRadius: '6px', border: '1px solid var(--dsw-alias-border, #d1d5db)' },
      ruleTz: { width: '150px', padding: '4px 6px', borderRadius: '6px', border: '1px solid var(--dsw-alias-border, #d1d5db)' },
      chipList: { display: 'flex', gap: '6px', flexWrap: 'wrap' },
      chip: { fontSize: '12px', padding: '2px 8px', borderRadius: '12px', border: '1px solid var(--dsw-alias-border, #d1d5db)', background: 'transparent', cursor: 'pointer', color: 'inherit' },
      chipOn: { fontSize: '12px', padding: '2px 8px', borderRadius: '12px', border: '1px solid var(--dsw-alias-text-success, #16a34a)', background: 'transparent', cursor: 'pointer', color: 'var(--dsw-alias-text-success, #16a34a)' },
      bindSelect: { flex: '1 1 220px', minWidth: '180px', padding: '6px 8px', borderRadius: '6px', border: '1px solid var(--dsw-alias-border, #d1d5db)' },
      bindInput: { width: '130px', padding: '6px 8px', borderRadius: '6px', border: '1px solid var(--dsw-alias-border, #d1d5db)' },
      bindLabel: { width: '110px', padding: '6px 8px', borderRadius: '6px', border: '1px solid var(--dsw-alias-border, #d1d5db)' },
      /** 只读的 chatId 单元（中继模式用；旧迁移行的 private 也用它） */
      bindReadonly: { width: '130px', padding: '6px 8px', fontFamily: 'monospace', fontSize: '13px', color: 'var(--dsw-alias-text-secondary, #6b7280)' },
      /** 只读的会话单元（宽度与下拉框一致，避免换模式时表格跳动） */
      bindStatic: { flex: '1 1 220px', minWidth: '180px', padding: '6px 8px', fontSize: '13px', color: 'var(--dsw-alias-text-secondary, #6b7280)' },
      badge: { fontSize: '11px', padding: '1px 6px', borderRadius: '10px', border: '1px solid var(--dsw-alias-border, #d1d5db)' },
      /** 中继已连接的绿色（error/hint 分别复用红色/灰色） */
      ok: { fontSize: '12px', color: 'var(--dsw-alias-text-success, #16a34a)' },
      // 危险开关：红色标题 + 红色说明 + 顶部红线
      dangerRule: {
        display: 'flex',
        flexDirection: 'column',
        gap: '4px',
        marginTop: '6px',
        paddingTop: '8px',
        borderTop: '1px dashed var(--dsw-alias-border-danger, #dc2626)',
      },
      dangerTitle: { fontSize: '12px', fontWeight: 700, color: 'var(--dsw-alias-text-danger, #dc2626)' },
      dangerHint: { fontSize: '12px', color: 'var(--dsw-alias-text-danger, #dc2626)', opacity: 0.85 },
      relayBox: { display: 'flex', flexDirection: 'column', gap: '6px', padding: '8px 10px', borderRadius: '8px', border: '1px solid var(--dsw-alias-border, #e5e7eb)' },
    }

    /**
     * 错误边界：单个渲染异常不能让整个设置页白屏。
     * （就吃过一次亏——用了未定义的函数，页面直接空白，什么都看不到。）
     */
    class SettingsBoundary extends React.Component {
      constructor(props) {
        super(props)
        this.state = { error: null }
      }
      static getDerivedStateFromError(error) {
        return { error }
      }
      render() {
        if (this.state.error) {
          return h('div', { style: styles.wrap },
            h('h3', { style: styles.label }, 'Pod 桥接'),
            h('div', { style: styles.error },
              `设置页渲染失败：${String(this.state.error?.message ?? this.state.error)}`),
            h('div', { style: styles.hint }, '插件本体仍在运行；修复代码后刷新页面即可恢复。'))
        }
        return this.props.children
      }
    }

    function BridgeSettingsSafe() {
      return h(SettingsBoundary, null, h(BridgeSettings))
    }
    function BridgeSettings() {
      const [config, setConfig] = React.useState(null)
      const [defaults, setDefaults] = React.useState(null)
      const [runtime, setRuntime] = React.useState(null)
      const [sessions, setSessions] = React.useState([])
      const [busy, setBusy] = React.useState(false)
      const [status, setStatus] = React.useState('')
      const [errors, setErrors] = React.useState({})
      const [code, setCode] = React.useState(null)
      const [devices, setDevices] = React.useState([])
      // 中继登录表单。地址用「草稿」表示：null = 跟随 config.relayUrl，
      // 这样登录成功后能自动显示后端归一化过的地址（去尾斜杠），又不会把用户正在输的内容冲掉。
      const [relayUrlDraft, setRelayUrlDraft] = React.useState(null)
      const [relayUser, setRelayUser] = React.useState('')
      const [relayPassword, setRelayPassword] = React.useState('')
      // 中继模式下的「新增绑定」草稿
      const [newChatId, setNewChatId] = React.useState('')
      const [newSessionId, setNewSessionId] = React.useState('')
      // 单独标出「哪个按钮在跑」：busy 是全局互斥，用它当按钮文案会张冠李戴
      const [relayBusy, setRelayBusy] = React.useState(false)
      const [bindBusy, setBindBusy] = React.useState(false)
      const [logoutBusy, setLogoutBusy] = React.useState(false)
      /** 正在解除的那一行的 chatId（'' = 没有行在跑）：让「解除」只对自己那行显示进度 */
      const [unbindChatId, setUnbindChatId] = React.useState('')
      /** 群详情展开状态：groupId → true（默认全部收起，成员一多才不会糊成一片） */
      const [expandedGroups, setExpandedGroups] = React.useState({})
      /** 群规则草稿：groupId → 草稿。只在用户改过之后才出现，取消/保存后删掉，回到 config 的值 */
      const [ruleDrafts, setRuleDrafts] = React.useState({})
      /** 正在保存规则的那一行（'' = 没有行在跑） */
      const [ruleBusyGroup, setRuleBusyGroup] = React.useState('')
      /** 每行规则区的错误：groupId → 一句话（复用红字样式） */
      const [ruleErrors, setRuleErrors] = React.useState({})
      /** 每行规则区的“已保存”：groupId → 文案，2 秒后自己消失（不用顶部状态条，那里看不见） */
      const [ruleSaved, setRuleSaved] = React.useState({})
      const markRuleSaved = React.useCallback((groupId) => {
        setRuleSaved((prev) => ({ ...prev, [groupId]: '已保存' }))
        setTimeout(() => {
          setRuleSaved((prev) => {
            if (!prev[groupId]) return prev
            const next = { ...prev }
            delete next[groupId]
            return next
          })
        }, 2500)
      }, [])

      // 状态提示自动消失：否则上一条"点保存生效"会一直挂在那里，看起来像卡住
      const statusTimer = React.useRef(null)
      const flashStatus = React.useCallback((text, ms = 6000) => {
        if (statusTimer.current) {
          clearTimeout(statusTimer.current)
          statusTimer.current = null
        }
        setStatus(text)
        if (text && ms > 0) {
          statusTimer.current = setTimeout(() => {
            statusTimer.current = null
            setStatus('')
          }, ms)
        }
      }, [])
      React.useEffect(() => () => {
        if (statusTimer.current) clearTimeout(statusTimer.current)
      }, [])

      const loadAll = React.useCallback(async () => {
        try {
          const res = await fetch(CONFIG_PATH, { cache: 'no-store' })
          const body = await res.json().catch(() => null)
          if (!res.ok || !body?.ok) throw new Error(body?.error ?? `HTTP ${res.status}`)
          setConfig(body.config)
          setDefaults(body.defaults ?? null)
          setRuntime(body.runtime ?? null)
          const sres = await fetch(SESSIONS_PATH, { cache: 'no-store' })
          const sbody = await sres.json().catch(() => null)
          if (sres.ok && sbody?.ok) setSessions(sbody.items ?? [])
          const dres = await fetch(CLIENTS_PATH, { cache: 'no-store' })
          const dbody = await dres.json().catch(() => null)
          if (dres.ok && dbody?.ok) setDevices(dbody.items ?? [])
        } catch (err) {
          setErrors({ _: err instanceof Error ? err.message : String(err) })
        }
      }, [])

      React.useEffect(() => {
        void loadAll()
      }, [loadAll])

      const setField = (key, value) => {
        setStatus('')
        setConfig((current) => (current ? { ...current, [key]: value } : current))
      }

      // 有中继时联系人来自中继、会话映射在本机，这张表只做只读镜像——save 里要用，先定义
      const relayMode = config?.relayTokenSet === true

      const save = React.useCallback(
        async (event) => {
          event.preventDefault()
          if (busy || !config) return

          // ① 先做本地校验（**在 setBusy 之前**：早退不能让按钮卡在「保存中…」）
          const allRows = Array.isArray(config?.bindings) ? config.bindings : []
          const rowsToSave = []
          // 有中继时不校验也不回写这张表：联系人归中继、会话映射归本机，
          // 按本地规则（8 位数字 / 不重复）校验会把中继的号码误判成错误，
          // 回写则会把面板上的镜像状态抄进 settings.json（覆盖真实映射）。
          if (!relayMode) {
            const seenChatIds = new Set()
            for (const [index, row] of allRows.entries()) {
              const chatId = String(row.chatId ?? '').trim()
              const sessionId = String(row.sessionId ?? '').trim()
              const label = String(row.label ?? '').trim()
              // 完全空的行直接跳过（用户点了「添加配对」又没填）
              if (chatId === '' && sessionId === '') continue
              if (chatId === '' || sessionId === '') {
                setErrors({ bindings: `第 ${index + 1} 条配对没填全（会话和 chatId 都要填）` })
                setBusy(false)
                return
              }
              if (seenChatIds.has(chatId)) {
                setErrors({ bindings: `chatId「${chatId}」出现了两次：一个 chatId 只能指向一个会话，多台设备请填各自的 chatId` })
                setBusy(false)
                return
              }
              if (chatId !== 'private' && !/^\d{8}$/.test(chatId)) {
                setErrors({ bindings: `第 ${index + 1} 条的 chatId「${chatId}」不是 8 位数字` })
                setBusy(false)
                return
              }
              seenChatIds.add(chatId)
              rowsToSave.push({ chatId, sessionId, label })
            }
          }

          // ② 校验通过才开始保存
          setBusy(true)
          setErrors({})
          setStatus('')
          const payload = { ...config, bindings: rowsToSave }
          // 中继字段面板一律不写：
          //   · relayTokenSet 是后端算出来的只读位，validatePatch 不认它，原样回传会被判「未知配置项」；
          //   · 地址与账号归「连接」管，保存配置不该顺手覆盖凭据。
          delete payload.relayTokenSet
          delete payload.relayUrl
          delete payload.relayAccountId
          // 群列表是后端 join 出来的只读镜像（不是配置项），回传会被判「未知配置项」；
          // 群成员是否已接入取决于 bindings，所以群区没有任何独立状态要保存。
          delete payload.groups
          if (relayMode) delete payload.bindings
          try {
            const res = await fetch(CONFIG_PATH, {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify(payload),
            })
            const body = await res.json().catch(() => null)
            if (!res.ok || !body?.ok) {
              setErrors(body?.errors ?? { _: body?.error ?? '保存失败' })
              return
            }
            setConfig(body.config)
            setRuntime(body.runtime ?? null)
            flashStatus('已保存，新参数立即生效。')
          } catch (err) {
            setErrors({ _: err instanceof Error ? err.message : String(err) })
          } finally {
            setBusy(false)
          }
        },
        [busy, config, relayMode],
      )

      // ── 配对表（bindings）──────────────────────────────────────────
      const bindingRows = Array.isArray(config?.bindings) ? config.bindings : []
      // 中继模式下"只在中继上存在、本机没接会话、也没接入"的行不属于配对表：
      // 它不是坏掉的绑定，只是"还没接的号"，单独一句话提示就够了。
      const pairedRows = relayMode
        ? bindingRows.filter((row) => row.attached === true || String(row.sessionId ?? '') !== '')
        : bindingRows
      const orphanRows = relayMode
        ? bindingRows.filter((row) => row.attached !== true && String(row.sessionId ?? '') === '')
        : []
      const chatIdCounts = new Map()
      const sessionCounts = new Map()
      for (const row of pairedRows) {
        if (row.chatId) chatIdCounts.set(row.chatId, (chatIdCounts.get(row.chatId) ?? 0) + 1)
        if (row.sessionId) sessionCounts.set(row.sessionId, (sessionCounts.get(row.sessionId) ?? 0) + 1)
      }
      const duplicateChatIds = new Set(
        [...chatIdCounts.entries()].filter(([, count]) => count > 1).map(([chatId]) => chatId),
      )
      /** index -> 是否是同会话的第 2+ 行（旧数据可能残留；新绑定会被拒） */
      const sameSessionSecond = {}
      {
        const seen = new Set()
        pairedRows.forEach((row, index) => {
          if (!row.sessionId) return
          if (seen.has(row.sessionId)) sameSessionSecond[index] = true
          else seen.add(row.sessionId)
        })
      }
      // “有没有可投递的目标”看会话映射，不看联系人条数：未接入的号也占一行
      const boundMissing = !bindingRows.some((row) => String(row.sessionId ?? '').trim() !== '')

      // ── 群列表（后端已 join：群名/成员来自中继，成员「已接入」来自本机配对表）──
      // 群本身没有"接入"这个动作（成员号接上会话它就自动可用）；这里能改的是收发规则。
      const groupRows = Array.isArray(config?.groups) ? config.groups : []
      /** 触发策略 → 面板文案（与 src/groups.js 的 GROUP_TRIGGER_LABELS 对齐） */
      function triggerText(trigger) {
        if (trigger === 'all') return '全员响应（每条都唤醒会话）'
        if (trigger === 'human-only') return '仅人发言时响应'
        return '仅被点名时响应（没点名的只旁观，不回复）'
      }

      // ── 中继（V3）──────────────────────────────────────────────────
      const relayInfo = runtime?.relay ?? null
      const relaySummary = describeRelay(relayInfo)
      const relayToneStyle =
        relaySummary.tone === 'ok' ? styles.ok : relaySummary.tone === 'bad' ? styles.error : styles.hint
      /** 地址输入框：没动过就跟着配置走（登录后能看到后端归一化的地址） */
      const relayUrlValue = relayUrlDraft === null ? String(config?.relayUrl ?? '') : relayUrlDraft
      const relayCanConnect = relayUrlValue.trim() !== '' && relayUser.trim() !== '' && relayPassword !== ''

      /** 会话 id → 一句可读的名字（中继模式下会话列只读，用这个渲染）。
       *  只显示标题：id 以 `session-` 开头，截前 6 位永远是 "sessio"，没有信息量。 */
      function sessionLabel(sessionId) {
        const want = String(sessionId ?? '').trim()
        if (want === '') return '— 未接入 —'
        const found = sessions.find((item) => String(item.sessionId) === want)
        return found ? String(found.title || '未命名会话') : '未知会话'
      }

      /** chatId 只收数字，最多 8 位（旧迁移行 private 走只读展示，不经过这里） */
      function sanitizeChatId(value) {
        return String(value ?? '').replace(/\D/g, '').slice(0, 8)
      }

      /** 整理草稿行：只做 trim，**不过滤空行**（否则刚点「添加一行」就被丢掉） */
      function normalizeRows(rows) {
        return rows.map((row) => ({
          chatId: String(row.chatId ?? '').trim(),
          sessionId: String(row.sessionId ?? '').trim(),
          label: String(row.label ?? '').trim(),
        }))
      }

      const setBindings = React.useCallback((rows) => {
        setConfig((prev) => ({ ...prev, bindings: normalizeRows(rows) }))
      }, [])

      const addBinding = React.useCallback(() => {
        const rows = Array.isArray(config?.bindings) ? config.bindings : []
        setBindings([...rows, { chatId: '', sessionId: '', label: '' }])
      }, [config, setBindings])

      const removeBinding = React.useCallback(
        (index) => {
          const rows = Array.isArray(config?.bindings) ? config.bindings : []
          setBindings(rows.filter((_, i) => i !== index))
        },
        [config, setBindings],
      )

      const updateBinding = React.useCallback(
        (index, patch) => {
          const rows = Array.isArray(config?.bindings) ? config.bindings : []
          setBindings(rows.map((row, i) => (i === index ? { ...row, ...patch } : row)))
        },
        [config, setBindings],
      )

      const makeCode = React.useCallback(async () => {
        setBusy(true)
        setErrors({})
        try {
          const res = await fetch(CODE_PATH, { method: 'POST' })
          const body = await res.json().catch(() => null)
          if (!res.ok || !body?.ok) throw new Error(body?.error ?? '生成失败')
          setCode(body)
          flashStatus('配对码 5 分钟内有效，仅可使用一次。')
        } catch (err) {
          setErrors({ _: err instanceof Error ? err.message : String(err) })
        } finally {
          setBusy(false)
        }
      }, [])

      const revokeOne = React.useCallback(async (device) => {
        if (busy) return
        const canConfirm = typeof window !== 'undefined' && typeof window.confirm === 'function'
        if (canConfirm && !window.confirm(`移除设备「${device.deviceName || '未命名设备'}」？\n\n它会立刻断开，需要重新配对；其它设备不受影响。`)) {
          return
        }
        setBusy(true)
        try {
          const res = await fetch(REVOKE_ONE_PATH, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ id: device.id }),
          })
          const body = await res.json().catch(() => null)
          if (!res.ok || !body?.ok) throw new Error(body?.error ?? `HTTP ${res.status}`)
          setStatus(`已移除设备 ${device.deviceName || device.id}`)
          await loadAll()
        } catch (err) {
          setErrors({ _: err instanceof Error ? err.message : String(err) })
        } finally {
          setBusy(false)
        }
      }, [busy, loadAll])

      const revoke = React.useCallback(async () => {

        if (busy) return
        const ok = typeof window === 'undefined' || typeof window.confirm !== 'function'
          ? true
          : window.confirm('吊销全部客户端凭证？已连接的 App 会立刻断开，需要重新配对。')
        if (!ok) return
        setBusy(true)
        try {
          await fetch(REVOKE_PATH, { method: 'POST' })
          flashStatus('已吊销。')
          setCode(null)
          await loadAll()
        } catch (err) {
          setErrors({ _: err instanceof Error ? err.message : String(err) })
        } finally {
          setBusy(false)
        }
      }, [busy, loadAll])

      /**
       * 登录中继：地址 + 账号 + 密码换 bridge token，token 由后端落盘。
       * 密码不落任何地方——成功后就从内存里清掉。
       */
      const relayLogin = React.useCallback(async () => {
        if (busy) return
        const url = relayUrlValue.trim()
        const accountId = relayUser.trim()
        const password = relayPassword
        if (!url || !accountId || !password) {
          setErrors({ relay: '地址、账号（如 u1）、密码都要填。' })
          return
        }
        setBusy(true)
        setRelayBusy(true)
        setErrors({})
        try {
          const res = await fetch(RELAY_LOGIN_PATH, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ url, accountId, password }),
          })
          const body = await res.json().catch(() => null)
          if (!res.ok || !body?.ok) {
            setErrors({ relay: humanError(body, res.status) })
            return
          }
          if (body.config) setConfig(body.config)
          if (body.runtime) setRuntime(body.runtime)
          setRelayPassword('')
          setRelayUrlDraft(null)
          flashStatus(`已登录中继（账号 ${body.accountId ?? body.config?.relayAccountId ?? '—'}）。`)
          await loadAll()
        } catch (err) {
          setErrors({ relay: err instanceof Error ? err.message : String(err) })
        } finally {
          setRelayBusy(false)
          setBusy(false)
        }
      }, [busy, relayUrlValue, relayUser, relayPassword, loadAll, flashStatus])

      /** 中继模式下的「新增绑定」：号交给中继标 attached，会话映射写本机。 */
      const bindChat = React.useCallback(async () => {
        if (busy) return
        const chatId = newChatId.trim()
        const sessionId = newSessionId
        if (!chatId || !sessionId) {
          setErrors({ bind: '号码和会话都要填。' })
          return
        }
        // 一个会话只能接一个号：先在本地面板拦一道，省一次往返（后端还会再校验）
        const taken = bindingRows.find((row) => row.sessionId === sessionId && row.chatId !== chatId)
        if (taken) {
          setErrors({ bind: `该会话已绑定 ${taken.chatId}，请先解除` })
          return
        }
        setBusy(true)
        setBindBusy(true)
        setErrors({})
        try {
          const res = await fetch(BIND_PATH, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ chatId, sessionId }),
          })
          const body = await res.json().catch(() => null)
          if (!res.ok || !body?.ok) {
            setErrors({ bind: humanError(body, res.status) })
            return
          }
          if (body.config) setConfig(body.config)
          if (body.runtime) setRuntime(body.runtime)
          setNewChatId('')
          setNewSessionId('')
          flashStatus(`已绑定「${chatId}」。`)
          // 联系人来自中继、会话映射在本机：重拉一遍再拼行，别只信本地草稿
          await loadAll()
        } catch (err) {
          setErrors({ bind: err instanceof Error ? err.message : String(err) })
        } finally {
          setBindBusy(false)
          setBusy(false)
        }
      }, [busy, newChatId, newSessionId, bindingRows, loadAll, flashStatus])

      /** 解除接入（不删联系人）：中继上只把 attached 置回 false。 */
      const unbindChat = React.useCallback(async (chatId) => {
        if (busy) return
        const target = String(chatId ?? '').trim()
        if (!target) return
        const canConfirm = typeof window !== 'undefined' && typeof window.confirm === 'function'
        if (canConfirm && !window.confirm(`解除「${target}」与这个会话的接入？\n\n只把这个号从桥接上摘下来：中继上的联系人和历史都留着，App 里会显示「未接入」。\n本机的会话映射会清掉，换别的号继续用这个会话不受影响。`)) {
          return
        }
        setBusy(true)
        setUnbindChatId(target)
        setErrors({})
        try {
          const res = await fetch(UNBIND_PATH, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ chatId: target }),
          })
          const body = await res.json().catch(() => null)
          if (!res.ok || !body?.ok) {
            setErrors({ unbind: `解除「${target}」失败：${humanError(body, res.status)}` })
            return
          }
          if (body.config) setConfig(body.config)
          if (body.runtime) setRuntime(body.runtime)
          flashStatus(`已解除「${target}」。`)
          await loadAll()
        } catch (err) {
          setErrors({ unbind: err instanceof Error ? err.message : String(err) })
        } finally {
          setUnbindChatId('')
          setBusy(false)
        }
      }, [busy, loadAll, flashStatus])

      /** 断开中继：清服务端凭据（客户端只能走中继，断开后手机就收不到了）。 */
      const relayLogout = React.useCallback(async () => {
        if (busy) return
        const canConfirm = typeof window !== 'undefined' && typeof window.confirm === 'function'
        if (
          canConfirm &&
          !window.confirm(
            '断开中继吗？\n\n' +
              '· 本机保存的中继凭据会被清空\n' +
              '· 手机将收不到消息，直到重新连接（客户端只走中继，没有直连回退）\n' +
              '· 想再连回来，需要重新填地址、账号、密码',
          )
        ) {
          return
        }
        setBusy(true)
        setLogoutBusy(true)
        setErrors({})
        try {
          const res = await fetch(RELAY_LOGOUT_PATH, { method: 'POST' })
          const body = await res.json().catch(() => null)
          if (!res.ok || !body?.ok) {
            setErrors({ relay: humanError(body, res.status) })
            return
          }
          if (body.config) setConfig(body.config)
          if (body.runtime) setRuntime(body.runtime)
          // 表单一起清：留着旧地址/账号会让人以为还连着
          setRelayUrlDraft('')
          setRelayUser('')
          setRelayPassword('')
          flashStatus('已断开中继。')
          await loadAll()
        } catch (err) {
          setErrors({ relay: err instanceof Error ? err.message : String(err) })
        } finally {
          setLogoutBusy(false)
          setBusy(false)
        }
      }, [busy, loadAll, flashStatus])

      // ── 群详情 / 规则编辑 ──────────────────────────────────────────────
      // 折叠态只有一行摘要；成员明细、投递会话、规则编辑都在同一个展开区里，
      // 不做弹窗：规则是"看着这个群、顺手调"的东西，弹窗会把上下文挡掉。
      const toggleGroupDetail = (groupId) => {
        setExpandedGroups((prev) => ({ ...prev, [groupId]: !prev[groupId] }))
      }

      /** 改草稿：第一次改动才建草稿（没改过就跟着 config 走，保存后自动回到已存值）。 */
      const patchRuleDraft = (groupId, base, patch) => {
        setRuleDrafts((prev) => ({ ...prev, [groupId]: { ...(prev[groupId] ?? base), ...patch } }))
      }

      const toggleRuleMember = (groupId, base, memberId) => {
        const draft = ruleDrafts[groupId] ?? base
        const current = Array.isArray(draft.members) ? draft.members : []
        const members = current.includes(memberId)
          ? current.filter((id) => id !== memberId)
          : [...current, memberId]
        patchRuleDraft(groupId, base, { members })
      }

      const resetRuleDraft = (groupId) => {
        setRuleDrafts((prev) => {
          const next = { ...prev }
          delete next[groupId]
          return next
        })
        setRuleErrors((prev) => ({ ...prev, [groupId]: '' }))
      }

      /** 保存规则：桥接代转发到中继（token 不下发面板），成功后重拉配置。 */
      const saveGroupRules = async (groupId, base) => {
        if (ruleBusyGroup !== '') return
        const draft = ruleDrafts[groupId] ?? base
        setRuleBusyGroup(groupId)
        setRuleErrors((prev) => ({ ...prev, [groupId]: '' }))
        try {
          const res = await fetch(GROUP_RULES_PATH, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ groupId, rules: rulesBodyOf(draft) }),
          })
          const body = await res.json().catch(() => null)
          if (!res.ok || !body?.ok) throw new Error(humanError(body, res.status))
          if (body.config) setConfig(body.config)
          if (body.runtime) setRuntime(body.runtime)
          resetRuleDraft(groupId)
          markRuleSaved(groupId)
          await loadAll()
        } catch (err) {
          setRuleErrors((prev) => ({
            ...prev,
            [groupId]: err instanceof Error ? err.message : String(err),
          }))
        } finally {
          setRuleBusyGroup('')
        }
      }

      if (config === null) {
        return h('div', { style: styles.wrap },
          h('h3', { style: styles.label }, 'Pod 桥接'),
          errors._
            ? h('div', { style: styles.error }, String(errors._))
            : h('div', { style: styles.hint }, '读取配置中…'))
      }

      // boundMissing 现在按「配对表是否为空」判断（见上方 bindingRows）

      return h(
        'form',
        { style: styles.wrap, onSubmit: save },
        h('h3', { style: styles.label }, 'Pod 桥接'),
        h('div', { style: styles.hint },
          '把手机/电脑上的 Pod App 接到一个 DSH 会话：App 发的消息投进会话，会话的回复推回 App。',
          ' 与 DSH-Tick 无关——tick 管"什么时候叫醒"，桥接管"人说了什么、怎么回"。'),

        h('div', { style: { display: 'flex', alignItems: 'center', gap: '8px', marginTop: '4px' } },
          h('input', {
            id: 'pod-enabled',
            type: 'checkbox',
            checked: config.enabled !== false,
            disabled: busy,
            onChange: (event) => setField('enabled', event.target.checked),
          }),
          h('label', { htmlFor: 'pod-enabled', style: styles.label }, '启用桥接'),
        ),
        h('div', { style: styles.hint },
          '关闭后手机发来的消息会被**拒绝**（不暂存），并回一条系统提示。',
          ' 勾选/取消后需要点下方「保存配置」才生效——保存即生效，不需要重载插件。'),

        // ── 中继 ──────────────────────────────────────────────────────
        h('div', { style: styles.relayBox },
          h('label', { style: styles.label }, '中继'),
          h('div', { style: styles.hint },
            '手机必须经中继才能连上：先在本机 App 注册 Pod 账号（得到 u1 这样的号），再用它登录这里。',
            ' 直连模式已移除——8787 这个端口只留作本机调试的 /health。'),

          relayMode
            ? h('div', { style: styles.info },
                `已登录：账号 ${config.relayAccountId || '—'}`,
                h('br'),
                `地址：${config.relayUrl || '—'}`)
            : null,

          h('div', { style: styles.actions },
            h('input', {
              style: { ...styles.shortInput, width: '240px' },
              value: relayUrlValue,
              disabled: busy,
              placeholder: 'http://127.0.0.1:8800',
              onChange: (event) => setRelayUrlDraft(event.target.value),
            }),
            h('input', {
              style: styles.shortInput,
              value: relayUser,
              disabled: busy,
              placeholder: 'Pod 账号（如 u1）',
              onChange: (event) => setRelayUser(event.target.value),
            }),
            h('input', {
              style: styles.shortInput,
              type: 'password',
              value: relayPassword,
              disabled: busy,
              placeholder: 'Pod 密码',
              onChange: (event) => setRelayPassword(event.target.value),
            }),
            h('button', {
              type: 'button',
              style: styles.button,
              disabled: busy || !relayCanConnect,
              onClick: () => void relayLogin(),
            }, relayBusy ? '连接中…' : (relayMode ? '重新连接' : '连接')),
            // 断开只在真有凭据时出现：没连的时候摆一个「断开」只会让人多想
            relayMode
              ? h('button', {
                  type: 'button',
                  style: styles.button,
                  disabled: busy,
                  onClick: () => void relayLogout(),
                }, logoutBusy ? '断开中…' : '断开')
              : null,
          ),
          h('div', { style: relayToneStyle }, `中继：${relaySummary.text}`),
          h('div', { style: styles.hint },
            '先在本机 App 里注册 Pod 账号（会得到 u1 这样的账号），再用它登录这里——桥接只登录已有账号，不负责注册。',
            ' 地址 / Pod 账号 / Pod 密码只在点「连接」时用，密码不保存；改地址或换账号要重新点「连接」。'),
          relayMode
            ? h('div', { style: styles.hint },
                '「断开」会清空本机保存的中继凭据，之后手机就收不到消息了（直连模式已移除，只能重新连接中继）。')
            : null,
          errors.relay ? h('div', { style: styles.error }, String(errors.relay)) : null,
        ),

        h('div', { style: styles.row },
          h('label', { style: styles.label }, '会话 ↔ chatId 配对'),
          h('div', { style: styles.hint },
            relayMode
              ? '联系人来自中继（号由中继发，这里只读）；「接到哪个会话」只存在本机。新增绑定用下方那一行，解除用行尾的「解除」。'
              : '未连接中继。绑定关系在中继那边，连上后这里会显示中继下发的联系人。'),

          // 迁移提示：还没有联系人、但旧配置里有 sessionId
          bindingRows.length === 0 && (config?.sessionId ?? '') !== '' && relayMode
            ? h('div', { style: styles.hint }, '中继上还没有联系人。')
            : null,

          pairedRows.length === 0
            ? (relayMode
                ? h('div', { style: styles.hint }, '在下面「新增绑定」里填号码 + 选会话。')
                : null)
            : h('div', { style: styles.deviceList },
                ...pairedRows.map((row, index) => {
                  const dup = duplicateChatIds.has(row.chatId) && row.chatId !== ''
                  // 中继模式下两列只读：联系人归中继，会话映射只能经由「绑定」写入
                  const sessionCell = relayMode
                    ? h('span', { style: styles.bindStatic }, sessionLabel(row.sessionId))
                    : h('select', {
                        style: styles.bindSelect,
                        value: row.sessionId,
                        disabled: busy,
                        onChange: (event) => updateBinding(index, { sessionId: event.target.value }),
                      },
                        h('option', { value: '' }, '— 选择会话 —'),
                        ...sessions.map((item) =>
                          h('option', { key: item.sessionId, value: item.sessionId },
                            `${item.title || '未命名会话'} · ${String(item.sessionId).slice(0, 6)}${item.running ? ' · 运行中' : ''}`),
                        ),
                      )
                  const chatIdCell = relayMode || row.chatId === 'private'
                    ? h('span', { style: styles.bindReadonly }, row.chatId === 'private' ? 'private' : (String(row.chatId ?? '') || '—'))
                    : h('input', {
                        style: styles.bindInput,
                        value: row.chatId,
                        disabled: busy,
                        placeholder: '8 位数字',
                        inputMode: 'numeric',
                        onChange: (event) => updateBinding(index, { chatId: sanitizeChatId(event.target.value) }),
                      })
                  const labelCell = relayMode
                    ? (String(row.label ?? '').trim() !== '' ? h('span', { style: styles.hint }, row.label) : null)
                    : h('input', {
                        style: styles.bindLabel,
                        value: row.label ?? '',
                        disabled: busy,
                        placeholder: '备注（可选）',
                        onChange: (event) => updateBinding(index, { label: event.target.value }),
                      })
                  return h('div', { key: `bind-${index}`, style: styles.bindRow },
                    sessionCell,
                    chatIdCell,
                    labelCell,
                    // attached 来自中继（它只知道“接上了没有”），会话是本地选的
                    relayMode ? h('span', { style: row.attached ? styles.badge : styles.hint }, row.attached ? '已接入' : '未接入') : null,
                    row.chatId === 'private' ? h('span', { style: styles.badge }, '主对话') : null,
                    sameSessionSecond[index] ? h('span', { style: styles.error }, '同会话重复') : null,
                    dup ? h('span', { style: styles.error }, 'chatId 重复') : null,
                    // 中继模式：只有「已接入」才有得解除（调 /detach，只置 attached=false）。
                    // 未接入的行不显示按钮——点它只会把 false 再置一次 false，看着像"解除了没反应"。
                    relayMode
                      ? (row.attached
                          ? h('button', {
                              type: 'button',
                              style: styles.button,
                              disabled: busy,
                              onClick: () => void unbindChat(row.chatId),
                            }, unbindChatId === row.chatId ? '解除中…' : '解除')
                          : h('span', { style: styles.hint }, '在下方「新增绑定」里接入'))
                      : h('button', {
                          type: 'button',
                          style: styles.button,
                          disabled: busy,
                          onClick: () => removeBinding(index),
                        }, '×'),
                  )
                }),
              ),

          relayMode
            ? h('div', { style: styles.bindRow },
                h('input', {
                  style: { ...styles.bindInput, width: '160px' },
                  value: newChatId,
                  disabled: busy,
                  placeholder: '号码，如 10000042',
                  inputMode: 'numeric',
                  onChange: (event) => setNewChatId(event.target.value),
                }),
                h('select', {
                  style: styles.bindSelect,
                  value: newSessionId,
                  disabled: busy,
                  onChange: (event) => setNewSessionId(event.target.value),
                },
                  h('option', { value: '' }, '— 选择会话 —'),
                  ...sessions.map((item) =>
                    h('option', { key: item.sessionId, value: item.sessionId },
                      `${item.title || '未命名会话'} · ${String(item.sessionId).slice(0, 6)}${item.running ? ' · 运行中' : ''}`),
                  ),
                ),
                h('button', {
                  type: 'button',
                  style: styles.button,
                  // 防呆：两样都填了才让点（否则点下去只会拿到 missing_fields）
                  disabled: busy || newChatId.trim() === '' || newSessionId === '',
                  onClick: () => void bindChat(),
                }, bindBusy ? '绑定中…' : '绑定'),
                h('span', { style: styles.hint }, '新增绑定'),
              )
            : null,
          relayMode ? h('div', { style: styles.hint },
            bindingRows.length > 0 ? `中继上当前 ${bindingRows.length} 个联系人。` : '',
            ' 解除只断开会话接入，联系人和聊天记录都还在（App 显示「未接入」）。') : null,
          // 只在中继上、还没接会话的号：不占配对表，单独提示一句
          orphanRows.length > 0
            ? h('div', { style: styles.hint },
                `还没接的：${orphanRows.map((row) => row.chatId).join('、')}（用下方「新增绑定」接入）`)
            : null,
          errors.bind ? h('div', { style: styles.error }, String(errors.bind)) : null,
          errors.unbind ? h('div', { style: styles.error }, String(errors.unbind)) : null,
          boundMissing ? h('div', { style: styles.error }, '没有任何一个号接到会话时，App 发来的消息无法投递。') : null,
        ),

        // ── 群聊 ───────────────────────────────────────────────────────
        // 群不是"接入到某个会话的房间"，而是成员 chatId 的集合：
        // 成员号在下面的配对表里接上会话，群消息就投给那个会话。
        // 折叠态只有一行摘要；展开后才铺开成员明细、投递会话和规则编辑。
        h('div', { style: styles.row },
          h('label', { style: styles.label }, '群聊'),
          h('div', { style: styles.hint },
            '群在手机 App 里建（成员是本账号下的 agent）。成员里的号接到哪个会话，群消息就投给哪个会话；',
            '只有命中触发规则、且没被例外/限额拦下的消息才会唤醒会话，其余只注入上下文。'),
          !relayMode
            ? h('div', { style: styles.hint }, '连上中继并同步后，这里会显示账号所在的群。')
            : null,
          relayMode && groupRows.length === 0
            ? h('div', { style: styles.hint }, '中继上还没有群（在 App 里建群并把自己的 agent 加进去）。')
            : null,
          groupRows.length > 0
            ? h('div', { style: styles.deviceList },
                ...groupRows.map((row) => {
                  const chatMembers = (row.members ?? []).filter((member) => member.type === 'chat')
                  const attachedMembers = chatMembers.filter((member) => member.attached === true)
                  const attachedSessions = [
                    ...new Set(attachedMembers.map((member) => member.sessionId)),
                  ].filter(Boolean)
                  const pendingMembers = chatMembers.filter((member) => member.attached !== true)
                  const expanded = expandedGroups[row.groupId] === true
                  const draft = ruleDrafts[row.groupId] ?? rulesDraftOf(row.rules)
                  const ownerId = String(row.ownerAccountId ?? '').trim()
                  const accountId = String(config?.relayAccountId ?? '').trim()
                  // 中继 /sync 目前不带 ownerAccountId：带了才校验，没带就放行（v1 都是自己的群）
                  const canEditRules = !(ownerId !== '' && accountId !== '' && ownerId !== accountId)
                  const summaryText =
                    String(row.summary ?? '').trim() ||
                    `${attachedMembers.length}/${chatMembers.length} 成员已接入 · ${triggerLabelOf(row.trigger)}`
                  const saving = ruleBusyGroup === row.groupId
                  return h('div', { key: `group-${row.groupId}`, style: styles.groupRow },
                    // 折叠态：一行摘要，成员再多也不糊成一片
                    h('div', { style: styles.groupLine },
                      h('span', { style: styles.deviceName }, row.name || '（未命名群）'),
                      h('span', { style: styles.deviceId }, row.groupId),
                      h('span', { style: styles.hint }, summaryText),
                      h('button', {
                        type: 'button',
                        style: { ...styles.button, marginLeft: 'auto' },
                        onClick: () => toggleGroupDetail(row.groupId),
                      }, expanded ? '收起' : '查看详情'),
                    ),
                    expanded
                      ? h('div', { style: styles.groupDetail },
                          // ① 成员逐行
                          h('div', { style: styles.row },
                            h('span', { style: styles.label }, '成员'),
                            chatMembers.length === 0
                              ? h('div', { style: styles.hint }, '群里还没有 agent 成员（在手机 App 里把号加进群）。')
                              : null,
                            ...chatMembers.map((member) =>
                              h('div', { key: `member-${member.id}`, style: styles.detailLine },
                                h('span', null, member.name || member.id),
                                h('span', { style: styles.deviceId }, member.id),
                                h('span', { style: member.attached ? styles.ok : styles.hint },
                                  member.attached ? '已接入' : '未接入'),
                                member.attached
                                  ? h('span', { style: styles.hint }, `→ ${sessionLabel(member.sessionId)}`)
                                  : null,
                              ),
                            ),
                          ),
                          // ② 投递到哪些会话
                          attachedSessions.length > 0
                            ? h('div', { style: styles.hint },
                                `投递到：${attachedSessions.map((sessionId) => sessionLabel(sessionId)).join('、')}`)
                            : h('div', { style: styles.hint },
                                '还没有成员接入会话：先到「会话 ↔ chatId 配对」里接上，群消息才会送到会话。'),
                          pendingMembers.length > 0
                            ? h('div', { style: styles.hint },
                                `${pendingMembers.map((member) => member.name || member.id).join('、')} 还没接会话（未接入的号收不到群消息）。`)
                            : null,
                          // ③ 规则编辑（与只读明细同一个展开区，不做弹窗）
                          h('div', { style: styles.rulesBox },
                            h('div', { style: styles.rulesLine },
                              h('span', { style: styles.label }, '规则'),
                              h('span', { style: styles.hint },
                                '中继只存、执行在桥接：保存后下一条群消息就按新规则判定。'),
                            ),
                            canEditRules ? null : h('div', { style: styles.hint }, '只有群主能改规则。'),
                            h('div', { style: styles.hint },
                              '判定顺序：适用范围（最高优先级）→ 触发器 → 限额；上层否决下层，限额只降不升。'),
                            h('div', { style: styles.rulesLine },
                              h('span', { style: styles.ruleLabel }, '适用范围'),
                              h('select', {
                                style: styles.bindInput,
                                value: draft.mode,
                                disabled: !canEditRules || saving,
                                onChange: (event) =>
                                  patchRuleDraft(row.groupId, draft, { mode: event.target.value }),
                              },
                                ...GROUP_EXCEPTION_OPTIONS.map((option) =>
                                  h('option', { key: option.value, value: option.value }, option.label)),
                              ),
                              draft.mode === 'all'
                                ? h('span', { style: styles.hint }, '不按成员过滤')
                                : h('span', { style: styles.chipList },
                                    ...chatMembers.map((member) => {
                                      const picked = draft.members.includes(member.id)
                                      return h('button', {
                                        key: `pick-${member.id}`,
                                        type: 'button',
                                        title: member.id,
                                        style: picked ? styles.chipOn : styles.chip,
                                        disabled: !canEditRules || saving,
                                        onClick: () => toggleRuleMember(row.groupId, draft, member.id),
                                      }, member.name || member.id)
                                    }),
                                  ),
                            ),
                            h('div', { style: styles.ruleArrow }, '↓'),
                            h('div', { style: styles.rulesLine },
                              h('span', { style: styles.ruleLabel }, '触发器'),
                              h('select', {
                                style: styles.bindInput,
                                value: draft.trigger,
                                disabled: !canEditRules || saving,
                                onChange: (event) =>
                                  patchRuleDraft(row.groupId, draft, { trigger: event.target.value }),
                              },
                                ...GROUP_TRIGGER_OPTIONS.map((option) =>
                                  h('option', { key: option.value, value: option.value }, option.label)),
                              ),
                              h('span', { style: styles.hint }, triggerText(draft.trigger)),
                            ),
                            h('div', { style: styles.ruleArrow }, '↓'),
                            h('div', { style: styles.rulesLine },
                              h('span', { style: styles.ruleLabel }, '限额'),
                              h('span', null, '每条消息最多唤醒'),
                              h('input', {
                                style: styles.ruleNum,
                                type: 'number',
                                min: 0,
                                max: 99,
                                value: draft.roundBudget,
                                disabled: !canEditRules || saving,
                                onChange: (event) =>
                                  patchRuleDraft(row.groupId, draft, { roundBudget: event.target.value }),
                              }),
                              h('span', null, '个会话 · 每成员每分钟最多'),
                              h('input', {
                                style: styles.ruleNum,
                                type: 'number',
                                min: 0,
                                max: 99,
                                value: draft.ratePerMinute,
                                disabled: !canEditRules || saving,
                                onChange: (event) =>
                                  patchRuleDraft(row.groupId, draft, { ratePerMinute: event.target.value }),
                              }),
                              h('span', null, '次 · 每次最多带'),
                              h('input', {
                                style: styles.ruleNum,
                                type: 'number',
                                min: 1,
                                max: 20,
                                value: draft.packLimit,
                                disabled: !canEditRules || saving,
                                onChange: (event) =>
                                  patchRuleDraft(row.groupId, draft, { packLimit: event.target.value }),
                              }),
                              h('span', null, '条历史'),
                            ),
                            h('div', { style: styles.rulesLine },
                              h('span', { style: styles.ruleLabel }, '免打扰'),
                              // 开关：关闭 = 提交 null；开启 = 提交 {start, end, tz}
                              h('select', {
                                style: styles.ruleQuiet,
                                value: draft.quietEnabled ? 'on' : 'off',
                                disabled: !canEditRules || saving,
                                onChange: (event) =>
                                  patchRuleDraft(row.groupId, draft, {
                                    quietEnabled: event.target.value === 'on',
                                  }),
                              },
                                h('option', { value: 'off' }, '关闭'),
                                h('option', { value: 'on' }, '开启'),
                              ),
                              draft.quietEnabled
                                ? h('span', { style: styles.chipList },
                                    h('span', null, '开始'),
                                    h('input', {
                                      style: styles.ruleClock,
                                      type: 'time',
                                      value: draft.quietStart,
                                      disabled: !canEditRules || saving,
                                      onChange: (event) =>
                                        patchRuleDraft(row.groupId, draft, { quietStart: event.target.value }),
                                    }),
                                    h('span', null, '结束'),
                                    h('input', {
                                      style: styles.ruleClock,
                                      type: 'time',
                                      value: draft.quietEnd,
                                      disabled: !canEditRules || saving,
                                      onChange: (event) =>
                                        patchRuleDraft(row.groupId, draft, { quietEnd: event.target.value }),
                                    }),
                                    h('span', null, '时区'),
                                    h('select', {
                                      style: styles.ruleTz,
                                      value: draft.quietTz,
                                      disabled: !canEditRules || saving,
                                      onChange: (event) =>
                                        patchRuleDraft(row.groupId, draft, { quietTz: event.target.value }),
                                    },
                                      ...quietTzChoices(draft.quietTz).map((option) =>
                                        h('option', { key: option.value, value: option.value }, option.label)),
                                    ),
                                  )
                                : h('span', { style: styles.hint }, '不启用：时段内只入缓冲，不唤醒'),
                            ),
                            h('div', { style: styles.rulesLine },
                              h('span', { style: styles.ruleLabel }, '字数'),
                              h('span', null, '单条最多'),
                              h('input', {
                                style: styles.ruleNum,
                                type: 'number',
                                min: 1,
                                max: 2000,
                                value: draft.messageMaxChars,
                                disabled: !canEditRules || saving,
                                onChange: (event) =>
                                  patchRuleDraft(row.groupId, draft, { messageMaxChars: event.target.value }),
                              }),
                              h('span', null, '字（超出截断） · 整包最多'),
                              h('input', {
                                style: styles.ruleNum,
                                type: 'number',
                                min: 1,
                                max: 10000,
                                value: draft.packMaxChars,
                                disabled: !canEditRules || saving,
                                onChange: (event) =>
                                  patchRuleDraft(row.groupId, draft, { packMaxChars: event.target.value }),
                              }),
                              h('span', null, '字（超出丢更老的消息）'),
                            ),
                            h('div', { style: styles.hint },
                              '超出预算或频率时，这个 agent 只旁观不回复；免打扰时段整群不唤醒。'),
                            ruleErrors[row.groupId]
                              ? h('div', { style: styles.error }, String(ruleErrors[row.groupId]))
                              : null,
                            h('div', { style: styles.actions },
                              h('button', {
                                type: 'button',
                                style: styles.button,
                                disabled: !canEditRules || saving,
                                onClick: () => void saveGroupRules(row.groupId, draft),
                              }, saving ? '保存中…' : '保存'),
                              h('button', {
                                type: 'button',
                                style: styles.button,
                                disabled: saving,
                                // 改过就丢弃草稿；没改过就收起详情（两种都算"取消"）
                                onClick: () =>
                                  ruleDrafts[row.groupId]
                                    ? resetRuleDraft(row.groupId)
                                    : toggleGroupDetail(row.groupId),
                              }, '取消'),
                              h('button', {
                                type: 'button',
                                style: styles.button,
                                disabled: !canEditRules || saving,
                                // 只把草稿填成默认值，不直接保存——用户还要看一眼再点保存
                                onClick: () => patchRuleDraft(row.groupId, draft, {
                                  trigger: 'mention-only',
                                  mode: 'all',
                                  members: [],
                                  roundBudget: 3,
                                  ratePerMinute: 6,
                                  packLimit: 10,
                                  messageMaxChars: 100,
                                  packMaxChars: 500,
                                  quietEnabled: false,
                                  quietStart: '23:00',
                                  quietEnd: '08:00',
                                  quietTz: 'Asia/Shanghai',
                                }),
                              }, '恢复默认'),
                              // 保存反馈就放在按钮旁边：顶部状态条在面板上方，滚下来根本看不到
                              ruleSaved[row.groupId]
                                ? h('span', { style: styles.ok }, ruleSaved[row.groupId])
                                : null,
                            ),
                            // 危险开关放规则栏最下面：标题和说明都用红色
                            h('div', { style: styles.dangerRule },
                              h('div', { style: styles.dangerTitle }, '允许 agent 发言唤醒其他 agent（危险）'),
                              h('div', { style: styles.dangerHint },
                                '默认关闭：agent 的话只进缓冲、不唤醒其他 agent，防止多个 agent 无限互相回复烧模型额度。'
                                + '打开后仍受上面的限额约束。'),
                              h('label', { class: 'check-row' },
                                h('input', {
                                  type: 'checkbox',
                                  ...(draft.agentWakeEnabled ? { checked: 'checked' } : {}),
                                  disabled: !canEditRules || saving,
                                  onChange: (event) =>
                                    patchRuleDraft(row.groupId, draft, {
                                      agentWakeEnabled: Boolean(event.target.checked),
                                    }),
                                }),
                                h('span', null, '我明白风险，允许 agent 互相唤醒')),
                              draft.agentWakeEnabled
                                ? h('div', { style: styles.rulesLine },
                                    h('span', { style: styles.dangerHint }, '唤醒方式'),
                                    h('select', {
                                      style: styles.bindInput,
                                      value: draft.agentWakeMode,
                                      disabled: !canEditRules || saving,
                                      onChange: (event) =>
                                        patchRuleDraft(row.groupId, draft, { agentWakeMode: event.target.value }),
                                    },
                                      h('option', { value: 'mention' }, '仅被 @ 时唤醒'),
                                      h('option', { value: 'any' }, '任意消息都唤醒'),
                                    ),
                                  )
                                : null,
                            ),
                          ),
                        )
                      : null,
                  )
                }),
              )
            : null,
        ),

        h('div', { style: styles.row },
          h('label', { style: styles.label }, '调试端口'),
          h('input', {
            style: styles.shortInput,
            type: 'number',
            min: 1,
            max: 65535,
            value: config.listenPort ?? 8787,
            disabled: busy,
            onChange: (event) => setField('listenPort', event.target.value),
          }),
          h('div', { style: styles.hint },
            '只绑 127.0.0.1，给本机调试用：http://127.0.0.1:<端口>/health 能看绑定数、在线客户端和最新 seq。',
            ' Pod App 不再连这里（它走中继）。改端口会重启服务。'),
        ),

        h('div', { style: styles.row },
          h('label', { style: styles.label }, '单条消息字数上限'),
          h('input', {
            style: styles.shortInput,
            type: 'number',
            min: 50,
            max: 100000,
            value: config.messageMaxChars ?? 4000,
            disabled: busy,
            onChange: (event) => setField('messageMaxChars', event.target.value),
          }),
        ),
        h('div', { style: styles.hint },
          '超过这个长度的消息不投递：私聊会给客户端回一条系统提示。',
          '群聊不看这个值——群消息按各群规则里的「单条最多 N 字」截断（不丢整条），整包还有字数预算。',
          ' 分段请让 agent 用 [[split]] 拆条，不要靠调大这个值。'),

        h('div', { style: { display: 'flex', alignItems: 'center', gap: '8px', marginTop: '4px' } },
          h('input', {
            id: 'pod-debounce',
            type: 'checkbox',
            checked: config.debounceEnabled !== false,
            disabled: busy,
            onChange: (event) => setField('debounceEnabled', event.target.checked),
          }),
          h('label', { htmlFor: 'pod-debounce', style: styles.label }, '消息聚合'),
        ),
        h('div', { style: styles.hint },
          '把连续发送的多条消息合成一次投递。典型场景：先发表情、再打字——',
          '不聚合就会「表情回一句、后面的话又回一句」。关闭后每条消息立即投递。'),
        config.debounceEnabled !== false
          ? h('div', { style: { display: 'flex', gap: '12px', flexWrap: 'wrap' } },
              h('div', { style: styles.row },
                h('label', { style: styles.label }, '静默（秒）'),
                h('input', {
                  style: styles.shortInput,
                  type: 'number',
                  min: 0,
                  max: 60,
                  value: config.silenceSec ?? 6,
                  disabled: busy,
                  onChange: (event) => setField('silenceSec', event.target.value),
                }),
                h('div', { style: styles.hint }, '最后一条消息之后等这么久再投递。0 = 立即投递。'),
              ),
              h('div', { style: styles.row },
                h('label', { style: styles.label }, '窗口上限（秒）'),
                h('input', {
                  style: styles.shortInput,
                  type: 'number',
                  min: 0,
                  max: 300,
                  value: config.maxWindowSec ?? 15,
                  disabled: busy,
                  onChange: (event) => setField('maxWindowSec', event.target.value),
                }),
                h('div', { style: styles.hint }, '一直不停口也最多等这么久。0 = 不设上限（不建议）。'),
              ),
              h('div', { style: styles.row },
                h('label', { style: styles.label }, '攒满条数'),
                h('input', {
                  style: styles.shortInput,
                  type: 'number',
                  min: 1,
                  max: 100,
                  value: config.maxMsgs ?? 10,
                  disabled: busy,
                  onChange: (event) => setField('maxMsgs', event.target.value),
                }),
                h('div', { style: styles.hint }, '攒够这么多条立即投递。'),
              ),
            )
          : null,

        h('div', { style: styles.row },
          h('label', { style: styles.label }, '群消息安静窗口（毫秒）'),
          h('input', {
            style: styles.shortInput,
            type: 'number',
            min: 0,
            max: 60000,
            step: 500,
            value: config.groupBatchQuietMs ?? 4000,
            disabled: busy,
            onChange: (event) => setField('groupBatchQuietMs', event.target.value),
          }),
          h('div', { style: styles.hint },
            '群消息不逐条塞进上下文：能唤醒会话的那条到达后，等这么久没有新的可唤醒消息，',
            '就把这段时间的群消息**组一个包**一次投递；期间有人继续说就顺延。0 = 立即组包。'),
          h('div', { style: styles.hint },
            '群里没点名、也没命中的消息只进缓冲（每群最多 50 条），既不唤醒也不占上下文；',
            '下次唤醒只会带上最新的一批，更老的直接略过（包尾会写一句“更早的 N 条已略过”）。'),
        ),

        h('hr', { style: { border: 'none', borderTop: '1px solid var(--dsw-alias-border, #e5e7eb)', margin: '6px 0' } }),

        h('div', { style: styles.row },
          h('label', { style: styles.label }, '注入的提示词'),
          h('div', { style: styles.hint },
            `这段文字注入到**绑定会话的系统提示**，每轮请求都会重新装配（上下文压缩后也不会丢）。当前 ${(config.splitPrompt ?? '').length} 字，约 ${roughTokens(config.splitPrompt)} tokens/请求。`,
          ),
          h('textarea', {
            style: { ...styles.shortInput, width: '100%', minHeight: '70px', fontFamily: 'inherit', lineHeight: 1.6 },
            value: config.splitPrompt ?? '',
            disabled: busy,
            onChange: (event) => setField('splitPrompt', event.target.value),
          }),
          h('div', { style: styles.actions },
            h('button', {
              type: 'button',
              style: styles.button,
              disabled: busy || !defaults,
              onClick: () => {
                if (!defaults) return
                setField('splitPrompt', defaults.splitPrompt ?? '')
                flashStatus('已填入默认提示词，点「保存全部配置」生效。')
              },
            }, '恢复默认提示词'),
            h('span', { style: styles.hint }, `默认 ${roughTokens(defaults?.splitPrompt)} tokens/请求`),
          ),
          h('div', { style: styles.hint },
            '**占用上下文**：系统提示会随每个请求发送，所以这段文字是**按请求计费**的（不是一次性的）。',
            '内容稳定时通常命中提示词缓存，实际开销明显低于账面；但上下文窗口里确实占着这些位置。',
            '所以：**能压就压**，不要写成一大段说明书。',
          ),
          h('div', { style: styles.hint },
            '可以随意改写——语气、额外约定都可以加；改成空字符串 = 不注入。',
          ),
          h('div', { style: styles.hint },
            '**请保留「消息以 [chat] 开头时」这个条件**：绑定会话同时也是你在 DSH 界面里聊天的那个会话，',
            '去掉条件后模型在 DSH 里也会输出 `[[split]]`，而那里没人解析它。',
          ),
          h('div', { style: styles.hint },
            '默认内容的作用：告诉模型可以按聊天节奏把一条回复拆成多个气泡。',
            '清空后回复会变成一整条长消息；模型不知道 `[[split]]` 约定时，可能把它当普通文字打出来。',
          ),
        ),

        h('hr', { style: { border: 'none', borderTop: '1px solid var(--dsw-alias-border, #e5e7eb)', margin: '6px 0' } }),

        h('div', { style: { display: 'flex', alignItems: 'center', gap: '8px', marginTop: '4px' } },
          h('input', {
            id: 'pod-send-endpoint',
            type: 'checkbox',
            checked: config.sendFileEndpoint === true,
            disabled: busy,
            onChange: (event) => setField('sendFileEndpoint', event.target.checked),
          }),
          h('label', { htmlFor: 'pod-send-endpoint', style: styles.label }, '开放发文件端点（HTTP）'),
        ),
        h('div', { style: styles.hint },
          '正常情况下 agent 用工具 `pod_send_file` 发文件，不需要这个开关。',
          '工具的权限由代码校验：只有桥接绑定的那个会话能调，其它会话调用会明确报错。'),
        h('div', { style: styles.hint },
          '勾上后可以用 HTTP 发文件：`POST /api/dsh-podbridge/send-file`，',
          'body 是 `{"path":"绝对路径","caption":"可选"}`。它和工具共用同一份白名单与大小上限。'),
        h('div', { style: styles.error },
          '注意：这个端点**没有鉴权**（和其它管理端点一样，靠「只监听 127.0.0.1」），',
          '而且挂在 DSH 的 web 端口上、不是桥接的 8787。**不要把 web 端口暴露到公网**——',
          '开着它等于允许任何能访问该端口的人把白名单内的文件推到你手机上。用完建议关掉。'),

        h('div', { style: styles.actions },
          h('button', { type: 'submit', style: styles.button, disabled: busy }, busy ? '保存中…' : '保存全部配置'),
          h('button', {
            type: 'button',
            style: styles.button,
            disabled: busy || !defaults,
            onClick: () => {
              if (!defaults) return
              const canConfirm = typeof window !== 'undefined' && typeof window.confirm === 'function'
              if (
                canConfirm &&
                !window.confirm(
                  '把所有参数恢复为出厂默认吗？\n\n' +
                    '这会同时重置：\n' +
                    '· 总开关（恢复为关闭）\n' +
                    '· 绑定会话（清空）\n' +
                    '· 聚合参数（静默 6 秒 / 窗口 15 秒 / 攒满 10 条）\n' +
                    '· **注入的提示词**（恢复为默认分段约定）\n\n' +
                    '点「保存全部配置」后才会真正生效。',
                )
              ) {
                return
              }
              // 中继那几项是只读镜像（不归这份表单管）：出厂默认里没有它们，
              // 原样套上去面板会显示「中继未配置」，而服务端其实还连着——所以留一份。
              setConfig({
                ...defaults,
                relayUrl: config.relayUrl,
                relayAccountId: config.relayAccountId,
                relayTokenSet: config.relayTokenSet,
                // 群列表同样不归这份表单管（成员接入是 bindings 的事），原样留住，否则面板会把群区清空
                groups: config.groups,
              })
              flashStatus('已填入出厂默认值（含注入的提示词），点「保存全部配置」生效。')
            },
          }, '填入默认值'),
          status ? h('span', { style: styles.status }, status) : null,
        ),
        h('div', { style: styles.hint },
          '「填入默认值」会**同时把注入的提示词恢复为默认**；只想重置提示词的话，用上面那个「恢复默认提示词」。'),
        errors.bindings ? h('div', { style: styles.error }, String(errors.bindings)) : null,
        errors._ ? h('div', { style: styles.error }, String(errors._)) : null,

        // 配对码 / 设备列表 / 吊销 已删除：设备管理现在由中继负责，
        // 桥接这边只保留「连着没有」的状态。
        h('div', { style: styles.row },
          h('label', { style: styles.label }, '状态'),
          h('div', { style: styles.info },
            `服务：${runtime?.listening ? `运行中（端口 ${runtime.port}）` : '未运行'}`,
            h('br'),
            `在线客户端：${runtime?.clients ?? 0}`,
            h('br'),
            `归档会话（已从选择器排除）：${runtime?.anyArchived ?? 0} 个`,
            h('br'),
            h('span', { style: relayToneStyle }, `中继：${relaySummary.text}`)),
          h('div', { style: styles.actions },
            h('button', { type: 'button', style: styles.button, disabled: busy, onClick: () => void loadAll() }, '刷新状态'),
          ),
        ),
      )
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        try {
          if (!ctx.slots || typeof ctx.slots.inject !== 'function') return
          ctx.slots.inject('settings.section', () =>
            ctx.slots.register(
              { name: 'settings.section', id: 'podbridge', order: 8, label: 'Pod 桥接' },
              BridgeSettingsSafe,
            ),
          )
        } catch (err) {
          // fail-soft：单个分组的异常不能影响整个设置页
          console.error('[dsh-podbridge] settings section registration failed', err)
        }
      },
    }
  },
})
