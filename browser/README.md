# Hostlet 共享浏览器

`browser` 插件通过 Hostlet 的 `tools.mount` 提供 Playwright MCP。首次调用工具时启动共享浏览器，同一主题的成员可以接力操作标签页。登录资料保存在 Hostlet 数据目录的 `data/browser/profile`。

## 安装

使用 Node 24 或更新版本，在插件目录执行 `npm install --omit=dev --no-bin-links`。在 Hostlet 的插件设置中从这个本地目录安装。宿主需要提供 `tools.mount`。

默认使用系统安装的 Google Chrome，且以无头模式运行。若选择 Playwright Chromium，在插件源目录执行 `node node_modules/playwright/cli.js install chromium` 安装匹配依赖版本的浏览器。

主题通过 `tools:browser` 控制可用范围。父主题停用后子主题会继承。手动登录时可关闭无头模式并调用一次浏览器工具，登录后改回配置即可。`GET /api/browser/status` 可查看运行状态。`POST /api/browser/restart` 会关闭当前浏览器，下一次工具调用会重新启动。

## 开发验证

从同级的 `tools-mount` 宿主工作区运行 `npm run build` 生成 SDK 类型，再在本仓执行 `npm run typecheck` 与 `npm test`。测试以替身覆盖标签页和子进程生命周期，可以在无 Chrome 环境运行。
