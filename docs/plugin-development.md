# 写一个 Hostlet 插件

这份指南给想为 Hostlet 写外部插件的人，也给替你写插件的 Coding Agent（Claude Code、Codex 等）。内容按宿主当前的契约写成，起点是 [`templates/plugin-starter`](../templates/plugin-starter/)：一个能直接安装、带测试的「主题便签」插件。

## 5 分钟跑通

```sh
# 两个仓库放在同一个父目录下
git clone https://github.com/mindfn/hostlet.git
git clone https://github.com/mindfn/hostlet-plugins.git
cd hostlet && npm ci && npm run build && cd ..

cd hostlet-plugins
node scripts/new-plugin.mjs my-notes "我的便签"   # 复制模板并改名
cd my-notes
npm run typecheck && npm test                    # 测试会把插件装进临时宿主再调用
```

然后在 Hostlet 控制台打开「能力扩展」，选「从目录安装」，选中 `my-notes/`。打开任意主题，在视图切换里选「便签」。

改完代码后，从插件页更新这个插件（对应操作 `host.plugin_update`）。宿主会从原目录重新同步代码并热重载这个插件，不用重启宿主。

## 一个插件包里有什么

```
my-notes/
├── plugin.yaml          # 清单：ID、名称、配置表单、控制台目录、入口
├── index.ts             # 入口：导出工厂函数，返回 { name, start }
├── src/                 # 业务代码
├── console/
│   ├── pdl.json         # 界面声明：视图、插槽、请求、文案
│   └── view.mjs         # 浏览器一侧：视图模型和动作
├── skills/<name>/SKILL.md  # 随包 Skill：教成员怎么用这个插件
├── tests/               # node --test
├── package.json
└── tsconfig.json
```

宿主按 `index.js`、`index.mjs`、`index.ts` 的顺序找入口，或者用 `runtime.entrypoint` 指定。TypeScript 只能用可擦除语法（不能有 `enum`、参数属性、`namespace`），宿主直接运行源码。

## plugin.yaml

```yaml
pluginId: my-notes          # 小写字母、数字、点、下划线、连字符
version: 0.1.0
hostlet: '>=0.1.0-alpha.9' # 与 package.json engines.hostlet 严格相同
name: 我的便签
description:                # 也可以只写一个字符串
  default: 在主题里记便签。
  translations: { zh: 在主题里记便签。, en: Keep notes in a topic. }
console: console            # 可选，指向 pdl.json 所在目录
topicSwitch: true           # 可选，允许按主题关闭
steps:                      # 可选，插件页上的使用步骤
  - text: 在主题视图里选择「便签」。
configuration:              # 可选，宿主据此画设置表单
  - { key: maxNotes, kind: number, label: 上限, default: 50, minimum: 1, maximum: 500, integer: true }
  - { key: order, kind: select, label: 顺序, default: newest, options: [{ value: newest, label: 最新在前 }, { value: oldest, label: 最早在前 }] }
  - { key: token, kind: secret, label: 访问令牌, required: false }
runtime:
  entrypoint: index.ts
```

新发布包的 `package.json` 也要声明同一条 `engines.hostlet`。宿主用它和当前源码或安装包的版本做 `semver.satisfies` 校验，空版本不会当成通配符。官方目录会保留尚未声明该字段的旧包，声明后的包必须让 `package.json`、`plugin.yaml` 与已发布 npm tarball 三处一致。

- 配置项的 `kind`：`string`、`number`、`url`、`boolean`、`select`、`list`、`member`、`map`、`secret`、`records`、`operation`。`requiredWhen` 可以让一项在另一项取某值时必填。
- `secret` 不能写默认值。宿主把它存在 `secrets/<id>.json`，插件用 `ext.secrets.get(key)` 读。其余配置存在 `data/<id>/settings.json`，用 `ext.config.get(key)` 读。`plugins/<id>/` 只放安装包，更新时整个替换，不要往里写数据；更新和普通卸载都保留 `data/<id>/`。
- 需要长期维护一个专属主题时，声明 `topic: { title, summary, pinned?, view? }`，启动时用 `ext.topic()` 取。不要自己建顶层主题，不要保存主题编号，也不要按标题去找主题。

