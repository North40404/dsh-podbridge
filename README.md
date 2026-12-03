# dsh-podbridge

把 Pod 上的消息接进一个 DSH 会话，把会话的回复送回去。

## 三个仓库的关系

| 仓库 | 角色 | 地址 |
|---|---|---|
| **dsh-podbridge**（本仓库） | 桥接：DSH 插件，出站连中继 | <https://github.com/North40404/dsh-podbridge> |
| **dsh-podchat-server** | 中继：账号、群、漫游、文件（唯一权威） | <https://github.com/North40404/dsh-podchat-server> |
| **dsh-podapp** | 客户端：手机 / 网页 / Windows | <https://github.com/North40404/dsh-podapp> |

**它现在是「出站桥接」**：不再监听端口等客户端来连，而是主动连到中继，靠中继转发。
本机只剩一个调试用的 `/health`。

```
Pod App ──► Pod 中继 ◄──SSE/POST── dsh-podbridge ──prompt/事件──► DSH 会话
```

当前版本 **0.2.0**；协议正本见 [`docs/podbridge-协议-v2.md`](docs/podbridge-协议-v2.md)。

---

## 为什么改成出站

| 旧（v1 直连） | 新（v2/v3 中继） |
|---|---|
| 桥接监听 8787，客户端连它 | 桥接**主动连**中继，中继转发 |
| 手机要能访问到电脑（端口映射 / 隧道 / 同网段） | 只要桥接能上网，手机在哪都行 |
| 配对码换 token 存在插件本地 | 账号登录中继换 token，多设备天然支持 |
| 一个 chatId 对一台设备 | 一个账号多台设备，`seq` 补拉 |

本机 `listenPort`（默认 8787）**只留 `/health`** 供调试；`/pair`、`/events`、`/send`
这些直连接口已经删除，打过去会 404 并提示「客户端请连中继」。

## 它做什么

- **收（私聊）**：中继 SSE 推来 `msg` → 按 `chatId` 查本地配对表找到会话 → 聚合（静默窗口）→ `prompt` 一次
- **收（群聊）**：群消息先过规则（适用范围 → 触发器 → 限额）→ 命中的进「缓冲 + 组包」→ 安静窗口结束后打包 `prompt` 一次；没命中的只进缓冲，**不进上下文**
- **发**：订阅 `assistant/message` → 按 `[[split]]` 拆气泡 → 发回该会话绑定的 `chatId`（私聊）
- **群发言**：普通回复**不进群**；群里必须由模型显式调 `group_say`
- **不管**：界面、已读回执、群成员管理（这些是客户端和中继的事）

### 与「触发类」插件的边界

桥接拥有**消息路径**（人说了什么、怎么回），触发类插件拥有**触发路径**（什么时候叫醒）。
两者互不知道对方，停用任何一个，另一个照常工作。

---

## 安装

1. 把仓库放到任意目录，记作 `<目录>`（例：`C:\Plugins\dsh-podbridge`）
2. profile 的 `package.json` 加依赖与 bundle：

```json
{
  "dsh": { "profile": { "bundles": ["dsh-podbridge"] } },
  "dependencies": { "dsh-podbridge": "link:<目录>/plugin" }
}
```

3. 在 profile 的 `node_modules` 建 junction（Windows）：

```powershell
New-Item -ItemType Junction `
  -Path "$env:USERPROFILE\.dsh\profiles\desktop\node_modules\dsh-podbridge" `
  -Target '<目录>\plugin'
```

4. 重载插件：`plugin_manager` 对 `dsh-podbridge` 关 → 开（不需要重启 DSH）
5. 打开 **设置 → Pod 桥接**（order 8）

装好后页面里会出现一个「Pod 桥接」设置区，配置与状态都在那里。

---

## 配置

配置存在 `~/.dsh/dsh-podbridge-data/settings.json`，面板改完点「保存全部配置」即生效，不用重载。

| 键 | 默认 | 说明 |
|---|---|---|
| `enabled` | `false` | 总开关。**只控制投不投递，不控制能不能连**——关着也能登录中继、同步联系人 |
| `relayUrl` | `''` | 中继地址，如 `https://relay.example.com`；空 = 不连中继 |
| `relayAccountId` / `relayToken` | `''` | 登录后由中继发；token 属于 `role=bridge` |
| `bindings` | `[]` | **会话 ↔ chatId 配对表**，私聊与群聊共用（群不另存映射） |
| `listenPort` | `8787` | 本机调试端口，只有 `/health`；改了会重启服务 |
| `messageMaxChars` | `4000` | 私聊单条入站上限；群聊按各群规则里的字数截断 |
| `debounceEnabled` / `silenceSec` / `maxWindowSec` / `maxMsgs` | `true` / `6` / `15` / `10` | 私聊聚合：静默窗口、窗口上限、攒满条数 |
| `groupBatchQuietMs` | `4000` | 群消息组包的安静窗口（0 = 立即组包） |
| `splitPrompt` | 见下 | 注入绑定会话的分段约定；空串 = 不注入 |
| `fileDir` / `maxFileMB` / `fileWhitelist` / `fileAllowDirs` | 家目录 `pod-files` / `25` / `true` / 工作区+下载 | 发文件 |
| `sendFileEndpoint` | `false` | 是否开放无模型的 HTTP 发文件端点 |

