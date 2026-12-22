# @hostlet-plugins/github

Hostlet 独立外部插件：轻量化 GitHub 仓库看板与单归属 PR / Issue Tracking（零第三方运行时依赖，基于 Node 24 `node:sqlite` + 原生 `fetch` + Hostlet 原生 PDL 与 `schedule`）。

## 核心结构

- **两层视图（看板 / 仓库）**：看板默认显示当前主题关联的开放条目，点筛选标签的「×」可放宽范围。列表按 GitHub 主状态分组，每页 20 条，显示作者和评论数。点进详情按需获取 CI、冲突与审查状态。仓库页用于添加仓库和设置拉取周期。
- **登记 PR / Issue**：粘贴完整 GitHub 链接并继续，打开条目详情和与编辑共用的跟踪表单。可单独跟踪尚未添加到仓库页的条目。
- 从看板或 `github.issue_create` 使用当前 GitHub 凭据新建 Issue，默认跟踪到当前主题。开放条目在合并或关闭时自动收尾（Issue 留两分钟宽限期带上补充评论再注销）；对已合并或已关闭的 PR / Issue 再次登记跟踪后，因初始基线已处于终态不会自动注销，持续按游标接收后续评论与审查动态直至手动取消。
- **每条 PR / Issue 唯一 Tracking 归属**：数据库主键约束唯一的主题、负责成员和备注。看板可直接打开跟踪主题，完整讨论可在 GitHub 或用评论工具分页阅读。
- **Maintainer 级仓库扩展配置**：
  - 独立启禁「Issue 通知」与「PR 通知」，分别配置关联主题或新建主题、默认负责成员、触发范围与通知策略。
  - 仓库级 Ignore 规则（黑/白名单、Bot 忽略与放行、自身回声、正文正则），过滤只作用于通知不阻断游标。默认开启的自身回声过滤（全局 `defaultIgnoreSelf` / 仓库 `ignoreSelf`）同时静默过滤本人向跟踪 PR 推送的新提交，他人推送以及 CI、合并冲突和合并/关闭通知仍正常送达。
- 「仓库」页通过 Hostlet 原生定时任务分别管理仓库扫描和已跟踪条目轮询。新安装时仓库扫描默认每 30 分钟运行，供看板刷新和发现新 PR / Issue。跟踪轮询默认每 5 分钟检查已跟踪条目的评论、评审、CI 和状态。覆盖安装时仓库扫描沿用原任务的周期和启停。
- 成员通过 `host_apis / host_api_info / host_invoke` 查看、创建、跟踪和同步 GitHub 条目。发布 Issue / PR 走宿主审批，列表和评论支持分页与 64 KB 预算；`session.init` 常驻引导仅在当前主题启用 `plugin:github` 且 `hostlet` 工具组中的 `host_invoke` 实际可用时注入。

## 开发与验证

```bash
npm run typecheck
npm test
```

### 宿主要求

需要支持 `ctx.when` 的 Hostlet。定时扫描和跟踪轮询随日程服务启停，控制台由清单挂载。素材服务缺席时仍能查看仓库与跟踪记录。 Dex (@codex)