## 入口与生命周期

```ts
import { object, type ExternalPluginContext, type Home, type Plugin } from 'hostlet/sdk';

export default function plugin(home: Home, ext: ExternalPluginContext): Plugin {
  return {
    name: ext.id,
    start(ctx) {
      const entry = ctx.get('entry');
      ctx.effect(entry.group('my_notes', '读写主题便签'));
      ctx.effect(entry.op({ /* 见下一节 */ }));
    },
  };
}
```

- 通过 `ctx` 注册的东西，以及交给 `ctx.effect(dispose)` 的撤销函数，会在停用、卸载和热重载时由宿主自动撤掉。插件不需要自己清理。
- `ext.dir` 是安装包目录，覆盖安装时会整体替换。业务数据写到 `home.path('data', ext.id, ...)`，这个目录在重装后仍然保留。
- 每次用到时才读取的配置，保存后立即生效。只在启动时读一次的配置（连接、子进程参数），要监听变化并请宿主重启插件：

  ```ts
  ctx.on('config.changed', ({ scope }) => { if (scope === `plugin:${ext.id}`) ext.reload(); });
  ```

  插件自己运行时写入的配置不要触发 `reload`，否则会反复重启。
- `hostlet/sdk` 在运行时解析到宿主进程里的 SDK，不需要安装。其他 npm 运行时依赖要随包交付，比如构建时打进包里，或者在包目录执行 `npm ci --omit=dev`。

## 让成员能调用：操作（`entry.op`）

一个操作只声明一次，宿主同时把它做成 HTTP 接口、控制台可调用的请求，以及成员可发现的能力。

```ts
ctx.effect(entry.op({
  name: 'my_notes.add',                  // <组名>.<操作名>，组名只用小写字母、数字、下划线
  about: '在当前主题添加一条便签。',        // 成员看到的说明
  input: object({ topicId: { type: 'string' }, text: { type: 'string' } }, ['topicId', 'text']),
  topic: 'topicId',                      // 成员调用时自动填入它所在的主题
  http: ['POST', '/api/plugins/my-notes/notes'],
  agent: true,
  run({ topicId, text }, caller) { /* caller.member 是调用的成员，机主调用时为空 */ },
}));
```

`agent` 决定谁能调用：

| 取值 | 含义 |
|---|---|
| `true` | 成员可以直接调用 |
| `'approve'` | 成员可以请求，机主在审批卡上批准后才执行；用 `approval()` 写清楚审批卡上的内容 |
| 省略 | 只有机主（控制台或带 Origin 的本机请求）能调用 |

成员先用 `host_apis` 找到操作组，再用 `host_api_info` 读参数，最后用 `host_invoke` 调用。只有调用频率很高、需要直接出现在工具列表里的操作，才加 `tool: { server, name }`。参数错误抛 `ArgsError`，其他按状态码抛 `HttpError`。

## 随包 Skill

把给成员看的使用说明放在 `skills/<name>/SKILL.md`，然后在 `start` 里登记：

```ts
ctx.when('skills', (skills) => skills.registerDir(join(ext.dir, 'skills')));
```

Skill 从人会怎么开口写起：先查什么，参数怎么推出来，调用之后怎么读结果、怎么回复。只有在缺少会改变目标或权限范围的信息时才追问。

## 控制台界面（PDL）

`console/pdl.json` 声明界面，宿主按插件登记和撤销。常用字段：

