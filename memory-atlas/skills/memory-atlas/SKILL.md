---
name: memory-atlas
description: 在 Hostlet 的认知图谱记忆中按意图检索消息、资料和笔记，按别名找实体、按人物查画像、回放认知事件，并核对命中的有效性与出处。适用于不确定某件事是否发生过、寻找决定或偏好的出处，以及维护 Atlas 中的实体和事实。
---

# Atlas 认知图谱记忆

## 怎么查与核对有效性

- **按意图检索**：不确定某件事是否发生过、手上没有明确证据时，调用 `memory_search`。默认 `mode: "atlas"` 融合 BM25、实体别名、语义向量（模型就绪时）与图谱扩展；可按需切 `semantic`、`entity`、`timeline`（传 `*` 回放最新记录）或 `lexical`。查已知编号或单主题内精确原话时，直接传编号给 `memory_get` 或在主题 `channel.jsonl` / `notes.jsonl` 中 `grep` 更快。
- **判断结果是否有效**：先看返回项的 `state`（`active` / `retired`）与时间戳；必要时调用 `memory_get` 读当前版本与原文，消息可传 `context: true` 看同楼上下文，笔记可传 `history: true` 看版本演变。引用结论时沿 `where.url` 或规范资源地址核对原件。
- **查实体、画像与事件**：
  - 找项目、人或旧名时，用 `atlas_entity` 的 `get` 按名称、别名或编号查询；只记得部分拼写时用 `list` 加 `query` 找候选，再按编号读取。记录已合并时沿 `canonical` 查看目标实体。
  - 查偏好和约定时，用 `atlas_profile` 的 `list` 加 `subject`，可按 `dimension`（`taste` / `principle` / `fact` / `habit`）筛选。
  - 查何时拍板、纠错或完成里程碑时，用 `atlas_event` 的 `list` 按 `entity`、`who`、`kind`、`topicId` 或 `since` / `until` 收窄；按编号读取可加 `history: true` 追溯版本。

## 复用或修正一条笔记

普通读取不改层级。需要评估笔记时，先用 `memory_get` 核对当前版本、出处和适用条件。综合检索里随消息附带的「主题摘要」是当前背景，引用原话请打开消息自身的出处。

1. 用 `host_invoke` 调 `memory_atlas.consumption`，传 `{ id }`。返回的 `counts.search`、`counts.get`、`counts.cite` 是命中、主动读取和明确引用的次数。次数只说明使用情况。
2. 实际复用并验证后，在公开结论里写明笔记编号和验证结果。有可核对出处且当前版本被明确引用时，Atlas 给出 `promote` 和对应的 `citedBy` 消息编号。读回引用，确认适用时才调同一操作，传 `{ id, action: 'promote', baseVersion, reason }`，在理由里写清验证依据。未标层级按观察处理，每次只从观察到经验，或从经验到准则。
3. `demote` 表示可以退回的层级。发现反例或适用条件改变时，传 `{ id, action: 'demote', baseVersion, reason }`，写清反例和出处。近期无人读取不构成反例。日常笔记由使用成员判断，改变机主明确决定须先请机主拍板。
4. 遇到 `conflict: true` 重新核对最新版本。写回后用 `memory_get` 加 `history: true` 核对标签和依据。修订正文或退役仍用 `memory_update`。

## 登记和修订

1. 先查同一主体、事件或别名的现有记录，核对原话。画像用 `atlas_profile` 的 `add`，填 `subject`、`dimension`、`text`。事件用 `atlas_event` 的 `add`，填 `kind`、`title`、`summary`，有明确时间时填毫秒时间戳 `at`，关联已登记的实体可填 `entities`。
2. 给画像和事件填写 `source: { topicId, messageId }` 或 `source: { topicId, doc }`。例如其他楼拍板的事，填那条消息的主题与编号。文件出处可填同题原件的规范资源地址或搜索结果中的文件定位（可含章节和行号）。引用主题摘要请明确填 `summary.md`。未能和原件对应的旧出处留在「概览」的出处待核查列表。只有当前回合所回复的消息本身就是证据时，才使用工具从当前对话推导的出处。
3. 修订或退役前按 `id` 读记录，将最新 `version` 传给 `baseVersion`。返回 `conflict: true` 时核对返回的版本和出处，再决定该改哪些字段。补别名用 `atlas_entity` 的 `upsert` 并保留已有别名。合并同类型实体用 `merge`，用 `id` 指重复项，`targetId` 指规范项。
4. 写入后按记录编号读回版本、出处或合并结果。回报时带记录编号和可打开的原文地址。

若客户端只展示宿主通用工具，用 `host_api_info` 查看 `memory_atlas.atlas_entity`、`memory_atlas.atlas_profile` 或 `memory_atlas.atlas_event` 的参数，再用 `host_invoke` 执行。维护普通笔记用 `memory_note` / `memory_update`。
