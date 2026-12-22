# Hostlet 桌面控制

在 macOS 14 及以上查看机主当前桌面，或在机主批准后操作指定窗口。网页检索、抓取和前端自验优先使用 `browser` 插件的无头 Playwright。

在 Hostlet 的「插件」页上传发布的 `.tgz`。包内含 arm64 和 x86_64 通用程序，安装端无需编译。全局可启停、卸载；单个主题在「主题设置 → 插件」设置「桌面控制」，子主题可继承或覆盖。

成员从 `host_apis` 查 `computer_use` 的四个操作，参数见 `host_api_info`，路由、换算与人工接管礼仪见随包 Skill：

- `computer_use.windows`：列出显示器与当前空间可见的普通窗口。
- `computer_use.inspect`：读取当前前台或指定窗口（同时传 `pid` 和 `windowId`，后台只读不抢焦点）的信息与焦点控件；传 `tree: true` 或 `query` 关键字时以 BFS 返回扁平精简的可见 AX 控件表（含窗口相对坐标、稳定标识符与动作），密码控件（`AXSecureTextField`）只报角色与位置。
- `computer_use.screenshot`：截取主屏、所选显示器或指定窗口到当前主题 `tmp/`，默认输出轻量化 JPEG（`quality` 40–95，默认 80），需要无损细节时传 `format: "png"`。
- `computer_use.act`：经机主审批卡逐批执行（`agent: 'approve'`、`loosen: 'owner'`，不支持常驻免批）。每批 1–8 步，支持 `focus_window`、`move`、`click`、`double_click`、`scroll`、`type`、`key`、`wait`、`wait_for`。指针与滚动支持 `{ x, y }` 坐标或声明式语义 `target`（控件级防遮挡校验，截断时不误判唯一），支持 `after: { tree?, query?, screenshot? }` 在整批成功后于同一审批楼内附带外部引文回传最新状态。

列窗口和未带 `tree`/`query` 的 `inspect` 只检查已有权限。首次截图（含 `after.screenshot`）会向 macOS 请求屏幕录制权限，显式读取辅助功能树或执行已批准的输入会请求辅助功能权限。请按系统提示确认；之前拒绝过，或系统提示已关闭时，可以在「系统设置 → 隐私与安全性」找到对应条目并授权，再重试所需操作。

## 从源码制包

在配有 Xcode 命令行工具与 macOS 14+ SDK 的 Mac 上，在本目录执行 `npm pack`。从本地源码目录安装前先运行 `npm run build`。开发用的宿主源码位于仓库的同级 `hostlet/`；在该宿主已有 SDK 类型的情况下运行 `npm run typecheck` 和 `npm test`。
