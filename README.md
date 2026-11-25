# memory-atlas

Hostlet 外部记忆引擎。按实体、别名、人物画像、事件时间线和文档关系检索。画像和事件必须引用已有消息或主题文件。底座搜索显示结构化摘录，并将结果编号指向出处。用 `memory_get` 读原文，用 `atlas_profile` 或 `atlas_event` 按记录编号查看完整声明和版本。

## 开发

需要 Node 24 和已构建的 Hostlet SDK。把 `.hostlet-dev` 链接到执行过 `npm run build` 的 Hostlet 工作区，然后运行 `npm run typecheck` 和 `npm test`。集成测试分别从源码宿主和构建宿主加载外部插件。

部署时把 `index.ts`、`src/`、`console/`、`web/` 和 `package.json` 放入宿主数据目录的 `plugins/memory-atlas/`。在插件页扫描载入，再从记忆页选「认知图谱记忆」。详细管理页位于 `/memory-ui/atlas/`，支持画像、实体与别名、事件、图谱和索引健康度。运行时只使用 Node 和宿主服务。

登记的实体、画像及事件保存在 `plugins/memory-atlas/store/`。宿主分配的 `plugins/memory/engines/atlas/index.db` 存放可重建的检索与图谱索引。
