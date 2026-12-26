# 协作开发（software-dev）

面向多成员软件工程协作的外部插件，提供跨系列复核签名、本地 Git 合入门禁，以及主题 `tmp/` 下隔离 worktree 的创建与回收。启用后，成员可调用 `review.*` 操作。门禁的 HTTP 接口位于 `/api/plugins/review/`。

插件把账本保存在 `data/software-dev/reviews.json`。宿主 SDK 定义了可选的 `review` 服务契约，`model-profiles` 通过它读取复核记录；未安装本插件时，`model-profiles` 跳过复核来源。

插件支持按主题开关，默认开启，由主题能力 `plugin:software-dev` 在主题树上逐层继承。开启的主题每段会话开头注入 5 条通用工程原则（单一归属、减法优先、旧代码不是规范、按真实规模、先写一页纸；文案见 `src/principles.ts`，随宿主语言出中英文）。关闭后，该主题不注入原则，成员也看不到 `review.*` 操作。Git 钩子不经过主题调用，不受主题开关影响。

## 安装门禁

门禁需要 Node 24、支持 `merge-tree --write-tree` 的 Git，以及已启用本插件的宿主。在宿主旁，从要保护的仓库主工作区运行：

~~~sh
node <插件目录>/scripts/hooks/review-gate.mjs install
~~~

安装程序把核验代码存入仓库的 Git 元数据目录（`.git/hostlet-review-*`），并使用当前生效的钩子目录。若已有同名钩子，由仓库维护者先核对其职责。脚本默认连接本机 4170；隔离环境可为 Git 和脚本进程设置 `HOSTLET_REVIEW_URL`。

## 提请和合入

仓库自带的合入脚本（例如 hostlet 的 `scripts/merge-loop.sh`）从**本机已安装的插件副本**加载 `scripts/hooks/review-gate.mjs`：默认为 `${HOSTLET_HOME:-~/.hostlet}/plugins/software-dev`，也可以用 `HOSTLET_DEV_PLUGIN` 显式指定插件目录。Windows 下从 Git Bash 运行。

1. 作者调用 `review.request`，传引用仓库、目标分支、候选提交、规划编号和点名的复核者。提请时向 Git 解析一次，卡片冻结候选提交的完整 SHA，签名和批准后的执行不再解析名字。批准时提交已不在仓库里，执行失败，不产生合入资格。Clay (@claude)
2. 复核者独立验证后用 `cards.answer` 签名，写明理由和全量测试结果。打回时同时填写原因和出问题的环节。等卡片执行成功，再用 `review.check` 查验候选并核对卡号。
3. 复核者运行 `merge-loop.sh --prepare <候选 SHA>`。脚本先查询已签提交，在临时工作区合入并跑验证，最后查验实际准备的 old → new，输出 `review.intent` 所需的参数和验证文件路径。
4. 复核者在自己的成员回合调用 `review.intent`，传入 dir、old 和 new。在同次合入的进程环境中设置 `HOSTLET_REVIEW_TOKEN`，再运行 `merge-loop.sh --apply <验证文件>`。凭据有效期十分钟。
5. 钩子确认 Git 实际更新后，脚本在本地挂上 `refs/notes/review` 并只推送 `main` 到 `origin`（避免向公开仓推送内部评审元数据；私有仓如需同步 notes，可显式设置 `git config hostlet.pushReviewNotes true`）。需要回查时用 `review.merged`。

如果验证期间 main 前进了，就重新运行准备阶段。如果 Git 已更新而推送失败，可以沿用同一份验证文件和凭据重跑 apply。

### 审批结果和重提

`review.list` 的 `status: approved` 只表示同意。插件按原卡核对主题、作者、仓库、分支、提交和完整提请参数。会签的 `approved` 指向该卡，机主作答复核需要宿主在执行时提供 `Caller.approvalCard`。来源缺失或冲突会导致执行失败。合入还要求卡片 `outcome.ok` 为真，并在查验时复核签名及模型系列。

如果原卡已获准且 `outcome.ok` 明确为 `false`，先处理失败原因。原作者可在原主题按相同参数重新提请，用 `supersedes` 指向原卡。新卡需要重新复核签名，旧卡及其结果保留。执行结果缺失或标为 `unconfirmed` 时不能按失败卡关联。打回仍须改提交，打回或撤销后的重提仍按同仓库、同规划关联。

按上述顺序合入。`--prepare` 在建立临时检出前查候选，`review.intent` 和 `--apply` 在更新主工作区前再查整次更新。直接执行 `git merge --ff-only` 时，引用事务钩子拒绝更新之前 Git 可能已经改写索引和工作区。发现差异应先核对来源，保留未提交工作。插件不会自动重置工作区。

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

