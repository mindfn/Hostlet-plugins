# 插件起始模板：主题便签

一个最小但完整的 Hostlet 外部插件。它在主题里记简短的便签：成员可以直接读写，删除一条需要机主批准，清空整个主题只有机主能做。下面每一部分都可以直接改成你自己的功能：

| 文件 | 演示的内容 |
|---|---|
| `plugin.yaml` | 清单：ID、双语描述、配置表单（数字、选择、文本、密钥）、控制台目录、入口 |
| `index.ts` | 工厂函数和 `start(ctx)`：按需绑定服务、`entry.group` / `entry.op`、三档权限（`add` / `notes` 用 `agent: true`；`remove` 用 `agent: 'approve'`；`clear` 省略 `agent`，仅机主）、数据目录、现读配置、按查询推送视图（`push.scoped`，改了数据就 `sync()`）、登记随包 Skill |
| `src/notes.ts` | 业务数据存放在 `home.path('data', <id>)`，重装插件不会丢 |
| `console/pdl.json` | 主题视图（`topicViews`，可放主视图或面板）、按查询推送的请求（`pushed`）、文案、小节、列表 |
| `console/view.mjs` | 视图模型（`VM.plugin`）、动作、弹窗、`ui.request` |
| `skills/starter-notes/SKILL.md` | 教成员什么时候调用、怎么调用这些操作 |
| `tests/plugin.test.ts` | 把插件装进临时宿主：成员通过宿主的 `host_invoke` 直接添加、提请删除并由机主在审批卡上批准、被拒绝清空；另外覆盖改配置、控制台片段和 Skill |

## 使用

不要直接修改这个目录。在仓库根目录执行：

```sh
node scripts/new-plugin.mjs my-notes "我的便签"
cd my-notes
npm run typecheck && npm test
```

脚本会把模板复制到 `my-notes/`，并替换插件 ID、包名、控制台命名空间和 Skill 名。之后在 Hostlet 控制台「能力扩展」中选「从目录安装」，选中 `my-notes/`。打开任意主题，在视图切换里选「便签」。

完整契约见 [插件开发指南](../../docs/plugin-development.md)。

生成插件后，把这份 README 改写成你的插件说明：做什么、前置依赖、配置项、怎样安装。
