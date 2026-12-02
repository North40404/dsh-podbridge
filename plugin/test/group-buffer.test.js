// 群消息缓冲 / 组包（src/group-buffer.js）：纯函数单测。
//
// 锁三件事：**不重投**（seenSeq）、**不丢当前**（最新 N 条 + 超窗触发消息钉入）、
// **老消息直接略过**（不补读）。这三条改坏了，在真群里表现为 agent 反复回同一句话，
// 或者对着一堆过期消息发呆。
import assert from 'node:assert/strict'
import test from 'node:test'

import {
  appendEntry,
  createBuffer,
  describePackAttachment,
  entriesAfter,
  markSeen,
  renderGroupPack,
  resetBuffer,
  selectPackAttachments,
  takePack,
} from '../src/group-buffer.js'

const HUMAN = { type: 'account', id: 'u1', name: '北方' }
const agent = (id, name) => ({ type: 'agent', id, name })

/** 一条中继形状的群消息。 */
const msg = (seq, patch = {}) => ({
  seq,
  at: 1_700_000_000_000 + seq,
  text: `消息${seq}`,
  sender: HUMAN,
  mentions: [],
  ...patch,
})

// ── ① 入库：去重 + ring ─────────────────────────────────────────────────

test('缓冲：同一 seq 只存一次；超过 maxEntries 丢最老的', () => {
  const buf = createBuffer()
  assert.ok(appendEntry(buf, msg(1)))
  // 中继重连补拉会把同一批再推一遍：不拦就会在包里重复
  assert.equal(appendEntry(buf, msg(1)), null)
  assert.equal(buf.entries.length, 1)

  const ring = createBuffer()
  for (let seq = 1; seq <= 55; seq += 1) appendEntry(ring, msg(seq), { maxEntries: 50 })
  assert.equal(ring.entries.length, 50)
  assert.equal(ring.entries[0].seq, 6) // 最早的 5 条被挤掉
  assert.equal(ring.entries.at(-1).seq, 55)
})

test('缓冲：seq 缺失/非法的消息不入库（没法排序，也没法判重）', () => {
  const buf = createBuffer()
  assert.equal(appendEntry(buf, { text: '没有 seq' }), null)
  assert.equal(appendEntry(buf, msg(0)), null)
  assert.equal(appendEntry(buf, msg(-3)), null)
  assert.equal(buf.entries.length, 0)
  assert.deepEqual(entriesAfter(buf, 0), [])
})

test('缓冲：乱序到达也按 seq 排好（补拉可能插进更老的）', () => {
  const buf = createBuffer()
  for (const seq of [3, 1, 4, 2]) appendEntry(buf, msg(seq))
  assert.deepEqual(entriesAfter(buf, 0).map((entry) => entry.seq), [1, 2, 3, 4])
  assert.deepEqual(entriesAfter(buf, 2).map((entry) => entry.seq), [3, 4])
})

// ── ② 组包：只取 > seen、最新 N 条 ──────────────────────────────────────

test('组包：只取 seq > seen，按 seq 升序，maxSeq 是包内最大', () => {
  const buf = createBuffer()
  for (const seq of [3, 1, 2, 4]) appendEntry(buf, msg(seq))
  markSeen(buf, 'sess-a', 2)
  const pack = takePack(buf, { sessionId: 'sess-a', packLimit: 10 })
  assert.deepEqual(pack.entries.map((entry) => entry.seq), [3, 4])
  assert.equal(pack.maxSeq, 4)
  assert.equal(pack.skipped, 0)
})

test('组包：超出 packLimit 时取**最新** N 条（不是最老的），更老的计入 skipped', () => {
  const buf = createBuffer()
  for (let seq = 1; seq <= 5; seq += 1) appendEntry(buf, msg(seq))
  const pack = takePack(buf, { sessionId: 'sess-a', packLimit: 2 })
  assert.deepEqual(pack.entries.map((entry) => entry.seq), [4, 5])
  assert.equal(pack.skipped, 3)
  assert.equal(pack.maxSeq, 5)
})

