# 微信个人号连接器

Hostlet 外部插件。用微信扫码连接机器人私聊，把文本投到当前主题，并把微信发起的楼里的公开回复发回微信。

## 使用

1. 在 Hostlet 的「插件」页上传 `npm pack` 生成的离线包，打开「微信个人号」详情。
2. 点「生成二维码」，在微信里扫码并确认。手机显示验证码时，在插件详情的「输入验证码」中填写。
3. 在微信发 `/help` 看命令，发 `/topics` 浏览最近主题，或发 `/search 项目名` 按标题和路径搜索可用主题。搜索最多返回 10 条，按活跃时间排列。用 `/use <序号或主题编号>` 切换。也可以用 `/new <标题>` 新建主题，或在插件详情里切换主题。新主题沿用可接收的主题默认成员，当前主题不可用时可用全局默认成员。限制成员名单的主题需要加入微信成员。
4. 从微信私聊发文本，在 Hostlet 的对应楼里回复。「允许成员主动 @ 推送到微信」默认开启，在当前主题行首点名 `@weixin` 可主动发送公开消息。关闭后，微信发起的楼仍可接收回复。
5. **在微信里批准审批卡**：扫码绑定的本人私聊就是机主本人的会话，插件注册该成员时声明为机主来源，无需另行登记。审批卡转到微信，机主直接回复「可以」等明确同意的话，提请成员即可凭这句原话结算，不必回控制台点卡；微信回复不带引用时，默认指向本主题里最近一次推送到这个私聊的消息：最近推送的是审批卡就是在答这张卡，是普通消息就不会结算任何卡；切换主题后还没推送过消息时，回复不指向任何消息。关闭「允许成员主动 @ 推送到微信」时卡片不会送到微信，也就不能这样批准。
6. 用 `/where` 核对当前主题，用 `/members` 查看该主题可点名的成员。在来信行首输入其中的 `@别名` 可指定接话人，普通来信按 Hostlet 的默认投递规则处理。当前主题不可用时会提示重新选题。切换成功后，回执只显示新主题。如果原主题还有待发回信，切换时会丢弃这些回信，并在回执中另写明原主题和条数。覆盖升级会沿用原账号和主题。

## 开发与打包

需要 Node.js 24，以及提供 SDK `mentions.parse`、插件成员 `needsHandling`、成员附件与 `messages.attachment` 解析的 Hostlet。类型检查读取与 `hostlet-plugins` 同级的 `hostlet` 仓库构建出的 SDK。以下命令在 `weixin/` 运行。

```sh
npm ci
npm run typecheck
npm test
npm pack
```

`HOSTLET_REPO` 可为测试指定另一个 Hostlet 工作树。测试从离线包实际安装到隔离宿主，通过本地 iLink 响应验证扫码和消息收发。`WEIXIN_PREVIOUS_ARCHIVE` 可指定已有离线包，验证覆盖升级保留路由和发送队列。离线包包含共享路由模块和二维码渲染依赖。从开发目录安装前运行 `npm run build`。

iLink 文本传输参照 [Clowder AI 的微信连接器](https://github.com/zts212653/clowder-ai-plugins/tree/52e8f631/packages/connector-weixin) 与 [腾讯 iLink 协议](https://github.com/Tencent/openclaw-weixin/blob/main/docs/protocol.md)。

## 图标来源与许可

`icon.svg` 使用微信官方的手机客户端标志，内嵌原 JPEG 并以居中视口显示。微信品牌资源允许免费商用，使用时需注明来源，微信标志权利归腾讯。插件代码采用 MIT 许可。 [微信品牌指引](https://wechat.design/brand/main-brand/) · [原始图像](https://wechat.design/uploads/5ca33bb3ff72431bac92b4140b394185.jpg) · [品牌资源许可](https://wechat.design/tool/brand/)
