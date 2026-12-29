# Hostlet 共享浏览器

`browser` 插件通过 Hostlet 的 `tools.mount` 提供 Playwright MCP，宿主与 worker 之间通过父子进程 IPC 通信（无回环 TCP 监听）。

## 两种后端（`backend`）

- **`desktop`（桌面版默认）**：由 Hostlet 桌面壳通过 `entry.desktopBrowser` 注入私有 Unix socket / Windows 命名管道与每启动 32B 密钥。worker 按主题建立绑定的 CDP 连接、按单次工具调用登记 `roots` 文件租约，直接驱动桌面内置浏览器的 `persist:browser` 分区（与外部 Chrome 属于不同登录域），支持可视围观与人工接管登录。自动回收、空闲超时、`browser.restart` 与 `host.restart` 均不会销毁 `persist:browser` 或关闭机主打开/接管的标签，仅回收未接管的超时 Agent 标签与临时分区（`ephemeral-*`）。若桌面浏览器桥未就绪或断开，插件显式报错（Fail-Closed），绝不静默切换回外部 Chrome。
- **`standalone`（非桌面形态自动采用 / 桌面版可手动切换）**：源码、CLI、远程 Web 形态下无 `entry.desktopBrowser`，自动使用外部 Chrome / Playwright Chromium（登录资料保存在 Hostlet 数据目录的 `data/browser/profile`），旧的 `headless` 与 `channel` 配置照常生效。桌面版若希望沿用旧外部 Chrome 登录态或需要独立无头抓取环境，可将 `backend` 手动切换为 `standalone`。

## 安装

使用 Node 24 或更新版本，在插件目录执行 `npm install --omit=dev --no-bin-links`。在 Hostlet 的插件设置中从这个本地目录安装。宿主需要提供 `tools.mount`。

独立浏览器模式默认使用系统安装的 Google Chrome，且以无头模式运行。若选择 Playwright Chromium，在插件源目录执行 `node node_modules/playwright/cli.js install chromium` 安装匹配依赖版本的浏览器。

主题通过 `tools:browser` 控制可用范围。父主题停用后子主题会继承。`GET /api/browser/status` 可查看当前配置、生效后端（`effectiveBackend`）与运行状态；`POST /api/browser/restart` 会重启 worker 进程并在下次调用时重新连接或启动。

独立浏览器模式不连接提供本工具的宿主控制台（按实际监听地址和端口识别）；另起端口的验收宿主和普通网页不受影响。共享工具不提供在浏览器工作进程里执行任意代码的入口；页面内交互仍可用。这不是操作系统沙箱。

## 开发验证

在同级的 `hostlet` 源码目录运行 `npm run build` 生成 SDK 类型，再在本仓执行 `npm run typecheck` 与 `npm test`。测试覆盖父子 IPC、Playwright `ConnectionTransport` 打包契约、桌面桥接 Fail-Closed 与双主题隔离、以及标签页与子进程生命周期，可在无 Chrome 环境运行。

### 宿主要求

需要支持 `ctx.when` 的 Hostlet（桌面内置浏览器直连需要同时提供 `entry.desktopBrowser` 的 Hostlet 桌面版）。浏览器工具随工具服务挂载和撤回，管理接口可独立启动。 Dex (@codex)、Wasat (@wasat)
