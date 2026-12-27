# 远程接入

在手机浏览器或主屏 PWA 中使用本机 Hostlet。**已配对设备与本机控制台具有完整机主权限**，包括终端、审批和设备管理。只配对自己控制的设备。

## 安装

需要 Node.js 24 或更高版本，以及支持插件覆盖安装、`hostlet/sdk` 和 `entry.dispatch` 的 Hostlet。在本机控制台进入「设置 → 扩展能力」，从官方插件目录或按 npm 包名 `@hostlet-plugins/remote-access` 一键安装（本地开发时也可选择本仓库的 `remote-access` 目录，或在该目录运行 `npm pack` 并上传生成的 `.tgz`）。包内已包含二维码生成器和许可，无需另装 npm 依赖。

安装并启用后打开「设置 → 远程接入」。首次安装通道默认关闭。「服务」可修改网关端口（默认 4180）和可选的配对口令。公网代理只接网关，保持本机宿主端口 4170 私有。

## 从内置版升级

1. 保留本机控制台。在仍有内置版的宿主上安装同名插件，确认覆盖。切换时连接可能短暂断开。
2. 在「能力扩展」确认外部版本已启动。核对原通道、地址、口令开关和设备列表，并用已配对的手机重开原地址。确认恢复后再升级宿主，沿用原有 Home 和访问地址。
3. 如覆盖有问题，在旧宿主卸载覆盖版即可回到内置版。新版宿主卸载后入口消失，可在本机重新安装。若已先升级宿主，也可直接从本机补装。

插件沿用 `data/remote-access/` 中的通道、设备和口令摘要。无需导出凭据或重新配对仍然有效的设备。停用会断开连接，保留设备记录。需要取消授权时请在设备列表撤销。

## 选择一个通道

| 通道 | 前置条件与设置 |
| --- | --- |
| Cloudflare | 将 `cloudflared` 加入宿主 PATH，授权自己的域名，选择已有隧道或确认创建子域。使用 HTTPS。 |
| 局域网 | 选择本机网卡地址，同网手机通过 HTTP 访问。只在可信网络使用，HTTP 下无离线页。 |
| 公网服务器 | 使用可免交互登录的 SSH。空 Linux 服务器可经确认安装 Caddy 和证书，需要可用的 80、443 端口和管理员权限。已有 nginx/Caddy 时可只设置 SSH 反向转发，接入原 HTTPS 地址。 |

已有反代的 HTTPS 响应头必须允许控制台的同源 iframe。`/works/view.html` 查看器和产物预览框依赖它们嵌入控制台页面。不要设置 `X-Frame-Options: DENY` 或 `Content-Security-Policy: frame-ancestors 'none'`，否则远程打开产物会白屏。需要加固时使用 `X-Frame-Options: SAMEORIGIN` 或 `frame-ancestors 'self'`。设置页的只读检查会对命中的 nginx/Caddy 站点给出非阻塞告警。写在单独 `include` 片段文件里的响应头，检查读不出来，所以没有告警不代表没有问题。

SSH 或 `cloudflared` 进程在网络波动、休眠唤醒等瞬态异常下退出时，插件保持本机网关端口并按指数退避（2 秒起、上限 60 秒、稳定连接 60 秒后重置）自动重连，设置页可随时「立即重连」或「断开通道」；遇到 SSH 认证被拒、主机指纹校验失败或缺少凭据等永久性错误时自动停止重连并提示排查。

## 配对与排查

启动通道后生成二维码。扫码仅打开 `/pair`，在手机上输入本机显示的 8 位码和已配置的口令。配对码 5 分钟有效，使用、更换或连续输错 5 次后失效。iOS 上建议先用 Safari 将 HTTPS 配对页添加到主屏幕，再从主屏图标打开并输入配对码。也可以选择仅在当前浏览器中使用。

成员只能通过 `remote.status` 查看通道和脱敏诊断。机主在设置中查看完整状态。停用插件后可在本机恢复。涉及旧版宿主管理的口令或临时隧道时，可在此目录运行 `node scripts/drop-remote-access-key.ts /absolute/hostlet-home` 或 `node scripts/drop-remote-quick-channel.ts /absolute/hostlet-home` 预览清理。仅在确认需要且旧宿主已停止后加 `--apply`。普通内置版迁移无需运行这些脚本。

## 开发

将 `hostlet` 和 `hostlet-plugins` 放在同一父目录。先在宿主执行 `npm ci` 和 `npm run build`，再在本目录执行 `npm run typecheck` 和 `npm test`。集成测试使用临时 Home、回环端口和模拟通道。

## English

Install `@hostlet-plugins/remote-access` from the Official Catalog or by npm package name under **Settings → Extensions** in the local Hostlet console on Node.js 24+ (for local development, you can also install this directory or its `npm pack` archive). Open **Settings → Remote access**. Choose a trusted LAN (HTTP), a Cloudflare tunnel (requires cloudflared), or your own HTTPS server over SSH. The channel starts off on a fresh installation. Keep the core port private. Unexpected SSH or `cloudflared` exits automatically reconnect with exponential backoff (2s up to 60s, reset after 60s of stability), while permanent authentication or host-key errors stop retrying until fixed.

An existing HTTPS proxy must allow the same-origin iframe used by `/works/view.html` and artifact previews. Do not set `X-Frame-Options: DENY` or `Content-Security-Policy: frame-ancestors 'none'`, or remote artifact pages will be blank. Use `X-Frame-Options: SAMEORIGIN` or `frame-ancestors 'self'` when you need this protection. The read-only inspection in Settings gives a non-blocking warning for matching nginx/Caddy sites. Response headers set in separate `include` files are not read, so no warning does not prove the proxy is safe.

**Paired devices have full owner permissions.** Scan the QR code, then enter the five-minute pairing code and optional passphrase. For an iOS Home Screen app, add the HTTPS page to the Home Screen before entering the code. Revoke lost devices in Settings.

If you already use the built-in gateway, install this package over it from the local console first. Allow for a brief interruption. Verify the existing channel and paired phone before upgrading Hostlet. Keep the same Home and origin. On the old host, removing the override restores the built-in version.
