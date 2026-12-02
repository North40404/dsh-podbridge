# dsh-podbridge（插件包）

DSH 插件本体。把 Pod 中继上的消息投进一个 DSH 会话，把会话的回复推回中继。

> 完整说明（架构、规则层、群聊工具、面板）见仓库根 [`README.md`](../README.md)。
> 本文只讲「这个包怎么装、装完有哪些东西」。

## 它是什么

- **出站桥接**：主动连中继（SSE 下行 + `POST /send` 上行），不监听业务端口
- 本机 `8787` 只留调试用的 `/health`
- 无第三方依赖，Node 侧纯 ESM

## 安装

profile 的 `package.json`：

```json
{
  "dsh": { "profile": { "bundles": ["dsh-podbridge"] } },
  "dependencies": { "dsh-podbridge": "link:<目录>/plugin" }
}
```

再在 profile 的 `node_modules` 里建 junction 指向 `<目录>/plugin`，然后
`plugin_manager` 关 → 开。设置页出现在 **设置 → Pod 桥接**（order 8）。

## 包内文件

```
index.js            Host 侧：中继连接、投递、工具、管理端点、调试服务
client.js           设置页（web 平台）
cordis.patch.yml    bundle patch（只插入一行插件）
src/                relay-client / relay-bind / groups / group-buffer / group-rules /
                    config / envelope / files / hub / relay-files
locale/             en.json / zh.json
test/               node:test 单测
```

## 配置

配置由插件自管（`~/.dsh/dsh-podbridge-data/settings.json`），不用 schemastery——
本地 `link:` 安装解析不到该依赖。

| 键 | 默认 | 说明 |
|---|---|---|
| `enabled` | `false` | 总开关，只管投不投递 |
| `relayUrl` | `''` | 中继地址（`https://…`）；空 = 不连 |
| `relayAccountId` / `relayToken` | `''` | 登录中继后由中继签发 |
| `bindings` | `[]` | 会话 ↔ chatId 配对（私聊、群共用） |
| `listenPort` | `8787` | 本机调试端口，只有 `/health` |
| `groupBatchQuietMs` | `4000` | 群消息组包安静窗口 |
| `messageMaxChars` | `4000` | 私聊单条入站上限 |
| `debounceEnabled` / `silenceSec` / `maxWindowSec` / `maxMsgs` | `true` / `6` / `15` / `10` | 私聊聚合 |
| `splitPrompt` | 见代码 | `[[split]]` 分段约定，注入绑定会话 |
| `fileDir` / `maxFileMB` / `fileWhitelist` / `fileAllowDirs` | — | 发文件 |
| `sendFileEndpoint` | `false` | 开放无模型的 HTTP 发文件端点 |

## 工具

| 工具 | 用途 |
|---|---|
| `pod_send_file` | 把白名单内的本地文件发给 App（模型主动调） |
| `group_say` | 往群里发言（群里唯一的出口） |
| `group_members` | 列群成员，`attached` 表示本机是否接入了会话 |

## 管理端点

挂在 DSH 的 web 端口（**不是** 8787），只监听 `127.0.0.1`：

| 方法 | 路径 | 说明 |
|---|---|---|
| GET/POST | `/api/dsh-podbridge/config` | 读写配置 |
| POST | `/api/dsh-podbridge/relay-login` / `relay-logout` | 登录 / 断开中继 |
| GET | `/api/dsh-podbridge/sessions` | 会话列表 |
| POST | `/api/dsh-podbridge/bind` / `unbind` | 会话 ↔ chatId |
| POST | `/api/dsh-podbridge/group-rules` | 代填中继的群规则 |
| POST | `/api/dsh-podbridge/send-file` | 发文件（默认关闭） |

## 数据

`~/.dsh/dsh-podbridge-data`：`settings.json`、`relay-cursors.json`、
`hub-state.json`、`bridge.log`（超 2 MB 轮转）。

## 测试

```bash
node --test --test-isolation=none test/
```

## License

MIT。
