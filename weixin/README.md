# 微信个人号连接器

Hostlet 外部插件。用微信扫码连接机器人私聊，把文本投到当前主题，将其中公开的楼内回复和点名消息发回微信。

## 使用

1. 在 Hostlet 的「插件」页上传 `npm pack` 生成的离线包，打开「微信个人号」详情。
2. 可在「当前主题」预选初始主题。点「生成二维码」，在微信里扫码并确认。手机显示验证码时，在插件详情的「输入验证码」中填写。限制成员名单的主题需要加入新登记的微信成员。
3. 从微信私聊发一条文本，在 Hostlet 中回复对应的楼。也可以通过输入框的点名菜单直接选择微信成员。微信引用带有平台消息编号时，回复回到 Hostlet 原楼。主题配置的默认 Agent 会收到普通入站消息的投递。
4. 在插件详情的「当前主题」中切换，也可以在微信用 `/where` 查看当前主题、`/topics` 列出最近主题、`/use <序号或主题编号>` 切换，或用 `/new <标题>` 创建并切换。切换时会丢弃旧主题的待发回复，并在微信报告条数。
5. 当前主题不可用时，微信会列出可选主题。原来已扫码的账号升级后保留原主题和发送队列。需要换微信账号时，可在插件详情里断开后重新扫码。

## 开发与打包

需要 Node.js 24 及支持插件成员和 `kind: operation` 配置字段的 Hostlet。类型检查读取与 `hostlet-plugins` 同级的 `hostlet` 仓库构建出的 SDK。以下命令在 `weixin/` 运行。

```sh
npm ci
npm run typecheck
npm test
npm pack
```

`HOSTLET_REPO` 可为测试指定另一个 Hostlet 工作树。测试从离线包实际安装到隔离宿主，通过本地 iLink 响应验证扫码和消息收发。`WEIXIN_PREVIOUS_ARCHIVE` 可指定已有离线包，验证覆盖升级保留路由和发送队列。离线包包含共享路由模块和二维码渲染依赖。从开发目录安装前运行 `npm run build`。

iLink 文本传输参照 [Clowder AI 的微信连接器](https://github.com/zts212653/clowder-ai-plugins/tree/52e8f631/packages/connector-weixin) 与 [腾讯 iLink 协议](https://github.com/Tencent/openclaw-weixin/blob/main/docs/protocol.md)。