test('组包：触发消息落在最新 N 条之外 → 钉进包并标 pinned；它按原 seq 位置排序', () => {
  const buf = createBuffer()
  for (let seq = 1; seq <= 6; seq += 1) appendEntry(buf, msg(seq))
  const pack = takePack(buf, { sessionId: 'sess-a', packLimit: 2, triggerSeqs: [1] })
  assert.deepEqual(
    pack.entries.map((entry) => [entry.seq, entry.pinned]),
    [[1, true], [5, false], [6, false]],
  )
  assert.equal(pack.skipped, 3)
  // 触发消息本来就会被 ring 挤掉的话，钉不住也不能造假的
  const gone = takePack(buf, { sessionId: 'sess-a', packLimit: 2, triggerSeqs: [99] })
  assert.deepEqual(gone.entries.map((entry) => entry.seq), [5, 6])
})

test('组包：连发多条点名只钉**最近**那条触发（否则 packLimit 会被一屏点名撑爆）', () => {
  const buf = createBuffer()
  for (let seq = 1; seq <= 6; seq += 1) appendEntry(buf, msg(seq))
  const pack = takePack(buf, { sessionId: 'sess-a', packLimit: 2, triggerSeqs: [1, 2, 3, 4, 5, 6] })
  // 最新 2 条本来就是 5、6；最近触发是 6（已在包内），不再额外钉 1~4
  assert.deepEqual(pack.entries.map((entry) => entry.seq), [5, 6])
  assert.equal(pack.skipped, 4)
  // 最近触发被闲聊挤出最新 N 条时才钉它
  const late = takePack(buf, { sessionId: 'sess-b', packLimit: 2, triggerSeqs: [1, 2, 3] })
  assert.deepEqual(
    late.entries.map((entry) => [entry.seq, entry.pinned]),
    [[3, true], [5, false], [6, false]],
  )
})

test('组包：markSeen 只前进不回退；同一会话第二次组包为空（不重复投递）', () => {
  const buf = createBuffer()
  for (const seq of [1, 2]) appendEntry(buf, msg(seq))
  assert.equal(markSeen(buf, 'sess-a', 2), 2)
  assert.equal(markSeen(buf, 'sess-a', 1), 2) // 回退无效
  assert.deepEqual(takePack(buf, { sessionId: 'sess-a' }).entries, [])
  // 只有新消息才会再组出包
  appendEntry(buf, msg(3))
  assert.deepEqual(takePack(buf, { sessionId: 'sess-a' }).entries.map((entry) => entry.seq), [3])
})

test('组包：多会话共享 entries，seen 各自独立', () => {
  const buf = createBuffer()
  for (const seq of [1, 2, 3]) appendEntry(buf, msg(seq))
  markSeen(buf, 'sess-a', 3)
  const a = takePack(buf, { sessionId: 'sess-a', packLimit: 5 })
  const b = takePack(buf, { sessionId: 'sess-b', packLimit: 5 })
  assert.deepEqual(a.entries, [])
  assert.deepEqual(b.entries.map((entry) => entry.seq), [1, 2, 3])
  // 缓冲的 entries 只有一份，水位各写各的
  assert.equal(buf.entries.length, 3)
  assert.deepEqual(buf.seen, { 'sess-a': 3 })
})

test('缓冲：resetBuffer 清空 entries 但保留 seen（重启后不补投旧内容）', () => {
  const buf = createBuffer()
  appendEntry(buf, msg(1))
  markSeen(buf, 'sess-a', 1)
  resetBuffer(buf)
  assert.deepEqual(buf.entries, [])
  assert.deepEqual(buf.seen, { 'sess-a': 1 })
})

// ── ③ isSelf：进包但不算触发 ────────────────────────────────────────────

