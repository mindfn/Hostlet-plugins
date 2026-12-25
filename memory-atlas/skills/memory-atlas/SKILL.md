---
name: memory-atlas
description: 在 Hostlet 的认知图谱记忆中按意图检索消息、资料和笔记，按别名查人物与实体（附专属主题摘要与聚合笔记），核对命中有效性与出处，并维护实体别名与笔记层级。
---

# Atlas 认知图谱记忆

Hostlet 的长期记忆只有一套写入入口——**笔记（`notes`）**。偏好、规则、拍板决定、踩坑教训一律记成笔记（`memory_note` / `memory_update`）；Atlas 只提供认知混合检索、极简实体/别名目录、人物只读聚合视图、关系图谱与笔记消费统计。

## 怎么查与核对有效性

- **按意图检索**：不确定某件事是否发生过、手上没有明确证据时，调用 `memory_search`。默认 `mode: "atlas"` 融合 BM25、实体别名、语义向量（模型就绪时）与图谱扩展；可按需切 `semantic`、`entity`、`timeline`（传 `*` 按时间浏览最新文档）或 `lexical`。查已知编号或单主题内精确原话时，直接传编号给 `memory_get` 或在主题 `channel.jsonl` / `notes.jsonl` 中 `grep` 更快。
- **判断结果是否有效**：先看返回项的 `state`（`active` / `retired`）与时间戳；必要时调用 `memory_get` 读当前版本与原文，消息可传 `context: true` 看同楼上下文，笔记可传 `history: true` 看版本演变。引用结论时沿 `where.url` 或规范资源地址核对原件。
- **查人物、实体与别名**：
  - 找人、项目或旧名时，用 `atlas_entity` 的 `get` 按名称、别名或编号查询；只记得部分拼写时用 `list` 加 `query` 找候选，再按编号读取。记录已合并时沿 `canonical` 查看目标实体。
  - 查询 `person` 类型实体时，`atlas_entity(action: "get")` 除最近文档提及外，还会实时返回其**专属主题摘要**（`topicSummaries`）以及按别名聚合的有效笔记（`notes.global` / `notes.topic`）。为避免大量项目决策主题笔记冲刷上下文，MCP 默认只返回全局笔记（`notesScope: "global"`，同时附带 `notes.topic.total`）；确需查看主题笔记时显式传 `notesScope: "topic"` 或 `"all"`，翻页用 `notesLimit` / `notesOffset`（`limit` 仍只控制 `mentions`）。

## 复用或修正一条笔记

普通读取不改层级。需要评估笔记时，先用 `memory_get` 核对当前版本、出处和适用条件。综合检索里随消息附带的「主题摘要」是当前背景，引用原话请打开消息自身的出处。

1. 用 `host_invoke` 调 `memory_atlas.consumption`，传 `{ id }`。返回的 `counts.search`、`counts.get`、`counts.cite` 是命中、主动读取和明确引用的次数。次数只说明使用情况。
2. 实际复用并验证后，在公开结论里写明笔记编号和验证结果。有可核对出处且当前版本被明确引用时，Atlas 给出 `promote` 和对应的 `citedBy` 消息编号。读回引用，确认适用时才调同一操作，传 `{ id, action: 'promote', baseVersion, reason }`，在理由里写清验证依据。未标层级按观察处理，每次只从观察到经验，或从经验到准则。
3. `demote` 表示可以退回的层级。发现反例或适用条件改变时，传 `{ id, action: 'demote', baseVersion, reason }`，写清反例和出处。近期无人读取不构成反例。日常笔记由使用成员判断，改变机主明确决定须先请机主拍板。
4. 遇到 `conflict: true` 重新核对最新版本。写回后用 `memory_get` 加 `history: true` 核对标签和依据。修订正文或退役仍用 `memory_update`。

## 维护笔记与实体别名

1. **记偏好、规则、决定或教训**：直接使用宿主 `memory_note`（跨主题长期生效的偏好/原则记为全局笔记 `global: true`，并在标题、标签或正文里显式带上主体名，以便人物视图按别名聚合；主题内结论记在归属主题），修订或退役用 `memory_update`。
2. **维护实体与别名**：先查现有实体避免重复。补别名用 `atlas_entity` 的 `upsert` 并保留已有别名；合并同类型实体用 `merge`（`id` 指重复项，`targetId` 指规范项）；修订或退役前按 `id` 读取并将最新 `version` 传给 `baseVersion`，遇到 `conflict: true` 重新核对最新版本。
3. 写入后按编号读回核对版本、别名或合并结果。

若客户端只展示宿主通用工具，用 `host_api_info` 查看 `memory_atlas.atlas_entity` 或 `memory_atlas.consumption` 的参数，再用 `host_invoke` 执行。
