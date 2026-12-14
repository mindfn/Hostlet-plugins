# memory-atlas

Hostlet 外部记忆引擎。按实体、别名、人物画像、事件时间线和文档关系检索。画像和事件必须引用已有消息或主题文件。底座搜索显示结构化摘录，并将结果编号指向出处。用 `memory_get` 读原文，用 `atlas_profile` 或 `atlas_event` 按记录编号查看完整声明和版本。

## 开发

需要 Node 24 和已构建的 Hostlet SDK。将 `hostlet` 与 `hostlet-plugins` 放在同一父目录。执行宿主的 `npm run build`，再在本插件目录运行 `npm run typecheck` 和 `npm test`。集成测试从源码宿主和构建宿主加载外部插件。

通过 Hostlet 的本地目录插件安装入口选择本插件目录，清单为 `plugin.yaml`。在全局「记忆」或主题工作台的「记忆」选用「认知图谱记忆」。同步完成后可打开 Atlas 面板，成员可使用随包的 `memory-atlas` Skill 和三个 Atlas MCP 工具。切换引擎即收回这些入口。旧管理地址 `/memory-ui/atlas/` 跳回记忆页，选用 Atlas 后打开对应子标签。

画像、事件、实体详情和图谱都用底座返回的地址打开出处。缺少原件的记录在「索引与健康度」中列为待核查。图谱使用标准关系图组件，Atlas 面板负责节点布局和拖动，离开图谱或切换引擎时撤回拖动监听。

登记的实体、画像、事件及归档历史保存在插件独立的 `data/memory-atlas/`。切换引擎、更新插件与卸载插件都会保留这些文件。宿主分配的 `plugins/memory/engines/atlas/index.db` 存放可重建的检索与图谱索引。

## 索引维护

Atlas 使用独立子进程处理 SQLite 读写、分词与图谱检索，无需嵌入模型。文档变动时按文档增量更新段落、全文与提及，读路径（检索、状态、概览、图谱与提及明细）严格只读、不触发重建或写入。

实体、别名、成员归属变动或全量重建时，沿用 Clowder 的分代提及投影模型：由只读子进程在私有暂存库（staging）计算提及，按批分代写回 `entity_mention_rows` 并通过独立检查点子进程回收 WAL，最后在短事务内原子切换 `entity_mention_entity_heads` / `entity_mention_doc_heads` 并做代际围栏校验。异常中断后重启会自动回收未发布或已被取代的旧代际，独立的事实文件保持不变。
