# Pod 中继协议 v2

| 项 | 值 |
|---|---|
| 版本 | v2（2026-11-30，P0 定稿中） |
| 性质 | **共享契约**：中继、桥接、客户端三方各自实现，任何一方不能单方面改 |
| 服务端 | 中继（`pod-relay`，独立进程）：**权威与路由中心** |
| 接入方 | 桥接（agent 侧，**只做出站连接**）、Pod App / 第三方 app（人侧，可多设备） |
| 前置 | v1 协议（`podbridge-协议-v1.md`）属于**已停用的局域网直连模式**，仅作应急/调试，不属于 v2 成员 |

> **v2 与 v1 的关系**：不是替代，是**换了一层外皮**。
> v1 = 客户端直连桥接（已停用）；v2 = **所有端连中继**，桥接只向中继发一条出站 SSE。
> 消息结构、附件、恢复语义基本沿用；v1 的直连端口只保留 `/health` 供本机调试。

---

## 一、范围

做四件事：**注册发号、握手、收发消息、同步状态**。

明确不做：

| 不做 | 归属 |
|---|---|
| **授权标记**（`attached`） | **中继存**，只有桥接能写；「接到哪个会话」才归桥接本地 |
| 消息全文持久化 | 客户端本地（中继只有 7 天/500 条漫游） |
| 双向冲突合并 | 不需要（中继是唯一分配者：号、seq） |
| app ↔ app 直聊 | 不在 v2（所有消息经**中继**路由，不经过桥接） |
| 群聊 | **已实现**（§16）；群成员/群规则由中继存，触发由桥接执行 |

---

## 二、传输与鉴权

| 项 | 约定 |
|---|---|
| 通道 | **SSE 下行（`text/event-stream`）+ POST 上行**（与 v1 一致，不引入 WebSocket） |
| 鉴权 | `Authorization: Bearer <token>` **HTTP 头** |
| 例外 | `/files/<id>` 必须同时接受 `?token=` 查询串（`<img>` 带不了自定义头） |
| 编码 | 每个 SSE 事件一个 JSON：`data: {...}\n\n` |
| 心跳 | 中继每 15 秒发 `: keep-alive`（SSE 注释，不触发事件） |
| 窗口 | 单条消息正文 ≤ 4000 字符 |
| 重连 | 客户端指数退避（1s → 30s 封顶） |

**为什么还是 SSE**：v1 已用 Node 内置 http 验证过；中继是独立进程，不需要额外依赖；
客户端连接代码几乎不用改，只是 URL 指向中继。

---

## 三、身份与号

| 角色 | 谁 | 怎么来 | 凭据 | 号 |
|---|---|---|---|---|
| **账号** | 人 | 用户名 + 密码注册 | token | `accountId`（`u1`、`u2`…） |
| **联系人** | 一个 DSH 会话 / 一个群 | 桥接添加时向中继申请 | — | `chatId`（8 位数字） |
| **桥接** | 一台电脑上的 agent | 账号登录接入，**归属一个账号** | token | 不发文号（按账号路由） |
| 设备 | 账号的登录实例 | 本地生成 | — | 不发文号 |

**设备不发文号**：它只是账号的登录实例，本地实例 id 足够（用于未读位置与推送）。

### 3.1 号空间

| 空间 | 格式 | 谁分配 |
|---|---|---|
| `accountId` | `u` + 数字（`u1`） | 中继 |
| `chatId`（私聊） | `10000000–19999999` | 中继 |
| `chatId`（群） | `g` + 数字（以后） | 中继 |

**不再有 `serverId`**：桥接按账号识别，一个账号一个桥接。

`00000000–00000009` **保留不使用**——人类身份已由 `accountId` 承担，不再需要 `00000001` 这种特殊成员号。

### 3.2 账号注册 / 登录

```
POST /register
{ "role": "account", "username": "me", "password": "…", "deviceName": "Pixel 8" }
→ 200 { "ok": true, "accountId": "u1", "token": "…" }

POST /login
{ "username": "me", "password": "…", "deviceName": "Pixel 8" }
→ 200 { "ok": true, "accountId": "u1", "token": "…" }
```

| 规则 | 说明 |
|---|---|
| `username` | 3–32 字符，唯一 |
| `password` | ≥ 8 位；中继存 **scrypt/bcrypt 哈希 + 随机 salt**，不存明文 |
| 注册上限 | **单 IP 每日 5 个新账号**，超出 `429` |
| 手机绑定 | 预留字段 `phone?`，**暂不实现**（不阻塞注册） |
| token | 与账号绑定；一个账号可签发多个（多设备），逐个可吊销 |

### 3.3 桥接接入（用账号登录，不共享密钥）

```
POST /login                                  → app token
POST /bridge/register                        Authorization: Bearer <app token>
{ "name": "家里" }
→ 200 { "ok": true, "token": "…" }
```