- `ns` 和 `i18n`：文案命名空间。视图里用 `t:<ns>.<key>` 引用。
- `topicViews`：可以放进主题主视图（`main`）或工作台面板（`panel`）的视图。
- `requests`：GET 请求。路径相对于 `/api/plugins/<pluginId>/`。`query` 里可以用 `host:currentTopic.id` 等宿主数据。优先写 `pushed: "<id>.<视图>"`：控制台只读一次，之后宿主按这条查询把整份视图推过来，断线重连时再读（后端见下）。`invalidateOn` 是旧写法：列出的事件一到，开着的视图就整页重新读取，只在没法按查询推送时用。
- `views`：视图由块组成，`vm` 指向 `view.mjs` 里的视图模型。
- `inserts`：往宿主已有的锚点插入控件，比如在输入框附件按钮旁加一个按钮。

`console/view.mjs` 默认导出 `function (ui)`，返回 `{ models, actions, changes, conditions, dispose }`。这些名字都绑定在 `plugin:<id>/` 命名空间下，视图里的 `vm`、按钮的 `act`、选择框的 `change`、显示条件 `when` 都用这个命名空间引用。视图模型里用 `VM.plugin('<id>', { data: '<请求名>' })` 读请求结果；写操作用 `ui.request(method, path, body)`，弹窗用 `ui.dialog({ title, fields, on })`。后端把视图做成 `push.scoped('<id>.<视图>', { list: (scope) => [视图(scope 里的查询)] })`，读视图的 op 返回 `(await scoped.read(queryScope(args)))[0]`（`queryScope` 来自 `hostlet/sdk`，和控制台给请求算的范围一致）；改了数据就 `scoped.sync()`，开着这条查询的控制台就收到新的整份视图。`list` 每次同步都会跑，不要放有副作用的操作（例如顺手触发远程刷新）。模板 `templates/plugin-starter` 就是这样写的。

界面写法有几条约定：

- 页面或分栏顶层用 `head`，页面里的小节用 `section`。不要把页面级的 `head` 放进弹窗、`box` 或 `section` 里。
- 只读的键值用 `kv`，带控件的配置行用 `settings`。
- 说明文字放进 `help`（显示成 `?` 悬停提示），不要在正文里堆说明段落。
- 先用组件库里已有的控件。插件自己的图标和处理器用 `ui.key(name)` 或 `plugin:<id>/` 命名。
- 列表要独立滚动时声明 `scroll: true`，并保证从列表到页面容器一路都是可收缩的 flex 纵列（`display: flex; flex-direction: column; min-height: 0`）。

## 测试与交付

- 模板里的 `tests/plugin.test.ts` 用 Hostlet 源码里的 `testHost()` 起一个临时宿主，像「从目录安装」那样安装插件，再调用它的操作、检查控制台片段和 Skill。新插件照这个方式测，能同时覆盖清单解析、依赖启动和权限声明。
- 界面改动在隔离宿主上实际点一遍：`HOSTLET_PORT=4190 node bin/hostlet.js --home /tmp/hostlet-try`（在 hostlet 目录执行），然后从目录安装你的插件。不要拿日常使用的宿主做实验。
- 提交前确认没有个人路径、令牌、聊天记录或真实账号进入仓库和测试夹具。

## 边界：什么该做成插件

Hostlet 的核心只负责主题、成员、消息、回合和插件运行时。凡是某个场景、某个外部服务或某种界面需要的能力，都做成插件，通过服务、钩子、操作和事件与核心组合。如果你发现插件必须改动核心才能实现，先开 Issue 说明需要什么通用能力，不要在插件里绕过宿主的接口。

### 服务与撤回

核心服务由 `ctx.get('entry')` 等接口取得。插件同时启动，不能假设其他插件已经就绪。持续注册用 `ctx.when('schedule', schedule => schedule.register(task, actor))`，将撤回函数返回给宿主。日程停用时宿主撤回任务，服务回来后重新注册。单次操作可用 `ctx.when('schedule')` 读取当前服务，缺失时返回 `undefined`。不要在启动时等待其他插件。Dex (@codex)
