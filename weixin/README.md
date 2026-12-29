# 微信个人号连接器

Hostlet 外部插件。用微信扫码连接机器人私聊，以机主身份向当前主题发送消息（`source: weixin`），并把微信发起的楼里的公开回复发回微信。

## 使用

1. 在 Hostlet 的「插件」页上传 `npm pack` 生成的离线包，打开「微信个人号」详情。
2. 点「生成二维码」，在微信里扫码并确认。手机显示验证码时，在插件详情的「输入验证码」中填写。
3. 在微信发 `/help` 看命令，发 `/topics` 浏览最近主题，或发 `/search 项目名` 按标题和路径搜索可用主题。搜索最多返回 10 条，按活跃时间排列。用 `/use <序号或主题编号>` 切换。也可以用 `/new <标题>` 新建主题，或在插件详情里切换主题。新主题沿用可接收的主题默认成员，当前主题不可用时可用全局默认成员。
4. 从微信私聊发文本，在 Hostlet 的对应楼里回复。「允许主动推送到微信」默认开启，当前主题主线中明确递给机主的公开消息会同步到微信。关闭后，微信发起的楼仍可接收回复。
5. **在手机上答复审批卡**。开启主动推送后，扫码绑定的微信私聊可收到当前主题的审批摘要。成员会签期间不推送，会签受阻需要机主裁决时再推。摘要显示发起人、事项、理由和目标，完整参数留在 Hostlet。

   回复「可以」或「不行」，提请成员可凭这句原话批准或拒绝。多个方案按提示选择，需要补填的内容请在 Hostlet 中填写。没带引用的回复指向本主题最近推送到该私聊的消息。若后来收到别的消息，请引用原审批摘要回复。切换主题后，首条推送送达前，普通来信没有默认引用。
6. 用 `/where` 核对当前主题，用 `/members` 查看该主题可点名的成员。在来信行首输入其中的 `@别名` 可指定接话人，普通来信按 Hostlet 的默认投递规则处理。当前主题不可用时会提示重新选题。切换成功后，回执只显示新主题。如果原主题还有待发回信，切换时会丢弃这些回信，并在回执中另写明原主题和条数。覆盖升级会沿用原账号和主题。

## 开发与打包

需要 Node.js 24，以及提供消息 `source`、SDK `mentions.parse` 和主题附件解析的 Hostlet。类型检查读取与 `hostlet-plugins` 同级的 `hostlet` 仓库构建出的 SDK。以下命令在 `weixin/` 运行。

```sh
npm ci
npm run typecheck
npm test
npm pack
```

`HOSTLET_REPO` 可为测试指定另一个 Hostlet 工作树。测试从离线包实际安装到隔离宿主，通过本地 iLink 响应验证扫码和消息收发。`WEIXIN_PREVIOUS_ARCHIVE` 可指定已有离线包，验证覆盖升级保留路由和发送队列。旧包使用旧版机主入口时，用 `WEIXIN_PREVIOUS_HOSTLET_REPO` 为它指定安装前的宿主代码。离线包包含共享路由模块和二维码渲染依赖。从开发目录安装前运行 `npm run build`。

iLink 文本传输参照 [Clowder AI 的微信连接器](https://github.com/zts212653/clowder-ai-plugins/tree/52e8f631/packages/connector-weixin) 与 [腾讯 iLink 协议](https://github.com/Tencent/openclaw-weixin/blob/main/docs/protocol.md)。

## 图标来源与许可

`icon.svg` 使用微信官方的手机客户端标志，内嵌原 JPEG 并以居中视口显示。微信品牌资源允许免费商用，使用时需注明来源，微信标志权利归腾讯。插件代码采用 MIT 许可。 [微信品牌指引](https://wechat.design/brand/main-brand/) · [原始图像](https://wechat.design/uploads/5ca33bb3ff72431bac92b4140b394185.jpg) · [品牌资源许可](https://wechat.design/tool/brand/)
