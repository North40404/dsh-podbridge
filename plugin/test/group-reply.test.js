// 出站回复路由：**普通回复只发私聊**，群发言必须显式调 `group_say`。
//
// 为什么有这组测试：自动来源路由（pendingSource / activeSource + turn/start 快照）
// 实测两次把群回复写进私聊漫游，已删除。现在规则只有一条：
//   · 本回合调过 group_say → 这回合的普通回复整段跳过（否则会跑私聊）；
//   · 没调 → 普通回复只发私聊，群那边静默。
//
// 这里测的是 index.js 里的 createReplyRouter（apply 里那份注入真中继发送器；
// group_say 的 execute 成功后调 markGroupSaid，turn/end 事件调 endTurn）。
import assert from 'node:assert/strict'
import test from 'node:test'

import { createReplyRouter } from '../index.js'

/** publish 是 fire-and-forget（真发送串行异步），测试用几轮 setImmediate 等它跑完。 */
const tick = async (rounds = 3) => {
  for (let i = 0; i < rounds; i += 1) await new Promise((resolve) => setImmediate(resolve))
}

function harness() {
  const sent = []
  const logs = []
  const router = createReplyRouter({
    sendPrivate: async (chatId, bubble) => {
      sent.push({ chatId, bubble })
    },
    log: (level, message) => logs.push({ level, message }),
  })
  return { router, sent, logs }
}

test('出站：没调 group_say → 普通回复照常只发私聊', async () => {
  const h = harness()
  const published = h.router.publish({
    chatIds: ['10000001', '10000002'],
    text: '好的',
    sessionId: 'sess-a',
  })
  assert.equal(published, true)
  await tick()
  // 每个 chatId 一条；不会因为"刚才收到过群消息"就往群里发
  assert.deepEqual(h.sent, [
    { chatId: '10000001', bubble: '好的' },
    { chatId: '10000002', bubble: '好的' },
  ])
})

test('出站：group_say 成功后标记置位，这回合的普通回复整段跳过', async () => {
  const h = harness()
  assert.equal(h.router.groupSaidInTurn('sess-a'), false)

  // group_say execute 发送成功后调的就是这个
  h.router.markGroupSaid('sess-a')
  assert.equal(h.router.groupSaidInTurn('sess-a'), true)

  const published = h.router.publish({
    chatIds: ['10000001'],
    text: '群里已经回过了',
    sessionId: 'sess-a',
  })
  assert.equal(published, false) // 不发私聊
  await tick()
  assert.deepEqual(h.sent, [])
  assert.match(h.logs.at(-1).message, /跳过普通回复/)
})

test('出站：turn/end 清标记 → 下一回合的普通回复照常发私聊', async () => {
  const h = harness()
  h.router.markGroupSaid('sess-a')
  // turn/end 事件调的就是这个
  h.router.endTurn('sess-a')
  assert.equal(h.router.groupSaidInTurn('sess-a'), false)

  assert.equal(h.router.publish({ chatIds: ['10000001'], text: '下一回合', sessionId: 'sess-a' }), true)
  await tick()
  assert.deepEqual(h.sent, [{ chatId: '10000001', bubble: '下一回合' }])
})

test('出站：标记按会话隔离（A 用过 group_say 不影响 B 的普通回复）', async () => {
  const h = harness()
  h.router.markGroupSaid('sess-a')

  assert.equal(h.router.publish({ chatIds: ['10000001'], text: 'A 的回复', sessionId: 'sess-a' }), false)
  assert.equal(h.router.publish({ chatIds: ['10000002'], text: 'B 的回复', sessionId: 'sess-b' }), true)
  await tick()
  assert.deepEqual(h.sent, [{ chatId: '10000002', bubble: 'B 的回复' }])
})

test('出站：clearAll 清掉全部标记（桥接关闭 / 卸载）', async () => {
  const h = harness()
  h.router.markGroupSaid('sess-a')
  h.router.markGroupSaid('sess-b')
  h.router.clearAll()
  assert.equal(h.router.groupSaidInTurn('sess-a'), false)
  assert.equal(h.router.groupSaidInTurn('sess-b'), false)

  assert.equal(h.router.publish({ chatIds: ['10000001'], text: '关了又开', sessionId: 'sess-a' }), true)
  await tick()
  assert.equal(h.sent.length, 1)
})

test('出站：长回复按气泡切开；被跳过时一条都不发', async () => {
  const long = '字'.repeat(4500)
  const plain = harness()
  plain.router.publish({ chatIds: ['10000001'], text: long, sessionId: 'sess-a' })
  await tick()
  // 2000 + 2000 + 500：splitBubbles 的兜底切法
  assert.deepEqual(plain.sent.map((item) => item.bubble.length), [2000, 2000, 500])

  const skipped = harness()
  skipped.router.markGroupSaid('sess-a')
  skipped.router.publish({ chatIds: ['10000001'], text: long, sessionId: 'sess-a' })
  await tick()
  assert.deepEqual(skipped.sent, [])
})

test('出站：没有 sessionId 时不落标记（界面里主动发起的回复照常发私聊）', async () => {
  const h = harness()
  // 空 sessionId 不写进 Map（markGroupSaid 忽略）
  h.router.markGroupSaid('')
  assert.equal(h.router.groupSaidInTurn(''), false)
  assert.equal(h.router.publish({ chatIds: ['10000001'], text: '无会话', sessionId: '' }), true)
  await tick()
  assert.equal(h.sent.length, 1)
})
