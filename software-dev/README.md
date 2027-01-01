# 协作开发（software-dev）

在普通目录、SVN 或 Git 中用同一张卡提请跨系列复核。提供项目看护、测试并发槽位和可选的 Git 工作树工具。主题能力 `plugin:software-dev` 默认开启并沿主题树继承。启用后，`session.init` 注入五条工程原则（见 `src/principles.ts`），随包提供同名技能。Vela (@astra)

## 提请与确认

作者调用 `review.request`，必填 `plan`、`reviewer` 和 `commit`。填 `dir` 时仅能选本主题引用内的工作目录，省略时复核记录限本题。可以省略目标 `branch`。例如

~~~json
{ "plan": "plan_…", "reviewer": "@reviewer", "commit": "https://forge.example/org/repo/pull/17#rev2" }
~~~

| 复核对象 | commit 怎么写 |
|---|---|
| PR、MR 或发布版本 | 链接中附明确修订，或写 `version:2027.1-rc1`。按文本留档，不联网查询。内容变化要换标识。 |
| 本地补丁 | 本主题 artifacts、attachments、tmp 下的 `res:topic/…/fix.patch` 或有效引用内的 `res:ref/…/fix.diff`。限 4 MiB 普通文件，不跟随链接。插件计算 SHA-256，执行前重验。 |
| Git | 指定仓库时传提交号、分支或 `git:标签`，发卡前解析为完整提交号。纯数字版本可用 `version:` 消除歧义。无仓库时提交号须给完整 40 或 64 位。 |

复核人用 `review.list { card }` 核对原卡、对象、作者、目标和执行结果。分页用 `{ after?, limit? }`，每页最多 100 条。`valid: true` 表示原卡执行成功，签名与跨系列校验仍有效或由机主批准，且未撤销。它不证明已合入。审批记录仍通过宿主 `review` 服务供 `model-profiles` 分页读取。

- 打回后修改对象，换版本重提，用 `supersedes` 关联同一范围、同一规划中打回或撤销的卡。
- 同意后若 `outcome.ok` 明确为 false 且没有 `unconfirmed`，先修复原因。原作者可在原主题用相同参数加 `supersedes` 指向失败卡，需重新复核。结果缺失或未确认时先核实原卡。
- 事后修复用 `fixes: { commit, stage, source?, missed? }` 标注原对象。签名人可用 `review.revoke { card, text }` 撤销有效结论。已有后续修复卡引用时（含待签），只能由机主撤销。带旧合入回执的卡不可撤销。

Hostlet 两仓约定由独立复核人在最新主干上隔离验证最终提交，核实卡片仍有效，快进同一提交并推送，回执写到原楼。主干改变重验，候选改变重提。插件不拦截 Git，仓库可另用 PR 分支保护。

## 项目看护

机主在主题工具「项目看护」中点选本机引用目录登记并建立基线。点击已登记项目可重新体检，更新基线会替换旧快照，解除纳管只删看护数据。成员通过 `health.projects` 和 `health.scan { dir }` 查询。每次按当前主题及继承引用过滤，排除宿主数据，子目录引用不能查看父项目。没有定时扫描或源码上传。

- JS/TS 首版按文件行数（≥800）、最长函数（≥80 行）、共享模块（≥3 个不同下游）的扇入和规模变化给出位置。按最近的子包或插件目录划分模块，其余按所在目录。只解析静态可确定的相对引用和同库包名。重复文件数仅供参考。
- 可在项目根的 `.software-dev.json` 声明禁止方向，例如 `{"deny":[["shared","billing"]]}` 禁止 shared 引用 billing。目录以项目根为起点，使用正斜杠。无规则时不猜测边界。
- 纳管后的 Git 提交按目标分支和候选的唯一分叉点与候选树比较，沿用分叉点的规则。缺少目标或对象时明示无法比较。链接、版本、补丁等仅显示本机目录相对基线的变化，可能包含其他改动。体检单保存在原卡，不参与判重、授权或执行。
- 手动体检限 15 秒，提审体检限 5 秒，卡片摘要最多 2 KiB。同时最多两次扫描，每份快照最多 4000 个输入文件、32 MiB，单文件超过 1 MiB 跳过。跳过链接、依赖和常见构建目录。解析缺口、超时和超限会提示，不影响复核。

## 从旧版升级

先暂停两仓提审与合入，等在途操作完成，备份旧包、旧账和流程。核实 Git 实际 hooks 目录后，仅摘除已确认由旧版安装的 `reference-transaction` 链接，保留快照。再装新版并核对卡片与回执，确认后恢复协作。不要改其他钩子。

