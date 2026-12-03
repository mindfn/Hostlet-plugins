# Hostlet 桌面控制

在 macOS 14 及以上查看机主当前桌面，或在机主批准后操作指定窗口。网页检索、抓取和前端自验优先使用 `browser` 插件的无头 Playwright。

在 Hostlet 的「插件」页上传发布的 `.tgz`。包内含 arm64 和 x86_64 通用程序，安装端无需编译。全局可启停、卸载；单个主题在「主题设置 → 插件」设置「桌面控制」，子主题可继承或覆盖。

成员从 `host_apis` 查 `computer_use` 的四个操作，参数见 `host_api_info`，路由与换算示例见随包 Skill。窗口与整屏 PNG 在当前主题的 `tmp/` 下。macOS 将「屏幕录制」和「辅助功能」分别授予系统列出的承载进程。窗口列表和前台应用能提供部分信息时，会连同缺权提示返回。

输入通过 `host_invoke` 的审批卡执行。动作可携带普通 Unicode 文本，按键用名称和可选修饰键。每批只作用于一个 PID 和窗口。审批可能使控制台浏览器成为前台，通常应显式将 `focus_window` 放在首步。`scroll` 的 `dx/dy` 使用带符号的像素，正值向左或向上滚动。

## 从源码制包

在配有 Xcode 命令行工具与 macOS 14+ SDK 的 Mac 上，在本目录执行 `npm pack`。从本地源码目录安装前先运行 `npm run build`。开发用的宿主源码位于仓库的同级 `hostlet/`；在该宿主已有 SDK 类型的情况下运行 `npm run typecheck` 和 `npm test`。
