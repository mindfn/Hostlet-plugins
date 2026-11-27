# 微信个人号连接器

Hostlet 外部插件。用微信扫码绑定一个主题，把机器人私聊文本投进该主题，将公开楼内回复和点名消息发回微信。

## 使用

1. 在 Hostlet 的「插件」页上传 `npm pack` 生成的离线包。安装后，到目标主题的工作台点「+ → 微信」。
2. 生成登录二维码，在微信里扫码并确认。若手机显示配对码，在工作台填写。限制成员名单的主题需要加入新登记的微信成员。
3. 从微信私聊发一条文本，在 Hostlet 中回复对应的楼。也可以通过输入框的点名菜单直接选择微信成员。微信引用带有平台消息编号时，回复回到 Hostlet 原楼。主题配置的默认 Agent 会收到普通入站消息的投递。
4. 更换账号或主题时，在工作台断开连接，再到目标主题扫码。插件仅转发公开文本。已接收的外发在启用后可继续投递。

## 开发与打包

需要 Node.js 24 及已支持插件提供成员的 Hostlet，最低实测提交为 `10b9f7c`。类型检查读取同级 `hostlet` 仓库构建出的 SDK。

```sh
npm ci
npm run typecheck
npm test
npm pack
```

`HOSTLET_REPO` 可为测试指定另一个 Hostlet 工作树。测试从离线包实际安装到隔离宿主，通过本地 iLink 响应验证扫码和消息收发。把 `WEIXIN_PREVIOUS_ARCHIVE` 指向 v0.1.0 离线包时，测试会先复现队首卡住，再验证覆盖升级后恢复外发。离线包包含二维码渲染依赖。

iLink 文本传输参照 [Clowder AI 的微信连接器](https://github.com/zts212653/clowder-ai-plugins/tree/52e8f631/packages/connector-weixin) 与 [腾讯 iLink 协议](https://github.com/Tencent/openclaw-weixin/blob/main/docs/protocol.md)。
