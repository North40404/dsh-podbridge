// 设置页（client 半）的结构与交互冒烟：不在真浏览器里跑，也能挡住"渲染就崩 / 按钮没接上"。
//
// client.js 是浏览器 bundle（window.__ModuleLoader__ + React），这里用最小 React 桩把它
// 装起来渲染一次，验证：
//   · 群行折叠态只有摘要 + 一个「查看详情」；
//   · 展开后同时有成员明细、投递会话、规则编辑（触发器/例外/限额）；
//   · 非群主时规则区只读并提示；
//   · 保存时调到 /api/dsh-podbridge/group-rules，body 是归一化后的完整规则。
//
// 只是冒烟：不测样式、不测中继真实行为（那是 group-rules.test.js）。
import assert from 'node:assert/strict'
import fs from 'node:fs'
import test from 'node:test'

const SOURCE = fs.readFileSync(new URL('../client.js', import.meta.url), 'utf8')

/**
 * 最小 React 桩：createElement + useState/useRef/useCallback/useEffect + Component。
 *
 * 够渲染这个页面（没有 useMemo / context / 事件系统）。hooks 按调用顺序存，
 * 每次 render 前把 cursor 归零——和 React 的规则一致，顺序错了这里也会炸。
 */
function createReactStub() {
  const hook = { states: [], refs: [], cursor: 0, effects: [], collecting: true }
  class Component {
    constructor(props) {
      this.props = props ?? {}
      this.state = {}
    }
  }
  const React = {
    Component,
    createElement(type, props, ...children) {
      const flat = children.flat(Infinity).filter((child) => child !== null && child !== undefined && child !== false)
      return { type, props: props ?? {}, children: flat }
    },
    useState(initial) {
      const index = hook.cursor++
      if (!(index in hook.states)) hook.states[index] = typeof initial === 'function' ? initial() : initial
      const set = (value) => {
        hook.states[index] = typeof value === 'function' ? value(hook.states[index]) : value
      }
      return [hook.states[index], set]
    },
    useRef(value) {
      const index = hook.cursor++
      if (!hook.refs[index]) hook.refs[index] = { current: value }
      return hook.refs[index]
    },
    useCallback(fn) {
      hook.cursor += 1
      return fn
    },
    useEffect(fn) {
      hook.cursor += 1
      if (hook.collecting) hook.effects.push(fn)
    },
  }
  return { React, hook }
}

function renderTree(node) {
  // 文本节点原样返回；null/undefined 才是空
  if (node === null || node === undefined) return null
  if (typeof node !== 'object') return node
  if (typeof node.type === 'function') {
    const props = { ...node.props, children: node.children.length === 1 ? node.children[0] : node.children }
    if (typeof node.type.prototype?.render === 'function') {
      const instance = new node.type(props)
      return renderTree(instance.render())
    }
    return renderTree(node.type(props))
  }
  return {
    type: node.type,
    props: node.props,
    children: node.children.map(renderTree).filter((child) => child !== null),
  }
}

function flattenText(node) {
  if (node === null || node === undefined) return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  return (node.children ?? []).map(flattenText).join('')
}

function walk(node, out = []) {
  if (!node || typeof node !== 'object') return out
  out.push(node)
  for (const child of node.children ?? []) walk(child, out)
  return out
}

const buttonsWith = (root, text) =>
  walk(root).filter((node) => node.type === 'button' && flattenText(node).includes(text))

/** 文案完全相等（「保存」不能连「保存全部配置」一起抓进来）。 */
const buttonsExact = (root, text) =>
  walk(root).filter((node) => node.type === 'button' && flattenText(node) === text)

const textOf = (node) => flattenText(node)

/** 群行的后端形状（项目里 mergeGroupRows 的输出）。 */
function groupRow({ groupId, name, ownerAccountId, trigger, summary, members }) {
  return {
    groupId,
    name,
    members,
    rules: {
      trigger,
      triggerLabel: trigger === 'all' ? '全员响应' : '仅被点名',
      exceptions: { mode: 'all', members: [] },
      limits: { roundBudget: 3, ratePerMinute: 6, packLimit: 10, messageMaxChars: 100, packMaxChars: 500, quietHours: null },
    },
    trigger,
    triggerLabel: trigger === 'all' ? '全员响应' : '仅被点名',
    ownerAccountId,
    summary,
    attached: members.some((member) => member.attached),
    attachedCount: members.filter((member) => member.attached).length,
    chatMemberCount: members.filter((member) => member.type === 'chat').length,
    sessionIds: members.filter((member) => member.attached).map((member) => member.sessionId),
    unread: 0,
    lastSeq: 0,
  }
}

