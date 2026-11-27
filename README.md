# hostlet-plugin-github

Hostlet 独立外部插件：轻量化 GitHub 仓库看板与单归属 PR / Issue Tracking（零第三方运行时依赖，基于 Node 24 `node:sqlite` + 原生 `fetch` + Hostlet 原生 PDL 与 `schedule`）。

## 核心结构

- **两层视图（看板 / 仓库）**：看板用 Hostlet `labelSearch` 按主题范围、仓库、类型、状态与跟踪情况筛选。仓库页用于添加仓库和设置拉取周期。
- **登记 PR / Issue**：粘贴完整 GitHub 链接并继续，打开条目详情和与编辑共用的跟踪表单。可单独跟踪尚未添加到仓库页的条目。
- **每条 PR / Issue 唯一 Tracking 归属**：数据库主键级约束最多一处归属（Topic + 负责成员 + 备注），只读正文/评论与可编辑归属分离，看板直接跳转对应 Topic。
- **Maintainer 级仓库扩展配置**：
  - 独立启禁「Issue 通知」与「PR 通知」，分别配置关联主题或新建主题、默认负责成员、触发范围与通知策略。
  - 仓库级 Ignore 规则（黑/白名单、Bot 忽略与放行、自身回声、正文正则），过滤只作用于通知不阻断游标。
- **原生定时拉取**：注册到 Hostlet `schedule` 服务并在「仓库」页嵌入 `schedule.taskSettings` 统一管理全局拉取周期。
- **精简统一接口**：8 个正交工具（`github_items_query`、`github_item_get`、`github_item_comments`、`github_item_update`、`github_repos_list`、`github_repo_save`、`github_repo_delete`、`github_sync`），全链路真分页与 64KB 预算保护。

## 开发与验证

```bash
npm run typecheck
npm test
```
