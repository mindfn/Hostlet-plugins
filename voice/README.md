# 语音输入与朗读

可选的外部插件：输入框旁录音转文字（带术语校准），消息悬停条上朗读，成员可调用 `voice.transcribe` / `voice.speak`。只组合宿主已有能力：PDL insert 放按钮，`entry.op` 开放操作，控制台 SSE 的 `turn.ended` 驱动自动朗读，云端密钥走「密钥」页。

## 服务商

| 用途 | 选项 | 说明 |
| --- | --- | --- |
| 语音转文字 | 关闭（默认）/ 本机 whisper.cpp / OpenAI / Gemini | 本机需 `brew install whisper-cpp`、ffmpeg 和一个 ggml 模型 |
| 朗读 | macOS 系统语音（默认）/ OpenAI | 系统语音免费、不联网 |
| 模型润色 | OpenAI / Anthropic / Gemini 协议的密钥 | 默认关闭 |

云端服务在设置里填「云端密钥」：密钥页里一条 API 密钥的名字。

## 校准

转写后依次做两步，各自可关：

1. 术语表：成员名和 `@名` 自动加入；「艾特 某某」变成 `@handle`；设置里的术语每行一条，`正写` 或 `错写1, 错写2 => 正写`。
2. 模型润色：只改同音字、错别字和标点，润色后再过一遍术语表。

## 开发

```sh
npm run typecheck
npm test   # 测试经 tests/sdk-loader.mjs 把 hostlet/sdk 解析到同级 hostlet 源码
```
