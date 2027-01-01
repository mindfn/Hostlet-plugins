---
name: software-dev
description: 多成员协作开发时使用。提请跨系列复核、核对卡片和项目体检单，在有 Git 的主题创建与回收隔离工作树，错峰运行全量测试。
---

# 协作开发

## 复核和项目看护

1. 作者用 `review.request { plan, reviewer, commit, dir?, branch? }` 提审。点名另一模型系列的复核人。指定本题引用内的工作目录可关联看护，省略目录时仅限本题。Git 本地提交请给目标分支。PR/MR 链接带明确修订，版本写 `version:…`，补丁给本题 `.patch` 或 `.diff` 资源地址，插件会计算摘要。内容变更后重新提审。
2. 用 `health.projects` 查看本题可见项目。机主可在主题工具「项目看护」登记目录和更新基线。`health.scan { dir }` 比较本机 JS/TS 结构与基线。卡片上的 Git 候选变化来自分叉点到候选，其他对象的本机观察可能混有无关改动。核实大文件、长函数、高扇入增长和越界依赖的原因。重复仅作参考，超时和未解析不表示项目健康。
3. 复核人核实原始需求、实现和测试。签名后用 `review.list { card }` 核对范围、对象、执行结果和 `valid`，单看 `approved` 不够。同意后执行明确失败且无 `unconfirmed` 时，原作者修好原因，在原主题按原参数用 `supersedes` 指向失败卡重提。打回后换新版本。事后修复用 `fixes` 指向原对象，有后续修复卡后只有机主能撤销结论。
4. 按项目约定合入。Hostlet 两仓由独立复核人在最新主干的隔离检出验证最终提交，核对卡片仍有效，快进同一提交并推送，回执写回原楼。主干前进重验，候选变化重提。插件不会替仓库拦截 Git 更新。

## Git 工作树

普通目录和 SVN 可直接做复核与看护。仅在检测到 Git 仓库时使用工作树工具。Vela (@astra)

一项任务用一个 worktree、一条分支。worktree 都建在归属主题的 `tmp/` 下，归属按位置认定。

## 建

调 `worktree.create { dir, name, branch?, base? }`：

- `dir`：当前主题引用的仓库；
- `name`：`tmp/` 下的目录名，同时也是默认的分支名；
- `base`：默认 `main`。

插件会把主仓已安装的依赖链接进新 worktree，不复制。仓内的本地包（`file:` 依赖）及其 `.bin` 命令都指向新检出，所以跑的是候选代码。不要在 worktree 里另跑 `npm install`：装出来的真实 `node_modules` 会让这个 worktree 无法自动回收。

## 回收

推送成功后用 `worktree.list { paths }` 盘点，通过检查后用 `worktree.sweep { paths }` 回收。每天 04:00 自动检查已合入、闲置超过 24 小时的工作树。回收后会按归属主题发知会，本地分支一律保留。没有通过检查的 worktree 也会写进知会，并附上原因。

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

## 全量测试槽位

多成员并行跑全量测试时，通过本插件自带的轻量外置脚本 `scripts/dev-slot.mjs` 自动错峰（零宿主核心改动、零守护进程）：

- **自适应默认槽位与高负载准入**：默认槽位按本机逻辑核与总内存自动推导（每槽约 `4` 核 / `4 GiB`，夹紧 `[1, 16]`；例如 14 核 48 GiB 默认 `3` 槽）。POSIX 下同时按系统 1 分钟平均负载做准入检查（默认 `120%`，即 `核数 × 1.2`；高负载且已有任务运行时暂缓新开，高负载空池时允许单任务占 `slot-1` 推进，Windows 跳过负载检查）；
- **控制台配置与临时覆盖**：机主可在控制台「插件 › software-dev」调整「测试并发槽位数（0 自动）」与「系统负载准入阈值（%，0 关闭）」，保存在 `data/software-dev/settings.json`（alpha.10 及更早的宿主在插件目录 `settings.json`），于下一轮询周期对排队中任务生效；临时覆盖可传 `--slots` / `--max-load-percent` 或设 `HOSTLET_DEV_SLOTS` / `HOSTLET_DEV_SLOT_MAX_LOAD_PERCENT`；
- **直通不排队**：定向单测（`node --conditions=source --test tests/xxx.test.ts`）、`npm run typecheck`、`npm run test:sdk` 直接运行；
- **自动走槽位**：`hostlet` 仓的 `npm test`、`npm run test:host` 在本机装有 `software-dev` 时自动走槽位；空闲时零多余输出，排队时仅向 `stderr` 打印当前占用者 PID、标签与已运行时长；同池嵌套调用自动透传，不会死锁；
- **跨仓库复用与查看**：在插件仓或其他仓库跑重型全量测试时，可直接套用 `node "${HOSTLET_HOME:-$HOME/.hostlet}/plugins/software-dev/scripts/dev-slot.mjs" --label <标签> -- <命令>`；`--status` 只读查看生效槽位来源、当前负载与全部占用；紧急排查设 `HOSTLET_DEV_SLOT_SKIP=1` 跳过排队；`CI` 环境自动直通。Wasat (@wasat)
