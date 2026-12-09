---
name: software-dev
description: 在 Hostlet 里做多成员软件开发时使用：在主题 tmp/ 下建隔离 worktree，合入或打回后盘点并回收已合入的 worktree；复核签名与本地 Git 门禁见插件 README。
---

# 协作开发：隔离 worktree

一项任务用一个 worktree、一条分支。worktree 都建在归属主题的 `tmp/` 下，归属按位置认定。

## 建

调 `worktree.create { dir, name, branch?, base? }`：

- `dir`：当前主题引用的仓库；
- `name`：`tmp/` 下的目录名，同时也是默认的分支名；
- `base`：默认 `main`。

插件会把主仓已安装的依赖链接进新 worktree，不复制。仓内的本地包（`file:` 依赖）及其 `.bin` 命令都指向新检出，所以跑的是候选代码。不要在 worktree 里另跑 `npm install`：装出来的真实 `node_modules` 会让这个 worktree 无法自动回收。

## 回收

合入或打回之后：

1. **先离开**这个 worktree 目录，关掉在里面跑的终端或进程。
2. 调 `worktree.list { paths: [...] }`，逐个看能否回收。不传 `paths` 时，只列出所在主题里闲置超过 24 小时的。
3. 可回收的，调 `worktree.sweep { paths }` 提请回收，**每次都要机主批准**。批准时会再核对一遍，任何一个不满足就整卡不执行，卡上写明原因。部分删除后停下的，结果里会列出已删的路径。
4. 回收后，原分支会保留。确认不再需要时，在主仓执行 `git branch -d <分支>`：Git 会拒绝删除未合入或仍在使用的分支，不要用 `-D`。

能回收的条件：已合入 main；没有未提交、未跟踪或 skip-worktree 的改动；被忽略的内容只有生成的依赖链接；没有锁；里面没有别的 Git 仓库；没有被保留、置顶或挂载；归属主题没有其他进行中的回合或后台作业；没有进程占用。

合入脚本 `merge-loop.sh --apply` 完成后，会列出这次合入涉及的 worktree，再按上面的步骤核对并回收。

## 想留住一个 worktree

对它（或它的上级、子路径）调 `files.retain`，地址写 `res:topic/<主题>/tmp/<name>`；或者执行 `git worktree lock <路径>`。插件从不替你加保留，所以看到保留标记，就当作有人要留着它。

## 定时盘点

插件每天 04:00 盘点一次，只发知会、不删除。时间和开关在「日程」里调整。
