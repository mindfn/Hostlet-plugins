# hostlet-plugin-github

Hostlet 独立外部插件：轻量化 GitHub PR / Issue 跟踪与多仓库社区看板（零第三方运行时依赖，基于 Node 24 原生 `node:sqlite` + `fetch` + Hostlet 原生 PDL）。

## 核心能力

1. **PR / Issue Tracking**
   - 覆盖普通评论、行内代码审查评论（inline review comments，与普通评论双游标隔离）、Review 决定（含 `PENDING → SUBMITTED` 与 `DISMISSED`）、Review Thread 状态、HEAD 变更、CI 终态、合并冲突与终态自动退订。
   - **三层可配 Ignore 规则**（全局 / 仓库 / 订阅）：作者黑名单（优先）、作者白名单、Bot 忽略与特定 Bot 放行、自身回声过滤、正文正则/触发指令过滤、按事件类型过滤。采集游标无条件推进，过滤只在通知层生效。
   - 通知聚合与有界内联摘要：单次轮询多条事件合并为一条消息，直接展示清洗后的有界评论摘要（不再屏蔽正文逼 Agent 空转），并显式锁定收件 `targets` 防 `@` 路由劫持。
2. **多仓配置与社区看板**
   - 支持配置多个 `owner/repo`，绑定全局「GitHub」主题或指定项目主题，提供 PR / Issue 状态分组看板、筛选栏、双栏详情与一键开子主题/关联主题。
3. **真分页与稳定性**
   - 弃用 `gh api --paginate`，改用原生 `fetch` + `ETag` + 显式分页 + 超大线程首次基线尾页跳转（Link `rel="last"`）；看板评论流与 MCP 工具全链路游标分页与 64KB 字节预算。
   - 临时网络/限流自动指数退避（上限 15 分钟），永久错误（401/403/404）保留原游标暂停并支持一键恢复。

## 开发与校验

```bash
npm run typecheck
npm test
```