| 规则 | 说明 |
|---|---|
| 桥接用**账号 token** 接入 | 不需要任何全局密钥，每个账号只能接入自己的桥接 |
| 归属由 token 决定 | 中继只认「这个连接属于哪个账号」，不记任何桥接编号 |
| **一个账号一个桥接** | 重复调用是**幂等**的：刷新 token，不新建身份 |
| 中继不存会话 | 桥接本地维护 `chatId ↔ DSH 会话` 映射，**永不上传**；协议里没有 `sessionId` |

**为什么没有 `serverId`**：它原本表示“哪台桥接”，每次 `/bridge/register` 都会新建一个，导致重连后联系人指向旧编号、消息推不到。现在路由只需要账号：`chatId → accountId → 该账号在线的桥接连接`。一个账号要多台桥接（多台 DSH）时再引入 `deviceId`，那是加法不是返工。

### 3.4 联系人：创建与接入

**两步**：客户端建联系人（中继发号），桥接把它接到自己的会话上。

```
① 创建（app 或 bridge，owner 匹配）
POST /accounts/:accountId/contacts
{ }
→ 200 { "ok": true, "chatId": "10000042", "created": true }

② 接入（只能 bridge）
POST /accounts/:accountId/contacts/:chatId/bind
{ "label": "记忆库" }                       ← 可选，只用于客户端显示
→ 200 { "ok": true, "chatId": "10000042", "attached": true }

③ 解除接入（只能 bridge）
POST /accounts/:accountId/contacts/:chatId/detach
→ 200 { "ok": true, "chatId": "10000042", "attached": false }
```

**解除接入 ≠ 删除联系人**：`detach` 只把 `attached` 置回 `false`，号还在、联系人还在列表里
（客户端显示「未接入」）；真正删号走 `DELETE /accounts/:accountId/contacts/:chatId`。

| 规则 | 说明 |
|---|---|
| 创建 | app 或桥接都能建；号由中继发；**创建时不带会话** |
| 接入 | **只有桥接**，且只能接入自己账号的联系人——授权跟着注入能力走 |
| 不传会话 | 请求体里没有 `sessionId`；桥接本地决定这个号接到哪个会话 |
| 一个会话只接一个号 | **桥接本地强制**（中继不知道会话，也不该知道） |
| 未接入 | 允许存在；往它发消息 → `409 not_attached` |
| 删除 | 标记删除，**号不回收**（避免旧引用指向新联系人） |

### 3.5 联系人数据块（中继存权威索引）

中继维护一张按账号分区的联系人表。**它不只是副本——路由要查它。**

| 列 | 说明 |
|---|---|
| `accountId` | 归属账号（谁发的号、谁的消息能发进来） |
| `chatId` | 中继发号，全局唯一 |
| `label` | 显示名（桥接或客户端给） |
| `attached` | 是否已接到桥接（布尔，绑定时置 true） |
| `deletedAt` | 软删 |

| 约束 | 说明 |
|---|---|
| `chatId` 全局唯一 | 不复用（删除后标记，不回收） |
| `attached` 是布尔，不是会话 | 中继只知道“接上了没有”，不知道接到哪 |
| 写入者 | 创建：app 或 bridge；接入：**只有 bridge**，且 `token.accountId === accountId` |

**为什么必须存在中继**：客户端发消息只带 `chatId`，中继要靠这张表查到 `accountId`，再投给该账号的**在线连接**——App 设备（多设备同步）和桥接（投给 agent）各一份。

### 3.6 离线退化

中继不可用时：注册、登录、添加联系人都不可用；已登录设备靠本地 token + 本地缓存，仍可查看已配对会话（新消息进发送队列）。

### 3.7 资料同步（昵称 / 头像 / 群资料）

头像只存**中继**，客户端换设备重登即可带回。三个字段各自独立：

| 对象 | 接口 | 字段 | 谁能改 |
|---|---|---|---|
| 账号 | `POST /accounts/:id/profile` | `nickname`、`avatar` | 自己 |
| 联系人 | `POST /accounts/:id/contacts/:chatId/profile` | `avatar` | 该账号 |
| 群 | `POST /accounts/:id/groups/:gid/profile` | `name`、`avatar` | **群主** |

约定：

- `avatar` 是 **data URL**（`data:image/png|jpeg|webp;base64,…`），**解码后 ≤ 200 KB**；传 `''`/`null` 表示清空
- 只改传了的字段（`hasOwnProperty` 判断）；「传了好名字 + 坏头像」整单拒绝，不会部分写入
- 下发：`GET /sync` 的 `doc.account` / `doc.contacts[].avatar` / `doc.groups[].avatar`；SSE `welcome` 帧带 `account`
- 群资料变更会给全群成员推 `state` 帧，各端重新 `/sync` 取新值

---

## 四、握手

```
GET /events?since=<since>&rev=<rev>
Authorization: Bearer <token>

since = "10000003:120,10000004:88"   // 每个 chatId 最后收到的 seq，可省略
rev   = 12                            // 最后见过的 sync 版本，可省略
```

成功时中继先发 `welcome`，再按 `since` 补发：

```
data: {"kind":"welcome","v":2,"role":"app","accountId":"u1","rev":12}
data: {"kind":"msg","message":{…}}
data: {"kind":"msg","message":{…}}
: keep-alive
```