const BASE_CONFIG = {
  enabled: true,
  bindings: [],
  groups: [
    groupRow({
      groupId: 'g20000001',
      name: '三个臭皮匠',
      ownerAccountId: 'u1',
      trigger: 'mention-only',
      summary: '1/2 成员已接入 · 仅被点名',
      members: [
        { id: 'u1', type: 'account', name: '北方', attached: false, sessionId: '' },
        { id: '10000002', type: 'chat', name: '写作鲸', attached: true, sessionId: 'sess-a' },
        { id: '10000003', type: 'chat', name: '代码鲸', attached: false, sessionId: '' },
      ],
    }),
    groupRow({
      groupId: 'g20000002',
      name: '夜班',
      ownerAccountId: 'u2',
      trigger: 'all',
      summary: '0/1 成员已接入 · 全员响应',
      members: [{ id: '10000004', type: 'chat', name: '夜猫鲸', attached: false, sessionId: '' }],
    }),
  ],
  listenPort: 8787,
  messageMaxChars: 4000,
  debounceEnabled: true,
  silenceSec: 6,
  maxWindowSec: 15,
  relayUrl: 'http://relay.test',
  relayAccountId: 'u1',
  relayTokenSet: true,
}

function jsonResponse(payload, status = 200) {
  return { ok: status >= 200 && status < 300, status, json: async () => payload }
}

/**
 * 把 client.js 装起来并渲染设置页。
 * @returns {Promise<{root: object, render: Function, settle: Function, calls: object[], hook: object}>}
 */
async function mountSettings(config = BASE_CONFIG) {
  let definition = null
  const windowStub = {
    __ModuleLoader__: { load: (value) => { definition = value } },
  }
  // client.js 只依赖 window 与工厂参数 require；用 Function 求值可以绕开 ESM 的导入限制
  new Function('window', 'console', SOURCE)(windowStub, console)
  assert.ok(definition, 'client.js 没有注册模块')

  const { React, hook } = createReactStub()
  const module = definition.factory((name) => {
    assert.equal(name, 'react')
    return React
  })

  let Section = null
  module.apply({
    slots: {
      inject: (_name, run) => run(),
      register: (_meta, component) => {
        Section = component
      },
    },
  })
  assert.ok(Section, 'settings.section 没有注册')

  const calls = []
  const previousFetch = globalThis.fetch
  const fetchMock = async (url, options = {}) => {
    calls.push({ url: String(url), options })
    if (url === '/api/dsh-podbridge/config') {
      return jsonResponse({ ok: true, config, defaults: {}, runtime: { relay: { state: 'connected' } } })
    }
    if (url === '/api/dsh-podbridge/sessions') {
      return jsonResponse({
        ok: true,
        items: [{ sessionId: 'sess-a', title: '写作', cwd: '', updatedAt: 1, running: false }],
      })
    }
    if (url === '/api/dsh-podbridge/clients') return jsonResponse({ ok: true, items: [] })
    if (url === '/api/dsh-podbridge/group-rules') {
      return jsonResponse({ ok: true, config, runtime: { relay: { state: 'connected' } } })
    }
    return jsonResponse({ ok: false, error: `unexpected ${url}` }, 404)
  }
  globalThis.fetch = fetchMock

  const render = () => {
    hook.cursor = 0
    return renderTree(React.createElement(Section))
  }
  const settle = async (rounds = 8) => {
    for (let i = 0; i < rounds; i += 1) await new Promise((resolve) => setTimeout(resolve, 0))
    return render()
  }
  /** 跑挂载 effect（loadAll）——只跑一次，模拟真实挂载。 */
  const flushEffects = () => {
    const list = hook.effects.splice(0)
    hook.collecting = false
    for (const effect of list) effect()
  }

  let root = render()
  flushEffects()
  root = await settle()
  const restore = () => {
    globalThis.fetch = previousFetch
  }
  return { root, render, settle, calls, hook, restore }
}

test('设置页：群行折叠只剩摘要 + 一个「查看详情」，展开含成员/投递会话/规则编辑', async () => {
  const harness = await mountSettings()
  try {
    const collapsed = textOf(harness.root)
    assert.match(collapsed, /三个臭皮匠/)
    assert.match(collapsed, /g20000001/)
    assert.match(collapsed, /1\/2 成员已接入 · 仅被点名/)
    // 折叠态不铺成员明细，也不铺规则
    assert.equal(collapsed.includes('代码鲸'), false)
    assert.equal(collapsed.includes('每条消息最多唤醒'), false)
    // 每个群只有一个按钮：查看详情（没有单独的「规则」按钮）
    assert.deepEqual(buttonsWith(harness.root, '查看详情').length, 2)

    buttonsWith(harness.root, '查看详情')[0].props.onClick()
    harness.root = harness.render()
    const opened = textOf(harness.root)
    assert.match(opened, /写作鲸/)
    assert.match(opened, /10000002/)
    assert.match(opened, /已接入/)
    assert.match(opened, /未接入/)
    assert.match(opened, /投递到：/)
    assert.match(opened, /触发器/)
    assert.match(opened, /例外/)
    assert.match(opened, /限额/)
    assert.match(opened, /每条消息最多唤醒/)
    // 收起
    buttonsWith(harness.root, '收起')[0].props.onClick()
    harness.root = harness.render()
    assert.equal(textOf(harness.root).includes('每条消息最多唤醒'), false)
  } finally {
    // flashStatus 会留一个 6 秒的计时器（真实页面靠它自动消失），测试里清掉，别拖着进程
    for (const ref of harness.hook.refs) clearTimeout(ref?.current)
    harness.restore()
  }
})