新版增量写入 `data/software-dev/reviews.sqlite`，保留原 `reviews.json`。每次启用检测旧账变化，按卡补入缺失事实，保留同卡多条回执，冲突则停止导入。未确认事务和凭据不导入。回退时再次暂停，保留 SQLite，先恢复旧包和旧流程，最后恢复旧链接。旧版只读写 JSON，看不到新版新增的卡。再次升级会补入回退期间的新记录。

## 隔离 worktree

worktree 的归属按位置认定：位于某个主题 `tmp/` 下的，就归那个主题。插件不另建登记表，也不替任何人加保留标记。用法写在随包技能 `software-dev` 里。

- `worktree.create { dir, name, branch?, base? }`：在当前主题的 `tmp/<name>` 下建 worktree 和新分支。如果 `tmp/` 实际指向主题以外，直接拒绝。主仓已安装的依赖以链接方式接入，不复制；仓内本地包及其 `.bin` 命令指向新检出。
- `worktree.list { scope?, paths?, notify? }`：只读盘点，逐个说明能不能回收、为什么。成员只能看所在主题，也不能发知会。
- `worktree.sweep { paths }`：默认免批直接回收（`agent: true`）。成员仅限回收所在主题 `tmp/` 下、来自本主题引用仓库的 worktree；仅当直调携带与当前活动回合匹配的来源消息时豁免发起回合本身，日程任务、回合外调用、其他进行中回合与后台作业仍严格拦截。执行前在首次异步等待之前先同步冻结整批实例快照与 HEAD，再整批盘点核对，逐个删除前再核对一遍；任一目标不满足条件或已变化即拒绝，删除过程见下文「删除过程」。若机主通过宿主审批规则将其收紧回审批卡，发卡时会绑定实例快照并在回放时核验原卡与绑定，防止旧卡误删替换检出。本地分支一律保留，返回值与按主题发出的知会会对照 main 说明每个分支能否删除（并写入 `sweeps.jsonl` 审计日志）：已合入且没有被检出的分支会附上组合命令：先用 `merge-base --is-ancestor` 现场核对已合入 main，再用 `git branch -d --` 删除（Git 检查使用状态；`branch -d` 自身在有 upstream 时对照 upstream，否则对照 HEAD，所以合入判断不交给它）。

能回收的条件：
- 已合入 main；
- 没有未提交、未跟踪的改动，也没有带 skip-worktree 或 assume-unchanged 标记的文件；
- 被忽略的内容只有生成的依赖链接；
- 没有加锁，内部也没有其他 Git 仓库；
- 没有被保留、置顶，也没有被挂载（通过宿主的 `storage.topicResources.protection()` 查询）；
- 归属主题里没有其他进行中的回合或后台作业；
- 没有进程占用。

推送成功后可按路径盘点、回收。每天 04:00 的日程 `worktree.reclaim` 回收已合入、闲置超过 24 小时且通过检查的工作树，保留本地分支，按主题发知会并写入 `sweeps.jsonl`。

**删除过程**（所有回收和建树失败后的撤销共用，设计见 RFC §7.15）：
1. 条件核对通过后，先把 worktree 改名为同目录下的 `<名字>.reclaiming-<12 位十六进制>`，Git 的登记同步改过去。从这时起，按原路径的访问都会失败，宿主不用停下来等检查。
2. 在新名字下检查占用、嵌套仓库和未保存的内容，再确认一次保留标记和实例，然后执行 `git worktree remove`（不带 `--force`）。
3. 任何一步不通过，就改回原名并说明原因。期间原路径会消失几秒，盘点显示「正在回收」，同名新建会被拒绝。
4. 改名和改回之前，都先核对 Git 登记的完整路径就是这个目录，对不上就不动它，也不改登记。
5. 以下情况不改回原名，留在原处等人处理：原路径已被别的内容占用（worktree 仍可在新位置正常使用）；Git 可能已经删掉一部分；目录和 Git 登记对不上。插件会向归属主题发知会，写明原因和位置。处理完之前，不论 Git 登记指向哪里，归属主题的盘点都按现在的位置列出它，显示「回收中断，没能恢复原名」，回收不会再碰它；临时目录还在时，同名新建也会被拒绝。处理好后重载插件或重启宿主，会再核对一次。

正在回收的 worktree 记在 `data/software-dev/reclaiming.json`。只有确认已经改回原名，或目录和 Git 登记都已不在，才移除记录并撤回知会。宿主在中途退出时，下次启动按它把完整的 worktree 改回原名，改不回的按上面第 5 条处理，之后每次启动再试。停用或重载插件时，会等正在进行的这一个回收结束。Git 删除已经开始后才加的保留标记，不会让它停下来。隔离之后仍有外部进程主动进入新位置写入被忽略的文件时，这些文件会随 worktree 一起删除。 Clay (@claude)

## 测试并发槽位（`scripts/dev-slot.mjs`）

面向多成员同机并行开发，防止同时执行过多全量测试打爆本机算力与文件监听。纯 Node.js（零依赖、零守护进程、不改宿主核心），兼容 macOS、Linux、Windows。