| 失败 | 行为 |
|---|---|
| `401` | 不建立流 |
| `403` | token 与该号不匹配 / 已吊销 |
| `426` | 版本不被支持（响应体带 `minVersion`） |

---

## 五、上行（客户端 → 中继）

| 方法 | 路径 | 说明 |
|---|---|---|
| POST | `/send` | 发消息 |
| POST | `/ack` | 已读回执 |
| POST | `/typing` | 正在输入（可省略） |
| GET | `/sync?since_rev=` | 拉状态文档 |
| POST | `/upload` | 上传文件 |
| POST | `/register` | 注册账号（见 §3.2） |
| POST | `/login` | 登录（见 §3.2） |
| POST | `/bridge/register` | 注册桥接（见 §3.3，需账号 token） |
| POST | `/accounts/:id/contacts` | 新建联系人，中继发号（见 §3.4） |
| POST | `/accounts/:id/profile` | 改账号资料（昵称/头像，见 §3.6） |
| POST | `/accounts/:id/contacts/:chatId/profile` | 改联系人头像（见 §3.6） |
| POST | `/accounts/:id/contacts/:chatId/bind` | 接入（见 §3.4，只能桥接） |
| POST | `/accounts/:id/contacts/:chatId/detach` | 解除接入（只置 `attached=false`，见 §3.4） |
| POST | `/accounts/:id/groups` | 建群（见 §16.1） |
| POST | `/accounts/:id/groups/:gid/profile` | 改群资料（群名/群头像，群主，见 §16.6） |
| POST | `/accounts/:id/groups/:gid/members` | 加成员（群主） |
| POST | `/accounts/:id/groups/:gid/rules` | 改群规则（群主；app/bridge 都行，见 §16.4） |
| POST | `/export`、`/import` | 账号数据迁移（见 §14.6） |

> 表里是核心上行；群成员增删、退群/解散、云端群文件等完整清单见第二章各节与 §16。

### 5.1 `/send`

```json
// app 上行
{ "kind": "msg", "chatId": "10000001", "text": "晚上好", "attachments": [], "clientMsgId": "c-abc" }

// bridge 上行
{ "kind": "msg", "chatId": "10000001", "text": "在的", "attachments": [] }
```

| 字段 | 说明 |
|---|---|
| `chatId` | **联系人号**，路由依据 |
| `clientMsgId` | app 用，幂等去重 |
| `role` | bridge 可传 `"system"`（投递失败/未配对等提示）；缺省按身份推导（app→user，bridge→agent） |
| 未接入 | `attached=false` 的联系人 → `409 not_attached` |
| `to` | **不再需要**——中继按 `chatId` 查联系人的 `accountId`，投给该账号的桥接 |

**中继按联系人表查路由**：`chatId → accountId → 该账号的在线连接`（App 设备 + 桥接）。它不生成内容，只查表转发。

### 5.1.1 系统提示

- **bridge** 可以发 `role: "system"`（如“这个设备还没配对”“投递失败”）
- **app** 发 `role: "system"` → `403 forbidden_role`
- system 消息同样进漫游，客户端按系统提示渲染

### 5.2 `/ack`

```json
{ "chatId": "10000001", "seq": 120 }
```

用于未读数与"已读回执"。中继记录该**账号**读到哪个位置（多设备各自记，取最小或按设备分别记，实现自定）。

---

## 六、接入与授权（谁给 agent 喂话）

配对**不在协议里**，因为它是桥接单方面的授权动作。协议只规定它产生的结果：

```
① app：新建联系人 → 中继发号（§3.4）
② 桥接：填这个号 + 选会话 → POST /contacts/:chatId/bind（§3.4）
③ 中继广播 sync → 各端看到"已连接"
```

| 不成立的做法 | 原因 |
|---|---|
| app 里选会话 | app 只有展示 + 发送能力，授权必须跟着注入能力走 |
| 中继替用户绑定 | 中继不理解会话，也不该理解 |
| 桥接里凭空生成号 | 号必须来自中继，否则多端会撞 |

**重装/换设备的恢复**：登录账号即可，**不需要重新授权**——绑定跟着账号走。这是 v2 相对 v1 最大的体验变化。

---

## 七、下行帧（中继 → 客户端）

| `kind` | 字段 | 说明 |
|---|---|---|
| `welcome` | `v, role, accountId, rev` | 建连后第一帧 |
| `msg` | `message: {chatId, seq, role, text, at, attachments?, kind?, sender?, mentions?}` | 消息（私聊沿用 v1；群聊字段见 §16.2） |
| `state` | `rev` | 状态变了，客户端去 `GET /sync?since_rev=` |
| `typing` | `chatId, peer` | 对方正在输入 |
| `closed` | `reason` | 中继主动断开（吊销 / 维护），客户端停止重连 |
| `error` | `code, message` | 非致命错误 |

### 7.1 `message` 结构（私聊沿用 v1，群聊扩展见 §16.2）