test('设置页：规则保存 → 例外成员/限额随请求发出；非群主只读', async () => {
  const harness = await mountSettings()
  try {
    // 两个群都展开：g1 是自己的，g2 的群主是 u2
    buttonsWith(harness.root, '查看详情')[0].props.onClick()
    harness.root = harness.render()
    buttonsWith(harness.root, '查看详情')[0].props.onClick()
    harness.root = harness.render()

    assert.match(textOf(harness.root), /只有群主能改规则。/)
    const saveButtons = buttonsExact(harness.root, '保存')
    assert.equal(saveButtons.length, 2)
    assert.equal(saveButtons[0].props.disabled, false)
    assert.equal(saveButtons[1].props.disabled, true)

    // 触发器 → 全员响应（第一个含「仅被点名」选项的 select 就是 g1 的触发器）
    const triggerSelect = walk(harness.root).find(
      (node) => node.type === 'select' && flattenText(node).includes('仅被点名'),
    )
    triggerSelect.props.onChange({ target: { value: 'all' } })
    harness.root = harness.render()

    // 例外 → 排除名单内，然后点「代码鲸」芯片
    const modeSelect = walk(harness.root).find(
      (node) => node.type === 'select' && flattenText(node).includes('排除名单内'),
    )
    modeSelect.props.onChange({ target: { value: 'deny' } })
    harness.root = harness.render()
    const chip = buttonsWith(harness.root, '代码鲸').find((node) => node.props.title === '10000003')
    assert.ok(chip, '例外名单里应有成员芯片')
    chip.props.onClick()
    harness.root = harness.render()

    // 限额：roundBudget 3 → 1；免打扰 → 开启（默认 23:00-08:00 / Asia/Shanghai）
    const roundInput = walk(harness.root).find(
      (node) => node.type === 'input' && node.props.type === 'number' && node.props.value === 3,
    )
    roundInput.props.onChange({ target: { value: '1' } })
    harness.root = harness.render()

    // 免打扰开关：含「关闭 / 开启」两项的那个 select
    const quietSwitch = walk(harness.root).find(
      (node) => node.type === 'select' && flattenText(node).includes('开启'),
    )
    assert.ok(quietSwitch, '找不到免打扰开关')
    quietSwitch.props.onChange({ target: { value: 'on' } })
    harness.root = harness.render()
    // 开启后才出现时间 / 时区控件（时间用原生 time 选择器）
    const clocks = walk(harness.root).filter((node) => node.props?.type === 'time')
    assert.equal(clocks.length, 2)
    assert.deepEqual(clocks.map((node) => node.props.value), ['23:00', '08:00'])

    buttonsExact(harness.root, '保存')[0].props.onClick()
    harness.root = await harness.settle()

    const post = harness.calls.find((call) => call.url === '/api/dsh-podbridge/group-rules')
    assert.ok(post, '没有调 /group-rules')
    assert.equal(post.options.method, 'POST')
    assert.deepEqual(JSON.parse(post.options.body), {
      groupId: 'g20000001',
      rules: {
        trigger: 'all',
        allowAgentTrigger: false,
        agentWakeMode: 'off',
        exceptions: { mode: 'deny', members: ['10000003'] },
        limits: {
          roundBudget: 1,
          ratePerMinute: 6,
          packLimit: 10,
          messageMaxChars: 100,
          packMaxChars: 500,
          quietHours: { start: '23:00', end: '08:00', tz: 'Asia/Shanghai' },
        },
      },
    })
    assert.match(textOf(harness.root), /已保存/)
  } finally {
    for (const ref of harness.hook.refs) clearTimeout(ref?.current)
    harness.restore()
  }
})

// ── 免打扰：时间 + 时区选择器 ───────────────────────────────────────────

/** 深拷贝配置，只改 g1 的免打扰字段（g1 是"我"当群主的群，规则可编辑）。 */
function configWithQuiet(quietHours) {
  const config = JSON.parse(JSON.stringify(BASE_CONFIG))
  config.groups[0].rules.limits.quietHours = quietHours
  return config
}

/** 展开第一个群（规则编辑区）。 */
function openFirstGroup(harness) {
  buttonsWith(harness.root, '查看详情')[0].props.onClick()
  harness.root = harness.render()
}