test('缓冲：isSelf 的条目照样入库、照样进包，但渲染时标「你自己」', () => {
  const buf = createBuffer()
  appendEntry(buf, msg(1, { sender: agent('10000002', '写作鲸') }), { selfIds: ['10000002'] })
  appendEntry(buf, msg(2, { sender: HUMAN }))
  assert.equal(buf.entries[0].isSelf, true)
  assert.equal(buf.entries[1].isSelf, false)

  const pack = takePack(buf, { sessionId: 'sess-a' })
  assert.deepEqual(pack.entries.map((entry) => entry.seq), [1, 2])
  const text = renderGroupPack({
    groupId: 'g20000001',
    entries: pack.entries,
    identity: { chatId: '10000002', name: '写作鲸' },
  })
  // agent 自己刚才说的话是上下文，不是新消息
  assert.match(text, / 1  写作鲸（10000002）（你自己）：消息1/)
})

// ── ④ 组包文本 ─────────────────────────────────────────────────────────

test('组包文本：seq 行 / @你 / 当前消息 / 附件缩进 / 更早略过 / 身份行', () => {
  const entries = [
    {
      seq: 12,
      sender: { id: 'u1', name: '北方', type: 'account' },
      text: '今天谁有空',
      mentions: [],
      isSelf: false,
      pinned: false,
    },
    {
      seq: 13,
      sender: { id: '10000002', name: '写作鲸', type: 'agent' },
      text: '我在',
      mentions: [],
      isSelf: true,
      pinned: false,
      attachmentLines: ['[附件] D:\\files\\a.txt（text/plain，267 B）'],
    },
    {
      seq: 15,
      sender: { id: 'u1', name: '北方', type: 'account' },
      text: '帮我看看这个',
      mentions: ['10000002'],
      isSelf: false,
      pinned: false,
    },
    {
      seq: 16,
      sender: { id: 'u1', name: '北方', type: 'account' },
      text: '顺便把昨天的也看下',
      mentions: ['10000002'],
      isSelf: false,
      pinned: false,
    },
  ]
  const text = renderGroupPack({
    groupId: 'g20000001',
    entries,
    identity: { chatId: '10000002', name: '写作鲸' },
    skipped: 3,
    mentionNames: { 10000002: '写作鲸' },
  })
  const lines = text.split('\n')
  assert.equal(lines[0], '[群:g20000001] 最近的群消息（seq 12-16）')
  assert.equal(lines[1], ' 12  北方（u1）：今天谁有空')
  assert.equal(lines[2], ' 13  写作鲸（10000002）（你自己）：我在')
  assert.equal(lines[3], '      [附件] D:\\files\\a.txt（text/plain，267 B）')
  assert.equal(lines[4], ' 15  北方（u1） @你：帮我看看这个')
  assert.equal(lines[5], ' 16  北方（u1） @你：顺便把昨天的也看下   ← 当前消息')
  assert.equal(lines[6], '（更早的 3 条已略过）')
  assert.equal(lines[7], '')
  assert.equal(lines[8], '你在群里的身份：写作鲸（10000002）')
})

test('组包文本：超窗触发消息标「触发你的消息」；没有 skipped 就不写略过提示', () => {
  const buf = createBuffer()
  for (let seq = 1; seq <= 6; seq += 1) appendEntry(buf, msg(seq))
  const pack = takePack(buf, { sessionId: 'sess-a', packLimit: 2, triggerSeqs: [1] })
  const text = renderGroupPack({
    groupId: 'g1',
    entries: pack.entries,
    identity: { chatId: '10000002', name: '写作鲸' },
    skipped: pack.skipped,
  })
  assert.match(text, /：消息1   ← 触发你的消息/)
  assert.match(text, /：消息6   ← 当前消息/)
  assert.match(text, /（更早的 3 条已略过）/)

  const clean = takePack(buf, { sessionId: 'sess-b', packLimit: 10 })
  const cleanText = renderGroupPack({ groupId: 'g1', entries: clean.entries })
  assert.equal(clean.skipped, 0)
  assert.equal(cleanText.includes('已略过'), false)
  // 没有身份时不写身份行
  assert.equal(cleanText.includes('你在群里的身份'), false)
})