| 字段 | 类型 | 说明 |
|---|---|---|
| `chatId` | string | **私聊**：联系人号（8 位数字）；**群聊**：群号（`g` + 数字，见 §16.2） |
| `seq` | number | **中继分配**，按 chatId（或群号）单调递增 |
| `role` | `"user"` \| `"agent"` \| `"system"` | 同 v1 |
| `text` | string | 正文 |
| `at` | number | 毫秒时间戳 |
| `attachments` | array? | 见 §10 |
| `kind` | `"group"`? | 群消息才带；缺省视为私聊 |
| `sender` | object? | 群消息必带：`{type:"account"\|"agent", id, name}` |
| `mentions` | string[]? | 群消息可选：被点名的成员 id（结构化，不解析正文） |

---

## 八、序号、漫游与恢复

| 项 | 规则 |
|---|---|
| seq | **中继分配**，按 `chatId` 各自递增；客户端与桥接都不得自造 |
| 漫游窗口 | **私聊**：每 chatId **7 天或 500 条**，先到者清；**群聊**：独立 `groupRoaming`（§16.3），可单独调 |
| 恢复 | 重连带 `since`，中继补发窗口内的缺口；超出窗口则从最早一条开始 |
| **入站游标** | **桥接必须落盘每个 `chatId` 的 lastSeq**，重连带 `since`。否则重放会重复注入 DSH 会话 |
| 去重 | `clientMsgId`（幂等）；中继对同 id 重复上行只落一条 |
| 顺序 | SSE 单连接内天然有序；跨重连用 seq 对齐 |

**幂等要求**：网络抖动导致的重复 `POST /send` 不应产生重复消息。中继按 `clientMsgId` 去重，窗口 10 分钟。

---

## 九、状态文档（sync）

中继存一份，各端按 `rev` 拉增量。

```json
{
  "rev": 12,
  "bridges": [
    { "name": "家里", "online": true }
  ],
  "contacts": [
    { "chatId": "10000001", "label": "记忆库", "attached": true, "avatar": null, "unread": 0 }
  ],
  "groups": [],
  "cursors": { "10000001": 120 }
}
```

拉取：

```
GET /sync?since_rev=10
→ { "ok": true, "rev": 12, "doc": { … } }
```

| 约束 | 说明 |
|---|---|
| 只放状态 | 不放消息、不放渲染字段 |
| `rev` 单调递增 | 由中继维护；任何字段变化都 +1 |
| 字段归属 | `bridges[].online`、`contacts[].attached/deletedAt`、群成员、群规则：**中继写**（`attached` 由 bind/detach 触发）；`contacts[].label/avatar`：客户端与桥接都可写；`unread`/`cursors`：按设备记 |
| 广播 | `rev` 变化时向所有在线连接推 `{kind:"state", rev}` |

---

## 十、附件

> **实现状态：已完成（P2.5）**。中继 `/upload` `/files`、桥接上传下载、客户端收发都已跑通并实测。

### 10.1 上传

```
POST /upload
Authorization: Bearer <token>          （app 或 bridge 都行）
Headers: x-file-name: <encodeURIComponent(原名)>
         x-file-scope: chat:<chatId> | group:<groupId> | moment:<id>   ← 可选
Body:    原始字节（不是 multipart）

200 → { ok:true, id, name, size, mime, buffered, expiresAt? }
413 → { ok:false, code:'too_large' }
400 → { ok:false, code:'missing_file_name' }
401 → { ok:false, code:'invalid_token' }
```

`id` 是 32 位 hex，全局唯一，与 chatId / accountId 无关。

### 10.2 下载

```
GET /files/<id>?token=<token>          （或 Authorization: Bearer）

200 → 文件字节（带 Content-Disposition）
401 → 无 token / token 无效
403 → { ok:false, code:'forbidden_owner' }   别人的文件
404 → { ok:false, code:'file_not_found' | 'file_expired' }
```

`token` 走查询串是必要的：`<img src>` 场景没法加请求头。

### 10.3 生命周期：文件跟着消息走

**这是最重要的一条**——文件不是独立对象，它属于某条消息。

| 大小 | 中继怎么存 | 什么时候删 |
|---|---|---|
| ≤ 10 MB（`fileBufferBytes`） | `data/files/<id>` | **跟消息同寿命**：7 天或 500 条，消息被挤掉时附件一起删 |
| 10–100 MB | `data/buffer/<id>` | 下载后 5 分钟；或 1 小时没被下载 |
| > 100 MB（`fileMaxBytes`） | 不存 | 413 拒绝 |
| 上传了但没发消息（孤儿） | `data/buffer/` | 1 小时 |

为什么跟消息走：聊天漫游只留 7 天 / 500 条。文件如果独立永久保存，
消息没了文件还在，磁盘会被无主文件撑满；用户视角也一样——看不到那条消息，
就找不到那个文件。

### 10.4 客户端的两条规则

| 触发 | 存不存本地 |
|---|---|
| 图片/视频**自动预览** | 只存 ≤ `autoSaveLimit`（默认 10 MB） |
| 用户**点击**文件卡片 | **下载后一律存本地**（不限大小） |