/** 免打扰开关（含「关闭 / 开启」两项的 select）。 */
const quietSwitchOf = (harness) =>
  walk(harness.root).find((node) => node.type === 'select' && flattenText(node).includes('开启'))

/** 免打扰的时间控件（原生 time 选择器，开启时两个）。 */
const timeInputsOf = (harness) => walk(harness.root).filter((node) => node.props?.type === 'time')

/** 最近一次提交的 limits。 */
function savedLimits(harness) {
  const post = harness.calls.find((call) => call.url === '/api/dsh-podbridge/group-rules')
  assert.ok(post, '没有调 /group-rules')
  return JSON.parse(post.options.body).rules.limits
}

test('设置页：免打扰默认关闭 → 不显示时间控件，保存提交 null', async () => {
  const harness = await mountSettings()
  try {
    openFirstGroup(harness)
    assert.equal(quietSwitchOf(harness).props.value, 'off')
    assert.equal(timeInputsOf(harness).length, 0)
    assert.match(textOf(harness.root), /不启用：时段内只入缓冲，不唤醒/)

    buttonsExact(harness.root, '保存')[0].props.onClick()
    harness.root = await harness.settle()
    assert.equal(savedLimits(harness).quietHours, null)
  } finally {
    for (const ref of harness.hook.refs) clearTimeout(ref?.current)
    harness.restore()
  }
})

test('设置页：旧字符串免打扰回显成「开启」，保存升级成 {start,end,tz}', async () => {
  const harness = await mountSettings(configWithQuiet('23:00-08:00'))
  try {
    openFirstGroup(harness)
    assert.equal(quietSwitchOf(harness).props.value, 'on')
    assert.deepEqual(
      timeInputsOf(harness).map((node) => node.props.value),
      ['23:00', '08:00'],
    )
    const tzSelect = walk(harness.root).find(
      (node) => node.type === 'select' && flattenText(node).includes('（上海）'),
    )
    assert.equal(tzSelect.props.value, 'Asia/Shanghai')

    // 结构与文案：免打扰 [关闭/开启] 开始 … 结束 … 时区 …，不出现「每天」
    const shown = textOf(harness.root)
    assert.match(shown, /免打扰关闭开启开始结束时区UTC\+8（上海）/)
    assert.equal(shown.includes('每天'), false)

    buttonsExact(harness.root, '保存')[0].props.onClick()
    harness.root = await harness.settle()
    assert.deepEqual(savedLimits(harness).quietHours, {
      start: '23:00',
      end: '08:00',
      tz: 'Asia/Shanghai',
    })
  } finally {
    for (const ref of harness.hook.refs) clearTimeout(ref?.current)
    harness.restore()
  }
})

test('设置页：配置里的其它时区不被清掉，改时区/时间后一起提交', async () => {
  const harness = await mountSettings(
    configWithQuiet({ start: '22:30', end: '06:15', tz: 'Pacific/Auckland' }),
  )
  try {
    openFirstGroup(harness)
    const tzSelect = walk(harness.root).find(
      (node) => node.type === 'select' && flattenText(node).includes('Pacific/Auckland（当前）'),
    )
    assert.ok(tzSelect, '自定义时区应作为「当前」选项回显，不能静默清空')
    assert.equal(tzSelect.props.value, 'Pacific/Auckland')
    assert.deepEqual(
      timeInputsOf(harness).map((node) => node.props.value),
      ['22:30', '06:15'],
    )

    tzSelect.props.onChange({ target: { value: 'Asia/Tokyo' } })
    harness.root = harness.render()
    timeInputsOf(harness)[0].props.onChange({ target: { value: '23:00' } })
    harness.root = harness.render()

    buttonsExact(harness.root, '保存')[0].props.onClick()
    harness.root = await harness.settle()
    assert.deepEqual(savedLimits(harness).quietHours, {
      start: '23:00',
      end: '06:15',
      tz: 'Asia/Tokyo',
    })
  } finally {
    for (const ref of harness.hook.refs) clearTimeout(ref?.current)
    harness.restore()
  }
})

test('设置页：免打扰起止相同 → 提交 null（空窗口 = 关闭）', async () => {
  const harness = await mountSettings()
  try {
    openFirstGroup(harness)
    quietSwitchOf(harness).props.onChange({ target: { value: 'on' } })
    harness.root = harness.render()
    // 结束时间改成和开始一样
    timeInputsOf(harness)[1].props.onChange({ target: { value: '23:00' } })
    harness.root = harness.render()

    buttonsExact(harness.root, '保存')[0].props.onClick()
    harness.root = await harness.settle()
    assert.equal(savedLimits(harness).quietHours, null)
  } finally {
    for (const ref of harness.hook.refs) clearTimeout(ref?.current)
    harness.restore()
  }
})
