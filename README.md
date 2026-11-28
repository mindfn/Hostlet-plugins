# Hostlet 飞书 / Lark 连接器

把指定飞书会话连到现有 Hostlet 主题。会话在宿主里有自己的成员身份，可被点名。公开正文会发送给绑定该主题的每个飞书会话，群聊读者是该群的全体参与者。

## 安装和接入

使用支持插件成员与 `kind: operation` 配置字段的 Hostlet（`650e484` 起）和 Node 24，安装离线包。

**扫码创建应用并绑定单聊**

1. 打开要接入的主题，在工作台「＋ → 飞书 / Lark」点「扫码绑定此主题」。也可直接到「插件 → 飞书 / Lark → 生成二维码」，在弹窗里选择接入的主题。
2. 用飞书或 Lark 扫码，在手机上确认创建应用。设置页会显示已绑定的主题。此时向机器人发一条私聊即可在主题中收到；也可先在主题中点名飞书单聊成员向手机发消息。
3. 授权后使用官方 SDK 长连接。应用 ID、Secret 和扫码人绑定保存在宿主密钥区。刷新设置页可继续当前扫码。授权完成前若插件重载，需重新生成二维码。完成的绑定可跨重载和宿主重启使用。
4. 「断开连接」会清除当前应用的凭据与扫码单聊绑定，所有会话停止收发，手填会话表保留。

**接入已有应用或群聊**

1. 在飞书开放平台启用机器人，订阅 `im.message.receive_v1`，启用收取单聊 / 群内点名消息以及以应用身份发送消息的权限，发布应用版本。
2. 本机默认使用官方 SDK 长连接。选择 Webhook 时，填写 Verification Token，将 HTTPS 的 `/feishu/events` 代理到插件自己的回环监听地址（默认 `127.0.0.1:4637/feishu/events`）。如配置了 Encrypt Key，同时填写相同密钥。反向代理需保留原始请求体和 `X-Lark-*` 头。 [官方事件验证](https://open.feishu.cn/document/server-docs/event-subscription-guide/event-subscription-configure-/encrypt-key-encryption-configuration-case)
3. 每条绑定填写一个 `oc_…` 会话编号、一个现有 `top_…` 主题编号及会话成员姓名。可选填接收入站的成员编号，留空取主题默认成员。限定了成员名单的主题需要纳入该飞书会话成员。在宿主成员页可改显示名和 @ 名。
4. 私聊发一条文字，群内先点名机器人。用 Hostlet 输入框点名对应飞书成员，再在飞书用「回复」引用收到的消息，可回到原主题原楼。引用连接前的旧群消息提问时，问题会成为主题里的新消息。已知的跨会话、旧主题或已撤回来源仍按原范围处理。飞书文本和富文本传入可读内容，图片、文件和语音显示类型说明。

成员通过 `host_apis` → `host_api_info` → `host_invoke` 查询 `feishu.status`。该操作返回连接状态、本主题的绑定和计数。机主可从 `GET /api/plugins/feishu/status` 查看所有绑定。发送失败时保留平台状态码和失败数。凭据保存在宿主管理的密钥区，消息对应与待发送记录位于 `data/feishu/messages.sqlite`。

## 构建离线包

把 `hostlet` 源码和本仓库并列放置，先在 Hostlet 执行 `npm ci && npm run build` 生成 SDK 类型，再在本仓库执行 `npm ci`、`npm run typecheck`、`npm test`、`npm pack`。安装包自带长连接依赖。安装和覆盖升级均使用该归档。

用 `npm run test:acceptance -- <新包.tgz> 4517 4518 [旧包.tgz]` 复验扫码授权和两个回环端口上的完整收发。传入旧包时同时验证覆盖升级后仍可引用在途消息。

事件类型映射及群内点名语义参照 MIT 许可的 clowder-ai-plugins `packages/connector-feishu`。 [上游实现](https://github.com/zts212653/clowder-ai-plugins/tree/52e8f631/packages/connector-feishu) · [官方长连接 SDK](https://github.com/larksuite/node-sdk)
