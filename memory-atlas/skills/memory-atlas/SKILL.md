---
name: memory-atlas
description: 在 Hostlet 的认知图谱记忆中按别名找实体、按人物查画像、回放认知事件，或基于原话登记与修订这些记录。适用于寻找一项决定或偏好的出处，以及维护 Atlas 中的实体和事实。
---

# Atlas 认知图谱

## 查询和核对

- 找项目、人或旧名时，用 `atlas_entity` 的 `get` 按名称、别名或编号查询。只记得部分拼写时用 `list` 加 `query` 找候选，再按编号读取。实体详情含规范名称、画像、近期事件和原文提及。记录已合并时沿 `canonical` 查看目标实体。
- 查偏好和约定时，用 `atlas_profile` 的 `list` 加 `subject`，可按 `dimension` 筛选。`taste` 是品味，`principle` 是原则，`fact` 是背景事实，`habit` 是习惯。
- 查何时拍板、纠错或完成里程碑时，用 `atlas_event` 的 `list` 按 `entity`、`who`、`kind`、`topicId` 或 `since` / `until` 收窄。按记录编号读取完整内容，按需加 `history: true` 追溯版本。
- 可用 `memory_search` 的 `entity` 模式从别名找相关记录，或用 `timeline` 模式回放。搜索结果和图谱提及给出证据坐标。用 `memory_get` 读回原文，引用其中的消息或文件地址。

## 登记和修订

1. 先查同一主体、事件或别名的现有记录，核对原话。画像用 `atlas_profile` 的 `add`，填 `subject`、`dimension`、`text`。事件用 `atlas_event` 的 `add`，填 `kind`、`title`、`summary`，有明确时间时填毫秒时间戳 `at`，关联已登记的实体可填 `entities`。
2. 给画像和事件填写 `source: { topicId, messageId }` 或 `source: { topicId, doc }`。例如其他楼拍板的事，填那条消息的主题与编号。文件出处可填同题原件的规范资源地址或搜索结果中的文件定位（可含章节和行号）。引用主题摘要请明确填 `summary.md`。未能和原件对应的旧出处留在健康页待核对。只有当前回合所回复的消息本身就是证据时，才使用工具从当前对话推导的出处。
3. 修订或退役前按 `id` 读记录，将最新 `version` 传给 `baseVersion`。返回 `conflict: true` 时核对返回的版本和出处，再决定该改哪些字段。补别名用 `atlas_entity` 的 `upsert` 并保留已有别名。合并同类型实体用 `merge`，用 `id` 指重复项，`targetId` 指规范项。
4. 写入后按记录编号读回版本、出处或合并结果。回报时带记录编号和可打开的原文地址。

若客户端只展示宿主通用工具，用 `host_api_info` 查看 `memory_atlas.atlas_entity`、`memory_atlas.atlas_profile` 或 `memory_atlas.atlas_event` 的参数，再用 `host_invoke` 执行。选择其他记忆引擎后，基础检索仍可用。需要处理 Atlas 记录时，请机主到「记忆」选用「认知图谱记忆」并等同步完成。
