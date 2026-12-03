---
name: computer-use
description: 直接查看机主当前已登录的 macOS 前台界面，或操作浏览器以外的桌面 App。能用无头 Playwright 完成的网页任务优先使用 browser 插件。
---

凡是无头 Playwright（`browser` 插件）能完成的网页查看、检索、抓取或前端自验，一律先用 `browser`。只有任务要求直接查看机主当前已登录的前台界面，或需要操作浏览器之外的桌面 App、跨 App 协作时，才用 `computer-use`。

用 `host_apis` 查 `computer_use`，用 `host_api_info` 读参数，调用走 `host_invoke`。

- 看当前界面用 `inspect`，需要窗口控件标签时加 `tree: true`。用 `windows` 找应用、PID、窗口编号和逻辑边界。看窗口优先给 `screenshot` 传 `windowId`；看整屏可选 `displayId`，默认主屏。打开返回的主题 PNG。
- 窗口图上的点可直接用作 `act` 的 `x/y`。从整屏图取点，用图上的位置加截图全局原点，再减目标窗口全局原点。单位是逻辑点，Retina 也按 1:1 计算。
- 需要真实输入时，一批只选一个目标 PID 和窗口编号，列出 1–8 步动作并说明 `why`。机主点击批准可能使控制台浏览器成为前台。无法保证批准时仍在目标窗口，就把 `{"kind":"focus_window"}` 显式放在首步。切换到另一应用时另提一批。普通文本会显示在卡片上，口令请机主亲自输入。
- 卡片显示「已执行」才算全批完成。遇到锁忙、失焦或部分执行，先根据回执重新观察目标，再判断余下步骤。系统提示缺权时，按提示为承载进程开放相应权限并重试。
