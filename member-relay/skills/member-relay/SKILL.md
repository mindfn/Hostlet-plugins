---
name: member-relay
description: 成员回合失败（如额度用完）后，查看可换凭证与接手人选、请求换凭证或转交工作时使用。
---

# 成员续借

有成员回合失败、需要换凭证或转交工作时用这些操作（组名 `relay`，用 `host_apis`/`host_api_info` 查参数）。

1. 先调 `relay.candidates` 只读查看这件工作可换的授权凭证和可接手的成员及理由。它同时把候选钉住一小段时间，后续省略目标的调用就以这次看到的候选为准。
2. 换凭证：调 `relay.switch_credential`，给出 `memberId`、`topicId`，可省略 `keyId` 用候选第一把，可加 `retry: true` 同时原位重试：这条失败和该成员换之前其余待处理的失败一起重试。换凭证对成员全局生效、旧会话结束、不自动切回。**会发审批卡给机主**，批准后执行；调用后告诉对方在等审批。
3. 转交：调 `relay.handoff`，失败工作给 `replyId`+`turnId`，在做规划给 `planId`（二选一），`to` 可省略用候选第一人。同样需要机主批准。
4. 只用 `relay.candidates` 列出的候选；授权范围不明时不要自行换凭证，转交或通知机主。不要借用其他成员的私人登录。
5. `relay.policies`、`relay.runs` 只读查看策略摘要与执行记录；成员看不到凭证引用细节。
