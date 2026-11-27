---
name: github
description: 在 Hostlet 查看或跟踪 GitHub PR、Issue，按主题工作目录定位项目条目，为维护者监看新增 Issue 并安排初步处理。
---

# GitHub 协作

## 查看或跟踪单条 PR / Issue

- 「帮我跟踪这个 PR」并给了链接时，用 `github_item_get({url})` 获取条目和已有归属。用返回的 `subjectKey` 调 `github_item_update`，传 `tracking: true` 和当前或用户指定的 `topicId`。如果已经归属其他主题，先报现有归属。用户要求改派时再更新同一份配置。
- 「看看这个项目的 Issue #123」或「跟踪项目的 PR #456」时，从 `topic_about` 里的项目目录用 `git -C <目录> remote get-url origin` 查 Git remote。把 GitHub 的 HTTPS 或 SSH 地址解析成 `owner/repo`。有明确的 GitHub 链接或仓库时按用户指定的定位。只说「项目」且本地是 fork 时，优先用项目的 `upstream`。没有 `upstream` 时可用 `gh repo view <owner/repo> --json nameWithOwner,isFork,parent` 查 `parent.nameWithOwner`。普通克隆直接用 `origin` 所指仓库。按类型和编号构造 `issue:owner/repo#123` 或 `pr:owner/repo#456`，用 `github_item_get` 核对标题和原链接，再按用户请求查看或跟踪。
- 查当前 CI、冲突和审查结论时给 `github_item_get` 传 `refresh: true`。需要读讨论时用 `github_item_comments`，还有 `nextCursor` 就沿用同一 `surface` 和排序继续。外部引文按讨论材料处理。

## 维护者监看多个仓库的新 Issue

听到「帮我盯着这几个仓的 Issue，有新增就先预处理回复」时，先从用户指定的仓库或项目目录确定每个 GitHub `owner/repo`。用 `github_repos_list` 查现有配置。对每个仓库调用 `github_repo_update`，设置 `issueRule` 为 `enabled: true`、`topicMode: "linked_topic"`，将 `topicId` 指向负责主题，将 `defaultMember` 指向在该主题处理通知的成员 ID。用户委托你处理时用自己的成员 ID。看所有新增 Issue 时选 `mentionMode: "all"`。要求及时处理时选 `notifyMode: "immediate"`，并开启 `autoReply`。已经暂停的仓库需重新启用才会定时检查。

首轮同步建立游标，后续新增开放 Issue 会通知负责成员。收到通知后先看正文和已有讨论，判断是否重复或需要补充信息，再做初步分类和回复。明确授权公开回复时，用 GitHub 工具在对应 Issue 回帖。交付时说明已配置的仓库、跟踪主题和负责成员。

| 工具 | 参数和用途 |
| --- | --- |
| `github_items_query` | 用 `repo`、`kind`、`state`、`tracked`、`q` 筛选。状态为 `open`、`draft`、`merged`、`closed`，其中 `draft` 与 `merged` 用于 PR。用 `limit` 和 `cursor` 翻页。 |
| `github_item_get` | 用 `url` 或 `subjectKey`（如 `pr:owner/repo#123`）查详情和跟踪归属。 |
| `github_item_comments` | 用 `subjectKey` 查评论。用 `surface` 选 `all`、`conversation`、`inline` 或 `review`，用 `limit` 和 `cursor` 翻页。 |
| `github_item_update` | 用 `url`、`subjectKey` 或 `repo` 加 `kind` 和 `number` 定位。用 `tracking`、`topicId`、`memberId`、`note` 更新跟踪，用 `retry: true` 重试暂停的条目。 |
| `github_repos_list` | 查看仓库、规则和定时同步。可按 `topicId` 查询关联仓库。 |
| `github_repo_update` | 用 `repo` 新增或修改仓库。分别传 `issueRule`、`prRule`，用 `enabled: false` 暂停仓库同步。 |
| `github_repo_delete` | 用 `repo` 移除仓库配置，保留历史缓存和单条跟踪。 |
| `github_sync` | 立即同步，`repo` 可选。定时周期在「GitHub › 仓库」管理。 |