test('组包文本：多行正文压成一行（不许把包的版式冲散）；无正文显示占位', () => {
  const text = renderGroupPack({
    groupId: 'g1',
    entries: [
      { seq: 1, sender: { id: 'u1', name: '北方' }, text: '第一行\n第二行', mentions: [], isSelf: false, pinned: false },
      { seq: 2, sender: { id: 'u1', name: '北方' }, text: '', mentions: [], isSelf: false, pinned: false },
    ],
  })
  assert.match(text, / 1  北方（u1）：第一行 第二行/)
  assert.match(text, / 2  北方（u1）：（无正文）/)
  // 包头 + 两条正文 + 空行 + 末尾的 group_say 指引
  assert.equal(text.split('\n').length, 5)
})

test('组包文本：末尾带 group_say 指引（群回复必须走工具，普通回复不会进群）', () => {
  const text = renderGroupPack({
    groupId: 'g20000001',
    entries: [longEntry(1, '帮我看下')],
    identity: { chatId: '10000002', name: '写作鲸' },
  })
  const lines = text.split('\n')
  assert.equal(
    lines.at(-1),
    '（在本群回复请调用 group_say("g20000001", 内容)；普通回复不会进群）',
  )
  // 指引在最后，身份行在它前面
  assert.ok(lines.indexOf('你在群里的身份：写作鲸（10000002）') < lines.length - 1)
})

// ── ⑤ 字数闸门：单条截断 / 整包预算 ────────────────────────────────────

const longEntry = (seq, text, patch = {}) => ({
  seq,
  sender: { id: 'u1', name: '北方', type: 'account' },
  text,
  mentions: [],
  isSelf: false,
  pinned: false,
  ...patch,
})

test('字数：单条超过上限截断，并写清省略多少字（默认 100）', () => {
  const text = renderGroupPack({ groupId: 'g1', entries: [longEntry(1, '字'.repeat(150))] })
  assert.match(text, /字{100}…（后 50 字已省略）/)

  const shorter = renderGroupPack({
    groupId: 'g1',
    entries: [longEntry(1, '字'.repeat(150))],
    messageMaxChars: 10,
  })
  assert.match(shorter, /字{10}…（后 140 字已省略）/)
})

test('字数：整包预算从最新往旧累计，超出的更老条目进不了包（skippedByChars）', () => {
  const buf = createBuffer()
  for (let seq = 1; seq <= 6; seq += 1) appendEntry(buf, msg(seq, { text: '长'.repeat(150) }))
  const pack = takePack(buf, { sessionId: 'sess-a', packLimit: 10, packMaxChars: 500 })
  // 每条渲染后约 110 字，500 的预算装不下 6 条
  assert.equal(pack.entries.at(-1).seq, 6)
  assert.ok(pack.entries.length < 6)
  assert.ok(pack.skippedByChars > 0)
  assert.equal(pack.skipped, 0) // 不是条数上限挤掉的
  const text = renderGroupPack({
    groupId: 'g1',
    entries: pack.entries,
    identity: { chatId: '10000002', name: '写作鲸' },
    skippedByChars: pack.skippedByChars,
  })
  assert.match(text, /因字数上限略过 \d+ 条/)
})

test('字数：最新一条即使超预算也至少进包（否则水位永远推不动）', () => {
  const buf = createBuffer()
  appendEntry(buf, msg(1, { text: '长'.repeat(150) }))
  const pack = takePack(buf, { sessionId: 'sess-a', packMaxChars: 1 })
  assert.deepEqual(pack.entries.map((entry) => entry.seq), [1])
  assert.equal(pack.maxSeq, 1)
  assert.equal(pack.skippedByChars, 0)
})

// ── ⑥ 附件：只存元信息、只挑进包的、单包上限 ──────────────────────────

