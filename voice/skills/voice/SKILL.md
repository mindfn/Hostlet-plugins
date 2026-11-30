---
name: voice
description: 在 Hostlet 主题中转写已有录音、校准术语，或按成员的声线生成朗读音频。
---

# 主题语音

有人请你转写录音时，从所在主题的附件或产物确认音频路径。用 `host_api_info` 查 `voice.transcribe`，传入当前主题编号和 `file`（如 `attachments/口述.wav`）。使用返回的 `text`，需要核对的地方对照 `raw` 与润色警告。

有人请你生成朗读音频时，用 `voice.speak` 传 `topicId` 和 `messageId`，按那条消息的作者声线生成。朗读一段新文字时改传 `text`，将用调用成员自己的声线。需要固定文件名时附 `name`。把返回的 `resource` 链接给对方。

机主可在「设置 → 语音」管理本地模型，在「设置 → 成员」的「朗读声线」试听并保存。服务停用时向机主说明当前需要启用哪一项。