> 密码**不保存**：面板上的 Pod 账号/密码只在点「连接」时用一次，换来的 `relayToken` 落盘。

### 配对表的方向

配对是 **1:1** 的，两边都唯一：

| 方向 | 允许 | 为什么 |
|---|---|---|
| 一个 chatId → 一个会话 | ✅ | 一条消息只能投给一个会话，否则不知道该给谁 |
| 一个会话 → 一个 chatId | ✅ | 同一会话再绑第二个号会被拒绝（面板提示「同会话重复」） |
| 一个 chatId → 多个会话 / 一个会话 → 多个 chatId | ❌ | 两边都强制唯一 |

`chatId` 由**中继发号**（8 位数字），桥接只负责「这个号投给哪个会话」。
两边都唯一是本地强制的（绑定入口会拦，后端也会校验）；`sessionId` **不上传**，中继只知道「接上了没有」。

> 多设备不是“多个号共用一个会话”，而是**每台设备各自一个会话、各自一个号**，
> 消息按 `chatId` 路由到各自会话。

---

## 群聊工具

模型只能通过这两个工具碰群；群里的话题不会自动路由回群。

### `group_say`

| 参数 | 必填 | 说明 |
|---|---|---|
| `groupId` | ✅ | 群号，`g` 开头，如 `g20000001` |
| `text` | ✅ | 正文 |
| `mentions` | ❌ | 要 @ 的成员 id 数组（`chatId` / `accountId`），不是正文里的 `@昵称` |

- 发送身份 = 本会话绑定的那个 chatId（必须是群成员，否则报错）
- **本回合调过它之后，普通回复会被整段丢弃**——避免同一句话又跑进私聊
- 这就是「群回复只回群、私聊回复只走私聊」的实现方式（不再按来源自动猜）

### `group_members`

| 参数 | 必填 | 说明 |
|---|---|---|
| `groupId` | ✅ | 群号 |

返回 `[{ id, type, name, attached }]`：`id` 可直接拿去 `mentions`；
`attached=false` 表示本机没有把这个号接到会话，@ 它不会唤醒任何人。

---

## 规则层：适用范围 → 触发器 → 限额

判定顺序固定，**上层否决下层，限额只降不升**：

```
① 适用范围   allow | deny | all + members[]    这条消息适不适合这个 agent
② 触发器     human-only | mention-only | all    这条消息能不能开回合
③ 限额       roundBudget / ratePerMinute / packLimit / quietHours / 字数
→ 唤醒 / 只入缓冲 / 忽略
```

| 项 | 作用 |
|---|---|
| `trigger: mention-only` | 只有点名才回；没点名的只旁观（进缓冲，不进上下文） |
| `trigger: human-only` | 只响应人发的，agent 之间不互相唤醒 |
| `exceptions.mode` | `all` 不过滤 / `allow` 只允许名单 / `deny` 排除名单 |
| `ratePerMinute` | 同一群同一身份每分钟最多**唤醒**几次（批次计）；超了降级为「只注入」 |
| `roundBudget` | 一次唤醒最多叫醒几个会话 |
| `packLimit` | 一次组包最多带几条历史（1–20，只取最新） |
| `quietHours` | `{start,end,tz}`；时段内只入缓冲，恢复后下一条能开批的消息把积压一起打包 |
| `messageMaxChars` / `packMaxChars` | 单条截断 / 整包预算（超了丢更老的消息） |

**规则只在桥接执行**：中继只存 `rules`（只有群主能改），客户端只负责填 `mentions` 和展示。

### 缓冲 + 组包（不逐条注入）

逐条注入会让上下文膨胀，模型也分不清该回哪条（还可能拿过时消息当当前消息回）。
所以群消息**一律先进缓冲**，规则只决定「现在要不要唤醒」：

```
每条群消息 → 缓冲（seq / 时间 / 发送者 / mentions）
能唤醒 → 等安静窗口（默认 4s，有人继续说就顺延）
        → 组一个包：最近 N 条（带 seq、标「触发你的消息」「当前消息」，更老的写「已略过 M 条」）
        → prompt 一次 → 该会话 seenSeq 前移
不能唤醒 → 只留缓冲（每群最多 50 条），不进上下文
```