**自动回收**：按 RFC §7.10，下面两种情况不发审批卡：
- `merge-loop.sh --apply` 推送成功后，helper 调用 `worktree.merged`，宿主核对回执和 `origin/main` 后，回收这次合入涉及、HEAD 未变、且通过全部检查的 worktree，合入人自己的回合不算占用；
- 每天 04:00 的日程（`worktree.reclaim`，只给日程和机主调用）回收已合入、闲置超过 24 小时、且通过全部检查的 worktree。

两种情况都保留分支，按主题发知会，并写入 `sweeps.jsonl`。合入脚本把回收结果写到标准错误输出；设置 `HOSTLET_REVIEW_KEEP_WORKTREES=1` 可跳过合入后的回收。

**删除过程**（所有回收和建树失败后的撤销共用，设计见 RFC §7.15）：
1. 条件核对通过后，先把 worktree 改名为同目录下的 `<名字>.reclaiming-<12 位十六进制>`，Git 的登记同步改过去。从这时起，按原路径的访问都会失败，宿主不用停下来等检查。
2. 在新名字下检查占用、嵌套仓库和未保存的内容，再确认一次保留标记和实例，然后执行 `git worktree remove`（不带 `--force`）。
3. 任何一步不通过，就改回原名并说明原因。期间原路径会消失几秒，盘点显示「正在回收」，同名新建会被拒绝。
4. 改名和改回之前，都先核对 Git 登记的完整路径就是这个目录，对不上就不动它，也不改登记。
5. 以下情况不改回原名，留在原处等人处理：原路径已被别的内容占用（worktree 仍可在新位置正常使用）；Git 可能已经删掉一部分；目录和 Git 登记对不上。插件会向归属主题发知会，写明原因和位置。处理完之前，不论 Git 登记指向哪里，归属主题的盘点都按现在的位置列出它，显示「回收中断，没能恢复原名」，回收不会再碰它；临时目录还在时，同名新建也会被拒绝。处理好后重载插件或重启宿主，会再核对一次。

正在回收的 worktree 记在 `data/software-dev/reclaiming.json`。只有确认已经改回原名，或目录和 Git 登记都已不在，才移除记录并撤回知会。宿主在中途退出时，下次启动按它把完整的 worktree 改回原名，改不回的按上面第 5 条处理，之后每次启动再试。停用或重载插件时，会等正在进行的这一个回收结束。Git 删除已经开始后才加的保留标记，不会让它停下来。隔离之后仍有外部进程主动进入新位置写入被忽略的文件时，这些文件会随 worktree 一起删除。 Clay (@claude)

## 停机与急救

origin/main 已包含目标提交时，Git 可以独立通过门禁。新的本地主干更新需要宿主查验复核。宿主停机、且机主必须急救时，可以为单次 Git 命令临时指定 `git -c core.hooksPath=/dev/null …`，并在原规划记下实际更新和原因。此命令只供机主急救使用。

## 轻量测试与门禁槽位（`scripts/dev-slot.mjs`）

面向多成员同机并行开发，防止同时执行过多全量测试或 `merge-loop.sh --prepare` 打爆本机算力与文件监听。纯 Node.js（零依赖、零守护进程、不改宿主核心），兼容 macOS、Linux、Windows。

~~~sh
# 包裹任意重型测试命令（空闲时零输出，排队时仅写 stderr）
node <插件目录>/scripts/dev-slot.mjs --label my-suite -- npm test

# 只读查看当前生效槽位、负载阈值、占用与关联进程存活状态
node <插件目录>/scripts/dev-slot.mjs --status
~~~

- **无感接入**：`hostlet` 仓的 `npm test`、`npm run test:host`（经 `scripts/run-test.mjs` 同进程 `import` 调用）与 `scripts/merge-loop.sh --prepare` 会自动解析本机已安装的 `scripts/dev-slot.mjs`；未安装或 `CI` 环境下静默直通。定向单测、`npm run typecheck`、`npm run test:sdk`、`merge-loop.sh --apply` 不排队。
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

~~~sh
npm run typecheck
npm test
~~~

### 宿主要求

需要支持 `ctx.when` 和 `Op.resolve`、并在停止插件时等待其 `stop()` 完成的 Hostlet。没有 `Op.resolve` 的旧宿主不会解析和核实提交，请先升级宿主。Clay (@claude)工作树清单与复核记录可独立读取。提请复核时会检查规划、卡片和模型服务。日程恢复后自动重新登记回收任务。 Dex (@codex)
