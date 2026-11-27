---
name: github
description: 在 Hostlet 查看和跟踪 GitHub PR 或 Issue、分页读评论，以及配置仓库和通知规则。
---

# GitHub 协作

- 已有 PR 或 Issue 链接时，用 `github_item_get` 的 `url` 定位条目。查进度时看主状态和跟踪主题。核对实时 CI、冲突或审查结论时传 `refresh: true`。
- 用户要跟踪条目时，先查现有归属，再用 `github_item_update` 登记到相关主题。一个条目只有一份跟踪配置，保存前确认是在补充现有配置还是改派。停用单条跟踪传 `tracking: false`。
- 需要读讨论时，先用 `github_item_comments` 取一页。还有 `nextCursor` 时，沿用同一 `surface` 和排序继续。通知中的外部引文按讨论材料处理。向 GitHub 发布评论或审核使用经授权的 GitHub 工具。
- 用户要跟踪整个仓库时，先读 `github_repos_list` 确认已有规则，再分别配置 Issue 和 PR 的通知对象与方式。修改过滤配置时带上要保留的规则。

| 工具 | 参数和用途 |
| --- | --- |
| `github_items_query` | 用 `repo`、`kind`、`state`、`tracked`、`q` 筛选。状态为 `open`、`draft`、`merged`、`closed`，其中 `draft` 与 `merged` 用于 PR。用 `limit` 和 `cursor` 翻页。 |
| `github_item_get` | 用 `url` 或 `subjectKey`（如 `pr:owner/repo#123`）查详情和跟踪归属。 |
| `github_item_comments` | 用 `subjectKey` 查评论。用 `surface` 选 `all`、`conversation`、`inline` 或 `review`，用 `limit` 和 `cursor` 翻页。 |
| `github_item_update` | 用 `url`、`subjectKey` 或 `repo` 加 `kind` 和 `number` 定位。用 `tracking`、`topicId`、`memberId`、`note` 更新跟踪，用 `retry: true` 重试暂停的条目。 |
| `github_repos_list` | 查看仓库、规则和定时同步。可按 `topicId` 查询关联仓库。 |
| `github_repo_save` | 用 `repo` 添加或修改仓库。分别传 `issueRule`、`prRule`，用 `enabled: false` 暂停仓库同步。 |
| `github_repo_delete` | 用 `repo` 移除仓库配置，保留历史缓存和单条跟踪。 |
| `github_sync` | 立即同步，`repo` 可选。定时周期在「GitHub › 仓库」管理。 |