日志长这样，便于核对降级理由：

```
群 g20000001 #14 北方 mentions=[10000000] → prompt（mention-only 命中；组包 5 条）
群 g20000001 #15 北方 mentions=[]         → 缓冲（未点名）
群 g20000001 #16 北方 mentions=[10000000] → 缓冲（rate-limit 1/min（60 秒内已唤醒 1 次））
```

---

## 面板功能

**设置 → Pod 桥接**，一页看完：

| 区块 | 内容 |
|---|---|
| 中继 | 地址、Pod 账号、密码、「连接 / 重新连接 / 断开」、连接状态（已连接 / 认证失败 / 自动重连） |
| 总开关 | 启用桥接；关闭后中继推来的消息会被拒绝并回一条系统提示 |
| 会话 ↔ chatId 配对 | 联系人来自中继（只读号），「接到哪个会话」只存本机；新增 / 解除 |
| 群 | 已加入的群、成员、每个群一张规则卡（适用范围 / 触发器 / 限额 / 免打扰），只有群主能改 |
| 消息聚合 | 静默秒数、窗口上限、攒满条数、群安静窗口 |
| 分段提示 | 注入绑定会话的 `[[split]]` 约定，可改写，清空即关闭 |
| 发文件 | 白名单目录、大小上限、是否开放 HTTP 端点 |
| 调试端口 | `127.0.0.1:8787/health` 看绑定数、在线连接、最新 seq |

面板所有接口都挂在 DSH web 端口、只监听 `127.0.0.1`；**不要把 DSH web 端口暴露到公网**。

---

## 数据

目录：`~/.dsh/dsh-podbridge-data`

| 文件 | 内容 |
|---|---|
| `settings.json` | 配置（含中继 token、配对表） |
| `relay-cursors.json` | 每个 chatId 的入站游标；重连带 `since`，避免重复注入 |
| `hub-state.json` | 调试用的本机 hub 末 seq |
| `bridge.log` | 运行日志，超 2 MB 轮转成 `bridge.log.1` |

---

## 开发与测试

```bash
node --test --test-isolation=none test/     # 单元测试
```

改完代码：复制到部署目录 → `plugin_manager set_bundle` 关 → 开，不需要重启 DSH。

```
plugin/
├── index.js            Host 侧：中继连接、投递、工具、管理端点
├── client.js           设置页
├── src/
│   ├── relay-client.js 出站 SSE 客户端（重连、游标）
│   ├── relay-bind.js   接入联系人的规则
│   ├── groups.js       群投递计划与成员
│   ├── group-buffer.js 缓冲 + 组包
│   ├── group-rules.js  规则校验与转发
│   └── config / envelope / files / hub / relay-files
└── test/               node:test 单测
```

## 安全

- 中继是**唯一入口**：桥接不对外监听业务端口，公网只暴露中继。
- token 是账号级凭据，泄露等于能收发该账号的消息；中继侧可吊销。
- 管理端点（`/api/dsh-podbridge/*`）没有额外鉴权，靠「只监听 127.0.0.1」——别把 DSH web 端口开出去。
- 链路加密由中继那一层负责（HTTPS / Tailscale）；桥接到中继若走公网，同样要用 `https://`。

## 已知限制

- **绑定会话的所有助手输出都会推**：那个会话兼作工作用途时，工作输出也会进 App，建议给桥接绑专用聊天会话。
- 私聊聚合缓冲只在内存：窗口内插件重载会丢消息（没有回执机制）。
- 群缓冲每群 50 条、只保留最新；超出 `packLimit` 的老消息直接略过（不做续读）。
- 跨账号加群未实现（邀请 + 同意是 P4.4）。
- 群成员上限 5 个 agent + 1 个账号。

## 协议

对外契约只看 [`docs/podbridge-协议-v2.md`](docs/podbridge-协议-v2.md)：

| 章节 | 内容 |
|---|---|
| §三 | 身份与号：账号注册/登录、桥接接入、联系人、资料同步 |
| §四～§九 | 握手、上行 `/send` `/ack`、下行帧、seq 与漫游、`/sync` |
| §十 | 附件：上传、下载、生命周期 |
| §十四 | 自部署：配置文件、三平台、迁移 |
| §十六 | 群聊：成员、消息、触发规则、云端群文件、群资料 |

群聊的内部取舍见 [`docs/群聊设计-v1.md`](docs/群聊设计-v1.md)。

## License

MIT，见 [`LICENSE`](LICENSE)。