所以：点过一次的文件，中继删了也能再打开；没点过的，过期后提示对方重发。

### 10.5 附件元信息

消息里的 `attachments` 至少带 `id`；中继写漫游时会从文件表**补全** `name/size/mime`：

```json
"attachments": [{ "id": "...", "name": "报告.pdf", "size": 123, "mime": "application/pdf" }]
```

这样别的设备从历史里拉消息时，即使文件已删，列表里仍显示文件名和大小。

**语音消息**（`mime` 以 `audio/` 开头）额外带 `duration`（秒，浮点，可选）：

```json
"attachments": [{ "id": "...", "name": "voice-3s.webm", "size": 20480, "mime": "audio/webm", "duration": 3.2 }]
```

- `duration` 由**录音端**记录（录制时长），中继和桥接**不解析音频**
- 缺失时客户端按 0 处理，气泡显示 `0:00`（不影响播放）
- 中继补全时**保留**客户端给的 `duration`，不要覆盖

### 10.6 桥接侧

| 方向 | 动作 |
|---|---|
| 桥接 → 中继 → 客户端 | 文件先存本地（agent 要读），再传中继换 id，消息里用**中继 id** |
| 客户端 → 中继 → 桥接 | 消息里是中继 id，桥接**下载**到本地再投递（agent 拿到本地路径）；下载失败降级成 `[附件下载失败] 文件名`，正文照常投递 |

`scope` 决定文件跟谁一起过期：`chat:<chatId>`（私聊，跟私聊漫游）、`group:<groupId>`（群聊附件，跟群漫游）。
云端群文件是另一类（`group-cloud:<groupId>`，固定 30 天），见 §16.5；`moment:<id>` 给动态留位、未实现。

---

## 十一、错误码

统一响应体：

```json
{ "ok": false, "code": "invalid_token", "message": "凭证无效，请重新注册" }
```

| code | HTTP | 含义 |
|---|---|---|
| `invalid_token` | 401 | token 缺失或无效 |
| `invalid_credentials` | 401 | 用户名或密码错误 |
| `token_revoked` | 403 | 已吊销 |
| `forbidden_owner` | 403 | 操作了不属于自己账号的联系人/群 |
| `forbidden_role` | 403 | 角色不允许（如 app 发 `system`、非群主改成员） |
| `not_attached` | 409 | 联系人还没接到桥接（`attached=false`） |
| `not_member` | 403 | 不是群成员，不能收发群消息/群文件 |
| `group_not_found` | 404 | 群不存在或已解散 |
| `too_large` | 413 | 文件超过 `fileMaxBytes`（云端群文件另有 100MB/群 500MB 上限） |
| `missing_file_name` | 400 | 上传缺 `x-file-name` |
| `file_not_found` | 404 | 文件不存在（或不属于你） |
| `file_expired` | 404 | 缓冲文件已过期清理 |
| `forbidden_admin` | 403 | 管理接口的 adminKey 不对 |
| `account_banned` | 403 | 账号已封禁 |
| `not_registered` | 404 | 号不存在（被回收） |
| `username_taken` | 409 | 用户名已存在 |
| `target_offline` | 409 | 目标桥接不在线（消息进漫游，不算失败） |
| `duplicate_chat_id` | 409 | 号冲突（理论上不应出现） |
| `too_many_registrations` | 429 | 单 IP 注册超限 |
| `too_many_login_attempts` | 429 | 单 IP 登录尝试超限（默认 5 次/分钟） |
| `unsupported_version` | 426 | 版本过低 |
| `file_too_large` | 413 | 超出上限 |
| `file_not_found` | 404 | 文件过期或不存在 |

---

## 十二、版本与兼容

| 项 | 约定 |
|---|---|
| 当前版本 | `v: 2`，`welcome` 与每帧都带 |
| 兼容 | 未知字段忽略；中继只服务 v2 |
| v1 | 由桥接的直连端口服务，**不经中继** |
| 弃用 | 若将来出 v3，中继同时服务 v2/v3 至公告期结束 |

---

## 十三、与 v1 的差异表

| 项 | v1 | v2 |
|---|---|---|
| 连接 | 客户端直连桥接 | 所有端连中继 |
| 鉴权 | `?token=` 查询串 | `Authorization` 头（文件下载例外） |
| 身份 | `chatId` 恒为 `private` | `accountId`（人）+ `chatId`（联系人），中继发号 |
| 设备 | 无概念 | 登录实例，**不发文号** |
| seq | 桥接分配 | **中继分配** |
| 配对 | `POST /pair` 用配对码换 token | 客户端建联系人发号，桥接填号 + 选会话绑定 |
| 重装 | 重新配对 | 登录账号即可，绑定跟着账号走 |
| 多桥接 | 不支持 | **一个账号一个桥接**（不再有 `serverId`） |
| 状态同步 | 无 | `sync` 文档 + `rev` |
| 漫游 | 实现自定 | 7 天 / 500 条 |
| 消息结构 | `message{chatId,seq,role,text,at,attachments}` | **不变** |
| 附件接口 | `/upload` `/files/<id>` | **不变**，改由中继提供 |

