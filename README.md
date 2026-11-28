# 微信个人号连接器

Hostlet 外部插件。用微信扫码绑定一个主题，把机器人私聊文本投进该主题，将公开楼内回复和点名消息发回微信。

## 使用

1. 在 Hostlet 的「插件」页上传 `npm pack` 生成的离线包，打开「微信个人号」详情。
2. 点「生成二维码」并选择要绑定的主题，在微信里扫码并确认。手机显示验证码时，在插件详情的「输入验证码」中填写。限制成员名单的主题需要加入新登记的微信成员。
3. 从微信私聊发一条文本，在 Hostlet 中回复对应的楼。也可以通过输入框的点名菜单直接选择微信成员。微信引用带有平台消息编号时，回复回到 Hostlet 原楼。主题配置的默认 Agent 会收到普通入站消息的投递。
4. 在插件详情断开连接后，可重新选择账号或主题。插件仅转发公开文本。已接收的外发在启用后可继续投递。

## 开发与打包

需要 Node.js 24 及支持插件成员和 `kind: operation` 配置字段的 Hostlet。类型检查读取同级 `hostlet` 仓库构建出的 SDK。

```sh
npm ci
npm run typecheck
npm test
npm pack
```

`HOSTLET_REPO` 可为测试指定另一个 Hostlet 工作树。测试从离线包实际安装到隔离宿主，通过本地 iLink 响应验证扫码和消息收发。`WEIXIN_PREVIOUS_ARCHIVE` 可指定已有离线包，验证覆盖升级保留发送队列。离线包包含二维码渲染依赖。

iLink 文本传输参照 [Clowder AI 的微信连接器](https://github.com/zts212653/clowder-ai-plugins/tree/52e8f631/packages/connector-weixin) 与 [腾讯 iLink 协议](https://github.com/Tencent/openclaw-weixin/blob/main/docs/protocol.md)。
