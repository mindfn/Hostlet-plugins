# hostlet-plugin-github

Hostlet 独立外部插件：轻量化 GitHub 仓库看板与单归属 PR / Issue Tracking（零第三方运行时依赖，基于 Node 24 `node:sqlite` + 原生 `fetch` + Hostlet 原生 PDL 与 `schedule`）。

## 核心结构（v0.2.0）

- **两层视图（看板 / 仓库）**：完全复用 Hostlet `labelSearch` 与 `signals` 同源交互，支持当前 Topic 关联仓库快捷切换（`repo1 / repo2 / +`）。
- **每条 PR / Issue 唯一 Tracking 归属**：数据库主键级约束最多一处归属（Topic + 负责成员 + 备注），只读正文/评论与可编辑归属分离，看板直接跳转对应 Topic。
- **Maintainer 级仓库扩展配置**：
  - 独立启禁「Tracking 新增 Issue」与「Tracking 新增 PR」，分别配置路由方式（始终新建子主题 / 仓库关联主题）、默认路由成员、触发范围（全部通知 / 仅 `@` 自动回填当前账号）与通知策略（立即通知 / 延迟与累积聚合如 30 分钟或满 10 条合并推送以节约 Token）。
  - 仓库级 Ignore 规则（黑/白名单、Bot 忽略与放行、自身回声、正文正则），过滤只作用于通知不阻断游标。
- **原生定时拉取**：注册到 Hostlet `schedule` 服务并在「仓库」页嵌入 `schedule.taskSettings` 统一管理全局拉取周期。
- **精简统一接口**：8 个正交工具（`github_items_query`、`github_item_get`、`github_item_comments`、`github_item_update`、`github_repos_list`、`github_repo_save`、`github_repo_delete`、`github_sync`），全链路真分页与 64KB 预算保护。

## 开发与验证

```bash
npm run typecheck
npm test
```