---

## 十四、部署与接入（自部署）

### 14.1 三个平台

中继是一个 Node 程序，**不依赖平台原生模块**（存储用 JSON 文件 + 原子写）。

| 平台 | 运行 | 守护 |
|---|---|---|
| Linux / Ubuntu | `node relay.mjs --config relay.json` | systemd unit |
| Windows | 同左，或打包 `relay.exe` | 计划任务 / NSSM |

**为什么不用 SQLite**：`better-sqlite3` 要编译，跨平台打包麻烦；`node:sqlite` 在 22.x 仍需 flag。数据量小（账号 + 联系人 + 每 chat 500 条漫游），JSON + 原子写足够，以后可换。

### 14.2 配置文件（`relay.json`）

首次启动时若文件不存在，**自动生成默认值**并在日志里打印路径。

```json
{
  "serverName": "家里",
  "port": 8800,
  "dataDir": "./data",
  "adminKey": "<首次启动随机生成>",
  "allowRegistration": true,
  "serverPassword": null,
  "registrationPerIpPerDay": 5,
  "roaming": { "days": 7, "messages": 500 }
}
```

| 字段 | 说明 |
|---|---|
| `serverName` | app 里显示的服务器名 |
| `adminKey` | 管理接口用；首次启动随机生成，**只有部署者拿** |
| `serverPassword` | 注册时校验的入口密码；`null` = 不需要 |
| `registrationPerIpPerDay` | 单 IP 每日新账号上限 |
| `loginPerIpPerMinute` | 单 IP 每分钟登录尝试上限（默认 5，防猜密码） |
| `trustProxy` | 是否信 `X-Forwarded-For`。**只有放在反代/隧道后面才开**，直连时开会被客户端伪造 |
| `roaming` | 漫游窗口（默认 7 天 / 500 条） |

命令行可覆盖：`--config <path>`、`--port <n>`、`--data-dir <path>`。

`dataDir` 布局（**分片**，避免全量重写）：

| 文件 | 内容 | 写入频率 |
|---|---|---|
| `accounts.json` | 账号、密码哈希、注册记录、token | 极低（整体重写） |
| `contacts.json` | 联系人表（`accountId / chatId / label / attached / deletedAt`） | 低（整体重写，很小） |
| `groups.json` | 群（成员、规则） | 低 |
| `roaming/<chatId>.json` | 私聊漫游（群用 `roaming/<groupId>.json`） | 每条消息（只重写这一个文件） |
| `files/<fileId>`、`buffer/<fileId>` | 附件副本（永久区 / 缓冲大文件） | 按上传 |

**原子写**：写 `*.tmp` → `fsync` → `rename`，进程崩溃不会留下半截文件。

**升级到 SQLite 的阈值**：

| 条件 | 动作 |
|---|---|
| 单个 `roaming/<chatId>.json` > 5 MB 或 > 2 万条 | 该文件迁 `relay.db` |
| `contacts.json` > 1000 行 | 整表迁 `relay.db` |

在阈值以下，JSON 分片的复杂度最低、跨平台零依赖；超过之后不需要改协议，只换存储实现。

### 14.3 添加服务器：先探测，再注册

App 保存的是**服务器列表**，每项 = 一个中继：

| 字段 | 说明 |
|---|---|
| `url` | `https://relay.example.com` |
| `name` | 服务器名（来自 `/info`） |
| `accountId` | 在该中继注册的账号 |
| `token` | 该账号的 token |

**公开探测接口**（不需要 token）：

```
GET /info
→ { "ok": true, "protocol": 2, "name": "家里", "version": "0.1.0",
    "passwordRequired": true, "registrationOpen": true }
```

添加流程：

```
填地址 → GET /info
  ├─ passwordRequired → 填 serverPassword
  ├─ 已注册 → POST /login
  └─ 未注册 → POST /register
→ 保存 { url, name, accountId, token }
```

- 一个 app 可保存多个中继（自己家 + 朋友的），各自独立账号
- 切换服务器 = 切换账号空间；联系人、聊天**不跨服务器**
- 地址支持 `http://`（本机/局域网）与 `https://`（公网）

### 14.4 服务器怎么接纳 app

| 策略 | 配置 | 场景 |
|---|---|---|
| 开放注册 | `allowRegistration: true` + `serverPassword: null` | 本机/局域网自用 |
| **密码保护** | `serverPassword: "…"` | 给朋友用：告诉他地址 + 密码 |
| 关闭注册 | `allowRegistration: false` | 只允许已有账号登录 |

- 密码只在**注册**时校验；登录用账号密码，不再要服务器密码
- 为什么不用"邀请码"：它不需要唯一性，只是一个共享秘密；用密码省掉生成/存储/作废一整套
- **IP 只用于限流**（`registrationPerIpPerDay`），不作为身份：动态 IP、NAT 后不唯一

**中继不认识 app**：它只认账号。"绑定"就是"注册/登录到某个中继"。