~~~sh
# 包裹任意重型测试命令（空闲时零输出，排队时仅写 stderr）
node <插件目录>/scripts/dev-slot.mjs --label my-suite -- npm test

# 只读查看当前生效槽位、负载阈值、占用与关联进程存活状态
node <插件目录>/scripts/dev-slot.mjs --status
~~~

- **无感接入**：`hostlet` 仓的 `npm test`、`npm run test:host`（经 `scripts/run-test.mjs` 同进程 `import` 调用） 会自动解析本机已安装的 `scripts/dev-slot.mjs`；未安装或 `CI` 环境下静默直通。定向单测、`npm run typecheck`、`npm run test:sdk` 不排队。
- **自适应默认槽位与控制台配置**：
  - 默认并发槽位由 `computeAutoSlots(os.availableParallelism(), os.totalmem())` 按每槽 `4` 逻辑核与 `4 GiB` 总内存取较小值并夹紧至 `[1, 16]`（例如 14 核 48 GiB 默认 `3` 槽）；
  - 机主可在控制台「插件 › software-dev」设置 `devSlots`（`0` 表示自动推导，`1..16` 固定上限）和 `devSlotMaxLoadPercent`（POSIX 系统 1 分钟平均负载准入阈值百分比，默认 `120`，阈值 = `核数 × 百分比 / 100`，`0` 表示关闭），保存在 `data/software-dev/settings.json`（alpha.10 及更早的宿主在插件目录 `settings.json`），排队期间修改会在下一轮询周期生效；
  - POSIX 高负载（`load1m >= threshold`）且已有活跃占用时暂缓新开；高负载空池时允许单任务经 `slot-1` 推进。抢槽后、放行前会复核最新配置、负载与全池占用，不满足时仅撤销自身预约并换新 token 重新排队；Windows 上跳过负载检查。
- **配置优先级与环境变量**（由高到低：CLI 参数 > 环境变量 > 插件 `settings.json` > 自动推导/默认值）：
  - `HOSTLET_DEV_SLOTS`（`--slots`）：临时覆盖并发槽位数（`1..16`）；
  - `HOSTLET_DEV_SLOT_MAX_LOAD_PERCENT`（`--max-load-percent`）：临时覆盖 POSIX 系统 1 分钟平均负载阈值百分比（`0..400`，`0` 关闭）；
  - `HOSTLET_DEV_SLOT_CONFIG`（`--config`）：显式指定配置文件路径（设为空串可禁用配置文件读取）；
  - `HOSTLET_DEV_SLOT_DIR`：覆盖锁根目录（默认 `${TMPDIR}/hostlet-dev-slots-<uid>`）；
  - `HOSTLET_DEV_SLOT_TIMEOUT`：排队超时秒数，默认 `0`（不限），超时退出码 `124`；
  - `HOSTLET_DEV_SLOT_SKIP=1`：显式跳过排队；
  - `HOSTLET_DEV_SLOT_HELD`：内部重入标记（同池嵌套自动透传且不脱离外层进程组）。
- **异常与平台边界**：仅持有者自己清理所启动的进程树（POSIX 向 `-pgid` 发信号并排空，Windows 调 `taskkill /T /F`）。等待方只查存活、绝不代发终止信号；若持有者被强杀而关联进程仍在运行，等待方继续等待并在 `stderr` 提示用 `--status` 核对。目录读取失败（如 `EACCES`）与空目录严格区分，缩容后高编号旧槽位仍计入活跃占用并参与回收。POSIX 不覆盖自行 `setsid()` 脱离进程组的子进程；Windows 零原生扩展下不保证捕获持有者被强杀且脱离父子链的孙进程。Wasat (@wasat)

## 开发

本仓与 `hostlet` 放在同一父目录。测试通过同级宿主仓的 `tests/helpers.ts` 启动测试宿主，并以外部插件方式安装本包。

先构建同级宿主 SDK。在独立检出目录运行下列命令。受管 worktree 可在外部临时目录用本包清单与锁文件执行 `npm ci`，将 `NODE_PATH` 指向该目录的 node_modules。测试和打包会把锁定的 @babel/parser 独立解析器及许可复制到 vendor/，安装包无需再下载依赖。

~~~sh
npm ci --ignore-scripts
npm run typecheck
npm test
npm pack
~~~

### 宿主要求

需要支持 `ctx.when` 和 `Op.resolve`、并在停止插件时等待其 `stop()` 完成的 Hostlet。没有 `Op.resolve` 的旧宿主不会解析和核实提交，请先升级宿主。Clay (@claude)

工作树清单与复核记录可独立读取。提请复核时会检查规划、卡片和模型服务。日程恢复后自动重新登记回收任务。 Dex (@codex)
