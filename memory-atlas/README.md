# memory-atlas

Hostlet 外部认知混合记忆插件（引擎 `atlas`）。合并原 `memory-embed` 本地语义检索，形成「实体别名 + BM25（渐进放松）+ 本地向量近邻 + RRF 融合 + MMR 去重」的统一认知混合引擎，Hostlet 记忆体系收敛为内置 `fts-tree` 与外部 `memory-atlas` 两套。

## 功能与边界

启用并同步就绪后，Atlas 提供全局记忆页、主题工作台视图、19 项专属操作和随包 Skill。成员可通过 MCP 直接调用 `atlas_entity`、`atlas_profile` 和 `atlas_event`。切回 `fts-tree` 或卸载时自动撤回。

- **零模型可用**：未安装或停用嵌入模型时，Atlas 自动运行 BM25 + 实体别名 + 1-hop 关系图谱检索，状态与面板明确提示当前为无向量模式。
- **本地嵌入模型**：支持 Apple Silicon MLX（`Qwen3-Embedding`）与 CPU `fastembed` 双后端，经独立 Python 子进程（`embed.py`）通过 stdin/stdout JSONL 推理。模型运行环境与缓存保存在 `data/memory-atlas/`。
- **持久事实与派生索引分离**。实体、画像、事件及滚动归档保留在 `data/memory-atlas/`。派生索引与向量保存在 `data/memory-atlas/index/index.db`。

## 从消息回到主题结论

知识图谱用主题摘要连接本题的消息、笔记、产物页和已收录文件，沿已有父子关系和引用连接其他主题。没有摘要时保留主题节点。默认综合检索在同主题的第一条消息命中旁附一段可打开的摘要。原消息仍指回原楼，摘要已有独立命中时省略附文。

## 消费统计与笔记层级

Atlas 在索引目录的 `consumption.db` 里追加成员主动检索返回的编号、主动读取的主记录编号和公开新消息中的明确引用。每条消息对同一条记录最多记一次引用。自动提示、浏览、重建和未命中的查询均不计。

记录包含文档编号、动作、时间和消费成员编号（`actor`）。检索和读取记录调用成员，公开引用记录发言成员，并保留来源消息编号和所引笔记版本。旧记录的成员编号保持为空。重建索引保留记录，统计时汇总全部成员和旧记录。综合检索遇到同分才依次比较引用和主动读取次数，标有「宪法」「准则」的结果保留原位。

笔记编辑框先显示原文，统计和晋升建议随后补上，保留正在输入的内容。重建索引时成员仍可读取原文，这次读取在重建完成后计入。

成员调用 `memory_atlas.consumption`（`POST /api/memory-atlas/consumption`），传 `id` 查看次数和可调整的层级。日常笔记由实际使用的成员核对依据后显式调整，升降一次只走一级。Atlas 通过 `notes.update` 写回层级标签和理由，保留正文、出处及其他标签。使用次数不会触发写回。操作步骤见[随包 Skill](skills/memory-atlas/SKILL.md)。

## 索引维护与读写分离

- **进程与连接隔离**：独立索引子进程（`index-process.ts`）维护单写者队列与独立的只读 WAL 连接（`readDb`）。所有公有读路径（`search`、`status`、`overview`、`graph`、`mentions`、`fingerprints`）严格只读且不排在写队列后，绝不触发重建或批量写入。
- **实体提及分代投影**：文档变动走单事务 `publishDocuments`；实体目录变动与全量重建沿用 Clowder 分代提及投影模型（只读子进程写私有暂存库 → `BATCH_SIZE=256` 分批让出写入 → 被动 WAL 检查点 → 双轴代际围栏原子发布 → 崩溃自恢复）。
- **后台向量队列**：仅在写路径（入库、重建完成、模型启动）按批异步计算文档向量并按 `fingerprint` 乐观校验回写，删除或改文时即时失效旧向量；查询路径仅对查询串本身做一次向量化。

### 宿主要求

需要支持 `ctx.when` 的 Hostlet。记忆服务就绪时挂载索引、面板与操作，服务重载后自动恢复。 Dex (@codex)

从 `0.1.0-alpha.11` 起，须先升级到提供 `MemoryPluginOptions.onRead(action, ids, actor)` 的宿主。新库直接建表。已有 `data/memory-atlas/index/consumption.db` 且缺少 `actor` 列时，先停用 Atlas、备份该库，再对其离线执行一次 `ALTER TABLE consumption ADD COLUMN actor TEXT`。核对旧记录和空值后再启用新版。插件启动时不会迁移。回退到 `alpha.10` 可保留该列，旧版追加的记录仍计入全局。
