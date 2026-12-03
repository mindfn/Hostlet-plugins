# Devin 适配器（`adapter-devin`）

通过 `devin acp` 将 Devin CLI 接入 Hostlet，提供：

- 运行中追加输入（`append`）与原生 `.agents/skills` 发现；
- 按目录列举并接管终端里已有的 Devin 会话（筛选空会话、识别进程锁与 PID）；
- 托管账号目录隔离（`XDG_DATA_HOME` / `XDG_CACHE_HOME`）与实时额度查询；
- 结构化账号/服务商异常分类与私有 token 计数补充（标准 `0` 优先）。

## 安装

无需额外 npm 依赖。在 Hostlet 控制台打开「**能力扩展 → 从目录安装**」，选中本目录即可；或打包后上传 `.tgz`。本机需已安装并登录 `devin` CLI（或在「密钥 / 账号」中新建托管账号登录）。

## 验证

```sh
cd ../../hostlet && npm run build
cd ../hostlet-plugins/adapter-devin
npm run typecheck && npm test
```
