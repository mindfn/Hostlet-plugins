# 回声测试适配器（`adapter-echo`）

无需外部 CLI、不消耗模型 token 的轻量测试适配器，用于本地试用和验证 Hostlet 的回合、追加、工具调用、权限卡与上下文阈值流程。

支持在消息行首使用控制指令：

- `!say <文本>`：按指定正文回复（`(at)` 会替换为 `@`）
- `!slow <毫秒>`：放慢流式吐字间隔，便于验证运行中追加或打断
- `!tool`：模拟一次工具调用步骤
- `!ask`：发出权限确认卡，批准后继续，拒绝则回合失败
- `!fail`：主动以失败结束回合
- `!where`：回复当前实例工作目录
- `!context <已用> <总量>`：上报指定上下文用量
- `!key`：回显当前使用的凭据协议、地址与模型（不回显密钥）

## 安装

无需额外 npm 依赖。在 Hostlet 控制台打开「**能力扩展 → 从目录安装**」，选中本目录即可。

## 验证

```sh
cd ../../hostlet && npm run build
cd ../hostlet-plugins/adapter-echo
npm run typecheck && npm test
```