test('附件：缓冲里只留 id/name/size/mime/duration（内联内容不落缓冲）', () => {
  const buf = createBuffer()
  appendEntry(
    buf,
    msg(1, {
      attachments: [
        { id: 'f1', name: '图.png', size: 1234, mime: 'image/png', data: 'x'.repeat(999) },
        { id: 'f2', name: '语音.ogg', size: 99, mime: 'audio/ogg', duration: 3 },
        'plain-id',
      ],
    }),
  )
  assert.deepEqual(buf.entries[0].attachments, [
    { id: 'f1', name: '图.png', size: 1234, mime: 'image/png' },
    { id: 'f2', name: '语音.ogg', size: 99, mime: 'audio/ogg', duration: 3 },
    { id: 'plain-id' },
  ])
})

test('附件：只挑进包条目的（没进包的消息一条都不下载）', () => {
  const buf = createBuffer()
  appendEntry(buf, msg(1, { attachments: [{ id: 'old', name: '旧.png', mime: 'image/png' }] }))
  appendEntry(buf, msg(2, { attachments: [{ id: 'new', name: '新.png', mime: 'image/png' }] }))
  const pack = takePack(buf, { sessionId: 'sess-a', packLimit: 1 })
  assert.deepEqual(pack.entries.map((entry) => entry.seq), [2])
  const picked = selectPackAttachments(pack.entries)
  assert.deepEqual(picked.ordered.map((item) => item.raw.id), ['new'])
})

test('附件：单包最多 10 个，从最新往旧分配（最新的不会被老的挤掉）', () => {
  const fill = (prefix, count) =>
    Array.from({ length: count }, (_, index) => ({ id: `${prefix}${index}`, name: `${prefix}${index}.txt` }))
  const entries = [
    { seq: 1, attachments: fill('a', 5) },
    { seq: 2, attachments: fill('b', 6) },
  ]
  const picked = selectPackAttachments(entries)
  assert.equal(picked.ordered.length, 10)
  assert.equal(picked.skipped, 1)
  // 最新那条的 6 个全在；11 个里丢掉的是最老的 a4
  assert.deepEqual(picked.picks.get(2).map((item) => item.id), ['b0', 'b1', 'b2', 'b3', 'b4', 'b5'])
  assert.deepEqual(picked.picks.get(1).map((item) => item.id), ['a0', 'a1', 'a2', 'a3'])
})

test('附件：描述行按类型给不同形态（图片/文件/语音/下载失败）', () => {
  assert.equal(
    describePackAttachment({ id: '1', name: '截图.png', mime: 'image/png', path: 'D:\\f\\截图.png' }),
    '[图片] 截图.png → D:\\f\\截图.png',
  )
  assert.equal(
    describePackAttachment({ id: '2', name: '报告.pdf', size: 1.2 * 1024 * 1024, mime: 'application/pdf' }),
    '[文件] 报告.pdf（1.2 MB）',
  )
  assert.equal(
    describePackAttachment({ id: '3', name: '语音.ogg', mime: 'audio/ogg', duration: 3.2 }),
    '[语音] 3s',
  )
  assert.equal(
    describePackAttachment({ id: '4', name: '过期.png', mime: 'image/png', degraded: true }),
    '[附件下载失败] 过期.png',
  )
  // 中继没给 mime 时按后缀兜底
  assert.equal(describePackAttachment({ id: '5', name: 'a.jpg' }), '[图片] a.jpg')
})

test('附件：描述行也算进整包预算；超限提示单独一行', () => {
  const buf = createBuffer()
  appendEntry(buf, msg(1, { text: '旧消息正文' }))
  appendEntry(buf, msg(2, { text: 'hi', attachments: [{ id: 'f', name: '很长的文件名'.repeat(4) }] }))
  const pack = takePack(buf, { sessionId: 'sess-a', packMaxChars: 70 })
  // 最新那条的附件描述把预算吃掉了，更老的那条被字数挤出去
  assert.deepEqual(pack.entries.map((entry) => entry.seq), [2])
  assert.ok(pack.skippedByChars >= 1)

  const text = renderGroupPack({
    groupId: 'g1',
    entries: pack.entries,
    skippedByChars: pack.skippedByChars,
    attachmentsSkipped: 3,
  })
  assert.match(text, /（因字数上限略过 \d+ 条）/)
  assert.match(text, /（还有 3 个附件未取）/)
})
