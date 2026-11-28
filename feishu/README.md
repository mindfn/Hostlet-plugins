# Hostlet 飞书 / Lark 连接器

每个飞书或 Lark 会话在 Hostlet 有一个可点名的成员身份，同一时刻接入一个当前主题。主题的公开发言会送到当前接入它的各个会话，群聊消息对该群全体参与者可见。

## 安装和接入

使用 Node 24，在 Hostlet 插件管理中安装离线包。设置表单需要支持配置操作的可选主题和会话选择。

**扫码创建应用并绑定单聊**

1. 打开「插件管理 → 飞书 / Lark」，在「扫码绑定单聊」里点「生成二维码」。可以选一个初始主题，也可以留空。
2. 用飞书或 Lark 扫码，在手机上确认创建应用。在「当前主题」中查看或切换会话所接的主题。选好主题后，给机器人发一条私聊即可在主题里收到，也可先在主题中点名飞书单聊成员向手机发消息。
3. 授权后使用官方 SDK 长连接。应用 ID、Secret 和扫码人绑定保存在宿主密钥区。刷新设置页可继续当前扫码。授权完成前若插件重载，需重新生成二维码。完成的绑定可跨重载和宿主重启使用。
4. 「断开连接」会清除当前应用的凭据与扫码单聊绑定，所有会话停止收发，手填会话表保留。

**在单聊里选择主题**

| 命令 | 用法 |
|---|---|
| `/where` | 查看当前主题的完整路径和编号。 |
| `/topics` | 查看该会话成员可用的最近主题，按活跃时间排列。 |
| `/use 2` 或 `/use top_…` | 按上次列表的序号或主题编号切换。 |
| `/new 标题` | 创建主题，将会话成员加入并切换过去。 |

命令和答复只在 IM 中出现。未选主题、主题已归档或删除、会话成员已被移出时，机器人会回复「当前主题不可用」并附上候选。切换会丢弃原主题尚未发出的回信，机器人会报告条数。未识别的斜杠命令作为普通来信处理。

群聊由机主在插件设置的会话绑定表中管理。群内点名机器人并发送 `/where` 可核对当前主题。覆盖升级时，原来的扫码单聊和手填会话各自沿用原主题，后续选择跨重启保留。

**接入已有应用或群聊**

1. 在飞书开放平台启用机器人，订阅 `im.message.receive_v1`，启用收取单聊 / 群内点名消息以及以应用身份发送消息的权限，发布应用版本。
2. 本机默认使用官方 SDK 长连接。选择 Webhook 时，填写 Verification Token，将 HTTPS 的 `/feishu/events` 代理到插件自己的回环监听地址（默认 `127.0.0.1:4637/feishu/events`）。如配置了 Encrypt Key，同时填写相同密钥。反向代理需保留原始请求体和 `X-Lark-*` 头。 [官方事件验证](https://open.feishu.cn/document/server-docs/event-subscription-guide/event-subscription-configure-/encrypt-key-encryption-configuration-case)
3. 每条绑定填写一个 `oc_…` 会话编号、一个现有 `top_…` 主题编号及会话成员姓名。可选填接收入站的成员编号，留空取主题默认成员。限定了成员名单的主题需要纳入该飞书会话成员。在宿主成员页可改显示名和 @ 名。
4. 私聊发一条文字，群内先点名机器人。用 Hostlet 输入框点名对应飞书成员，再在飞书用「回复」引用收到的消息，可回到原主题原楼。引用连接前的旧群消息提问时，问题会成为主题里的新消息。已知的跨会话、旧主题或已撤回来源仍按原范围处理。飞书文本和富文本传入可读内容，图片、文件和语音显示类型说明。

成员通过 `host_apis` → `host_api_info` → `host_invoke` 查询 `feishu.status`。该操作返回连接状态、本主题的绑定和计数。机主可从 `GET /api/plugins/feishu/status` 查看所有绑定。发送失败时保留平台状态码和失败数。凭据保存在宿主管理的密钥区，消息对应与待发送记录位于 `data/feishu/messages.sqlite`。

## 构建离线包

把 `hostlet` 与 `hostlet-plugins` 两个仓库并列放置。先在 Hostlet 执行 `npm ci && npm run build` 生成 SDK 类型，再在统一仓库的 `feishu/` 目录执行 `npm ci`、`npm run typecheck`、`npm test`、`npm pack`。离线包包含共享路由模块和长连接依赖。

用 `npm run test:acceptance -- <新包.tgz> 4517 4518 [旧包.tgz]` 复验扫码授权和两个回环端口上的完整收发。传入旧包时同时验证覆盖升级后仍可引用在途消息。

事件类型映射及群内点名语义参照 MIT 许可的 clowder-ai-plugins `packages/connector-feishu`。 [上游实现](https://github.com/zts212653/clowder-ai-plugins/tree/52e8f631/packages/connector-feishu) · [官方长连接 SDK](https://github.com/larksuite/node-sdk)