### 14.5 中继之间不互通

多个中继互相独立，不组网、不联邦。跨中继互聊不在范围（和"群聊暂停"同一个判断：先不做）。

### 14.6 迁移：导出与导入

服务器到期、搬家、换 VPS 时，账号状态要能跟着走。**没有这两个接口，"换服务器"就是空话。**

```
POST /export            // 需 account token
→ 200 {
    "ok": true, "version": 2,
    "account": { "username": "me", "createdAt": … },
    "contacts": [ { "chatId": "10000001", "label": "记忆库", "attached": true } ],
    "roaming": { "10000001": [ {seq, role, text, at, attachments} ] },
    "exportedAt": …
  }

POST /import            // 新中继的 account token（先注册新账号）
{ "version": 2, "account": {...}, "contacts": [...], "roaming": {...} }
→ 200 { "ok": true, "imported": { "contacts": 3, "messages": 1200 },
        "chatIdMap": { "10000001": "10000077" } }
```

| 规则 | 说明 |
|---|---|
| 密码 | **不导出哈希**；导入后由用户重设密码 |
| token | 不导出（换服务器必须重新登录） |
| chatId | 导入时**重新发号**，`chatIdMap` 给出新旧映射 |
| seq | 保留原值，新号下从 `max+1` 继续递增 |
| 桥接 | 换中继等于换地址：导入的 contacts 一律标 `attached: false`（新中继上还没有桥接接过它们），桥接重新选会话接入即可 |
| 上限 | 单次导出 ≤ 100 MB；超出提示分批 |

**客户端侧**：app 设置里有「导出账号数据 / 导入到新服务器」，本质是调这两个接口。

---

## 十五、管理（部署者）

