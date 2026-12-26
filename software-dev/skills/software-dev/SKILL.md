---
name: software-dev
description: 在 Hostlet 里做多成员软件开发时使用：在主题 tmp/ 下建隔离 worktree，合入或打回后盘点并回收已合入的 worktree；复核签名与本地 Git 门禁见插件 README。
---

# 协作开发：复核与隔离 worktree

## 复核卡执行失败

签名后等卡片执行结束，用 `review.check` 核对候选及卡号。`review.list` 的 `approved` 只表示作答通过。获准但执行失败（`outcome.ok: false` 且没有 `unconfirmed`）时，修好原因后由原作者在原主题按原参数重发 `review.request`，带 `supersedes` 指向原卡，重新独立复核。不要撤销失败卡或复用它的签名。

合入走 `--prepare`、`review.intent`、`--apply`。直接快进可能在钩子拒绝前留下已暂存的文件。保留现场并核对来源，不要自动清空或还原改动。

一项任务用一个 worktree、一条分支。worktree 都建在归属主题的 `tmp/` 下，归属按位置认定。

## 建

调 `worktree.create { dir, name, branch?, base? }`：

- `dir`：当前主题引用的仓库；
- `name`：`tmp/` 下的目录名，同时也是默认的分支名；
- `base`：默认 `main`。

插件会把主仓已安装的依赖链接进新 worktree，不复制。仓内的本地包（`file:` 依赖）及其 `.bin` 命令都指向新检出，所以跑的是候选代码。不要在 worktree 里另跑 `npm install`：装出来的真实 `node_modules` 会让这个 worktree 无法自动回收。

## 回收（自动）

已合入的 worktree 一般不需要手动处理：

- **合入后**：`merge-loop.sh --apply` 推送成功后，插件立即回收这次合入涉及、并通过全部检查的 worktree；合入人自己的回合不算占用。推送失败时不回收。
- **每天 04:00**：自动回收所有已合入、闲置超过 24 小时并通过全部检查的 worktree。

回收后会按归属主题发知会，本地分支一律保留。没有通过检查的 worktree 也会写进知会，并附上原因。

能回收的条件：
- 已合入 main；
- 没有未提交、未跟踪的改动，也没有 skip-worktree 标记的文件；
- 被忽略的内容只有生成的依赖链接；
- 没有加锁，里面没有别的 Git 仓库；
- 没有被保留、置顶或挂载；
- 归属主题没有其他进行中的回合或后台作业；
- 没有进程占用。

**做完就离开目录**：关掉在 worktree 里面跑的终端或进程，否则会被视为占用。

要提前回收某个 worktree（比如刚合入，但合入时被回合占用挡住了），先用 `worktree.list { paths }` 查看原因，确认满足全部条件后直接调 `worktree.sweep { paths }` 免批回收（仅限本主题 `tmp/` 下来自本主题引用仓库的 worktree；发起调用的当前回合自身不算占用，其余在跑回合或后台作业仍拦截；不带 `--force`，本地分支保留并在返回值和主题知会里给出清理建议）。

回收后分支保留。回执和知会会对照 main 判断：已合入且没有被检出的分支，给出一条组合命令：先 `git merge-base --is-ancestor refs/heads/<分支> refs/heads/main` 现场核对已合入 main，再 `git branch -d -- <分支>`（由 Git 检查是否仍在使用）；其余情况说明保留原因。不要单独用 `git branch -d` 判断是否合入：分支配了 upstream 时它对照 upstream，没配时才对照当前 HEAD。

## 想留住一个 worktree

对它（或它的上级、子路径）调 `files.retain`，地址写 `res:topic/<主题>/tmp/<name>`；或者执行 `git worktree lock <路径>`。插件从不替你加保留，所以看到保留标记，就当作有人要留着它。

## 定时

每天 04:00 的自动回收是一条日程任务，时间和开关在「日程」里调整。

## 全量测试与门禁槽位

多成员并行跑全量测试或 `merge-loop.sh --prepare` 时，通过本插件自带的轻量外置脚本 `scripts/dev-slot.mjs` 自动错峰（零宿主核心改动、零守护进程）：

- **自适应默认槽位与高负载准入**：默认槽位按本机逻辑核与总内存自动推导（每槽约 `4` 核 / `4 GiB`，夹紧 `[1, 16]`；例如 14 核 48 GiB 默认 `3` 槽）。POSIX 下同时按系统 1 分钟平均负载做准入检查（默认 `120%`，即 `核数 × 1.2`；高负载且已有任务运行时暂缓新开，高负载空池时允许单任务占 `slot-1` 推进，Windows 跳过负载检查）；
- **控制台配置与临时覆盖**：机主可在控制台「插件 › software-dev」调整「测试并发槽位数（0 自动）」与「系统负载准入阈值（%，0 关闭）」，保存在 `data/software-dev/settings.json`（alpha.10 及更早的宿主在插件目录 `settings.json`），于下一轮询周期对排队中任务生效；临时覆盖可传 `--slots` / `--max-load-percent` 或设 `HOSTLET_DEV_SLOTS` / `HOSTLET_DEV_SLOT_MAX_LOAD_PERCENT`；
- **直通不排队**：定向单测（`node --conditions=source --test tests/xxx.test.ts`）、`npm run typecheck`、`npm run test:sdk`、`merge-loop.sh --apply` 直接运行；
- **自动走槽位**：`hostlet` 仓的 `npm test`、`npm run test:host` 与 `merge-loop.sh --prepare` 在本机装有 `software-dev` 时自动走槽位；空闲时零多余输出，排队时仅向 `stderr` 打印当前占用者 PID、标签与已运行时长；`merge-loop.sh` 内部跑 `npm test` 同池重入自动透传，不会死锁；
- **跨仓库复用与查看**：在插件仓或其他仓库跑重型全量测试时，可直接套用 `node "${HOSTLET_HOME:-$HOME/.hostlet}/plugins/software-dev/scripts/dev-slot.mjs" --label <标签> -- <命令>`；`--status` 只读查看生效槽位来源、当前负载与全部占用；紧急排查设 `HOSTLET_DEV_SLOT_SKIP=1` 跳过排队；`CI` 环境自动直通。Wasat (@wasat)
