# Devin 适配器（`adapter-devin`）

通过 `devin acp` 将 Devin CLI 接入 Hostlet。

- 工具前的说明和被追加输入替代的草稿保存在回合轨迹。最后一段答复进入频道，分块返回的代码与 Markdown 保持原样。
- 轨迹步骤用 Devin 上报的工具名作标题（如 `exec`、`mcp__hostlet__post_message`、`run_subagent`），不用它的整句描述。
- 回合元信息显示 Devin 最近确认的模型。配置与实际不同时，回复旁会同时标出两者。
- 支持运行中追加输入（`append`）与原生 `.agents/skills` 发现。
- 按目录列举并接管终端里已有的 Devin 会话（筛选空会话、识别进程锁与 PID）；
- 托管账号目录隔离（`XDG_DATA_HOME` / `XDG_CACHE_HOME`）与实时额度查询；
- 结构化账号/服务商异常分类与私有 token 计数补充（标准 `0` 优先）。
- 模型限流、额度用尽和服务不可用都按 Devin 给出的原文显示为回合失败，由宿主的成员健康通知统一处理；插件不自行分类，也不自动等待重试。

## 安装

无需额外 npm 依赖。在 Hostlet 控制台打开「**能力扩展 → 从目录安装**」，选中本目录即可；或打包后上传 `.tgz`。本机需已安装并登录 `devin` CLI（或在「密钥 / 账号」中新建托管账号登录）。

正文分段和模型确认使用宿主的公共 ACP 驱动，升级时需要配套更新宿主与插件。

`0.1.0-alpha.5` 起要求宿主支持客户端账号的 `ClientAccount.methods` 契约。升级既有账号时，先停止宿主并备份数据目录，再用配套宿主源码中的 `node scripts/convert-account-methods.mjs <宿主数据目录>` 离线转换账号记录。Devin 的方式 ID 为 `login`；账号目录、凭据、会话与成员绑定不变。宿主和插件须在同一维护窗口切换，不要混用旧宿主或旧插件。

宿主可能复用额度接口的近期结果；用 `GET /api/adapters/devin/quota?fresh=true` 跳过宿主缓存，触发插件查询上游。遇到网络中断、超时、限流或服务端错误时，最多回用同一服务地址和凭据五分钟内的有效窗口。`cachedAt` 是上次成功采样的 Unix 毫秒时间。登录失效、窗口已重置或样本过期时，接口返回当前查询错误。

## 验证

```sh
cd ../../hostlet && npm run build
cd ../hostlet-plugins/adapter-devin
npm run typecheck && npm test
```
