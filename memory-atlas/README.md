# memory-atlas

Hostlet 外部记忆引擎。按实体、别名、人物画像、事件时间线和文档关系检索。画像和事件必须引用已有消息或主题文件。底座搜索显示结构化摘录，并将结果编号指向出处。用 `memory_get` 读原文，用 `atlas_profile` 或 `atlas_event` 按记录编号查看完整声明和版本。

## 开发

需要 Node 24 和已构建的 Hostlet SDK。将 `hostlet` 与 `hostlet-plugins` 放在同一父目录。执行宿主的 `npm run build`，再在本插件目录运行 `npm run typecheck` 和 `npm test`。集成测试从源码宿主和构建宿主加载外部插件。

通过 Hostlet 的本地目录插件安装入口选择本插件目录，清单为 `plugin.yaml`。在全局「记忆」或主题工作台的「记忆」选用「认知图谱记忆」。同步完成后可打开 Atlas 面板，成员可使用随包的 `memory-atlas` Skill 和三个 Atlas MCP 工具。切换引擎即收回这些入口。旧管理地址 `/memory-ui/atlas/` 跳回记忆页，选用 Atlas 后打开对应子标签。

登记的实体、画像及事件保存在 `plugins/memory/atlas-store/`。宿主分配的 `plugins/memory/engines/atlas/index.db` 存放可重建的检索与图谱索引。