管理接口只给部署者，用 `relay.json` 里的 `adminKey`，**不走账号 token**。

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/admin/accounts` | 列账号（id / 用户名 / 是否封禁 / 创建时间） |
| POST | `/admin/accounts/:id/ban` | 封禁 |
| POST | `/admin/accounts/:id/unban` | 解封 |
| POST | `/admin/tokens/revoke` | 吊销单个 token，body `{ token }` |

鉴权：`Authorization: Bearer <adminKey>`；不对 → `403 forbidden_admin`。

### 15.1 封禁的效果

| 动作 | 效果 |
|---|---|
| 吊销**单个** token | 只那一张失效（`/admin/tokens/revoke`） |
| 封禁账号 | 该账号**全部** token 立即失效（含桥接，否则"人被踢了 agent 还在"） |
| 断开连接 | 向它所有在线 SSE 连接推 `{ kind: "closed", reason: "banned" }` 后断开 |
| 拒绝登录 | `403 account_banned` |
| 数据 | **不删**——账号、联系人、漫游都留着，解封后原样回来 |

### 15.2 命令行

```
node bin/relay.mjs admin list
node bin/relay.mjs admin ban u1
node bin/relay.mjs admin unban u1
node bin/relay.mjs admin revoke <token>
```

CLI 读同一份 `relay.json`，走本机 HTTP——**中继必须正在运行**，否则提示连不上。

---

## 十六、群聊（v2 扩展 A）

> 内部设计（规则分层、UI、分期）见 [`docs/群聊设计-v1.md`](群聊设计-v1.md)。
> 本章只写对外契约。老客户端忽略未知字段即可。

### 16.1 群与成员

```jsonc
// 群号：g + 数字，号段 20000000 起
{
  "groupId": "g20000001",
  "name": "三个臭皮匠",
  "ownerAccountId": "u1",
  "members": [
    { "type": "account", "accountId": "u1", "name": "北方" },
    { "type": "chat",    "chatId": "10000002", "name": "写作鲸" }
  ]
}
```

| 规则 | 说明 |
|---|---|
| 成员 id | 人用 `accountId`，agent 用 `chatId`；**没有单独的成员 id 层** |
| 不传会话 | 群里不出现 `sessionId` / `serverId`，与私聊一致 |
| 建群 | `POST /accounts/:accountId/groups` `{ name, members: ["10000002", "10000003"] }` |
| 加成员 | `POST /accounts/:accountId/groups/:groupId/members` `{ members: [...] }` |
| 移除 / 退群 | `DELETE .../members/:memberId`、`POST .../groups/:groupId/leave` |
| 权限 | 只有 `ownerAccountId` 能改成员；agent 不能改 |
| 跨账号 | 群聊扩展 A 只允许群主账号自己的 chatId；跨账号要邀请 + 同意（未实现） |
| **群没有“接入”接口** | 桥接不绑群。群消息到达后，桥接用成员 chatId 在本地 `chatId ↔ sessionId` 表里查会话——群里哪些 agent 能回应，取决于这些号在本机接没接会话 |
| 一个群多个 agent | 每个成员 chatId 各自对应一个会话；一条群消息可能同时命中多个会话，按触发规则逐个判定 |

### 16.2 消息

```jsonc
{
  "chatId": "g20000001",          // 群号也放这个字段
  "kind": "group",                // 缺省 = private
  "seq": 12,
  "sender": { "type": "account", "id": "u1", "name": "北方" },
  "mentions": ["10000002"],       // 结构化，不解析正文 @
  "text": "帮我看下这段",
  "at": 1796100000000,
  "attachments": []
}
```

`sender.type`：`account`（人）/ `agent`（agent，`id` 是它的 chatId）。

### 16.3 同步与保留

- `sync` 文档新增 `groups: [ { groupId, name, members, unread } ]`
- 群消息单独数轴 `roaming/<groupId>.json`
- 保留期独立配置：`groupRoaming: { days, messages }`，**与私聊分开调**
- 文件 scope：群聊附件 `group:<groupId>`（跟群消息同寿命）；
  云端群文件 `group-cloud:<groupId>`（**固定 30 天**，不跟条数）

### 16.4 触发规则（谁来响应）

群上带一份声明式规则，**由桥接执行**（投递 = 唤醒 agent，客户端无此权限）：

```jsonc
"rules": {
  "trigger": "human-only" | "mention-only" | "all",
  "agentWakeMode": "off" | "mention" | "any",
  "exceptions": { "mode": "allow" | "deny" | "all", "members": [] },
  "limits": {
    "roundBudget": 3, "ratePerMinute": 6, "packLimit": 10,
    "messageMaxChars": 100, "packMaxChars": 500,
    "quietHours": null | { "start": "23:00", "end": "08:00", "tz": "Asia/Shanghai" }
  }
}
```

判定顺序固定：全局闸门 → 触发策略 → 成员例外 → 约束。
`deny` 优先于 `allow`；例外只在候选集合上增删，不能突破全局闸门。

改规则接口（群主；**app 和 bridge token 都放行**，桥接面板代用户保存）：

```
POST /accounts/:accountId/groups/:groupId/rules
{ "rules": { "trigger": "...", "exceptions": {...}, "limits": {...} } }
→ 200 { ok: true, group }
```

中继只存不执行，执行在桥接；改完 `rev` 变化，其他端靠 `sync` 拿到新规则。

`agentWakeMode` 单独控制 **agent → agent** 的唤醒（默认 `off`）：

| 值 | 行为 |
|---|---|
| `off` | agent 发言只进缓冲，不唤醒其他 agent（防自激） |
| `mention` | agent 只有 **@ 了某个 agent** 才唤醒它 |
| `any` | agent 的任意消息都唤醒其他 agent（仍受 limits 约束） |

它和 `trigger` 分工：`trigger` 管“人的消息”，`agentWakeMode` 管“agent 的消息”；`human-only` 下 agent 一律不唤醒。旧字段 `allowAgentTrigger: true` 等价于 `agentWakeMode: "any"`。

> **群回复不在协议层**：agent 往哪个群说话由桥接工具 `group_say` 决定（模型显式调用），
> 协议只负责把结果按 `chatId`/`sender` 落库与推送。桥接不再自动按“来源”回投。

### 16.5 云端群文件

和"聊天里发的群附件"不同：云端群文件是**用户主动上传到群里的长期文件**，**不跟消息条数/漫游窗口走**，固定过期。

| 项 | 规则 |
|---|---|
| 单文件上限 | `groupCloudFileMaxBytes`（默认 100 MB） |
| 单群总量 | `groupCloudQuotaBytes`（默认 500 MB） |
| 过期 | `groupCloudFileTtlDays`（默认 30 天，从上传时刻算） |

```
POST   /accounts/:a/groups/:g/files        x-file-name + 原始字节 → {id,name,size,mime,uploadedAt,expiresAt}
GET    /accounts/:a/groups/:g/files        → {files[], usedBytes, quotaBytes}
GET    /accounts/:a/groups/:g/files/:id    文件字节（支持 ?token=，给 <a download> 用）
DELETE /accounts/:a/groups/:g/files/:id    上传者本人或群主可删
```

- 都要求 app token，且**必须是群成员**
- 配额超限 → `413 quota_exceeded`；单文件超限 → `413 too_large`
- 群解散后：上传/删除 404，**读接口放行**，文件保留到自然过期
- 存储：`data/cloud/<groupId>/<fileId>` + `data/cloud-files.json`；每 10 分钟扫一次过期

### 16.6 群资料（群名 / 群头像）

```
POST /accounts/:a/groups/:g/profile
Authorization: Bearer <account token>
{ "name": "新群名", "avatar": "data:image/png;base64,…" }   // 都可选
→ { ok, groupId, name, avatar }
```

| 规则 | 说明 |
|---|---|
| 权限 | **只有群主**（`ownerAccountId`），群成员也不行 |
| 字段 | `name` 去空白 1–32 字；`avatar` 同账号头像规则（≤200 KB data URL，`''` 清空） |
| 部分更新 | 只改传了的字段；校验全过才落盘 |
| 错误 | `not_group_owner` / `group_not_found` / `invalid_name` / `invalid_avatar` |
| 下发 | `doc.groups[].avatar` 随 `/sync` 下发；变更给全群成员推 `state` |
