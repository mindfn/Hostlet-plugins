# member-relay 成员续借

成员回合失败后，可以手动或按**机主批准的策略**自动执行三件事之一：换一把已授权的凭证、把工作转交给健康成员、原位重试。失败本身不分原因，自动策略只看成员当前所用模型的额度池是否已满（`issue.quotaFull`），不读报错原文。设计见 RFC《成员续借》。

## 安装

在控制台「插件」面板里按目录安装（Install from directory，需机主批准），或由机主调 `host.plugin_install`（`source: { kind: 'local-directory', path }`）。依赖宿主 SDK 的 `memberHealth.status` 与 `quotaWindowsFor`（额度窗口按模型分池）。

安装后没有默认启用的策略：必须用 `relay.policy_save` 整组提交并由机主在审批卡上批准才开始工作。

## 边界

- **授权硬边界**：只使用机主显式授权、且机主确认服务商允许的凭证（`grants`）。登记了、协议兼容、属于同一个宿主都不等于授权。授权以**整个成员在所有主题的工作**为单位，不是单个主题。不借用其他成员的私人登录，不读取任何密钥值、环境变量或登录文件；托管账号必须显式核实隔离（`isolationVerified`），未核实一律拒绝。
- **换凭证是全局的**：`members.save` 改 key 后旧账号的会话结束、新凭证开新会话，**不自动切回**。成员在任何主题（含当前）跑回合时拒绝切换。
- **转交只在失败之后**：不做按消息编号的提前转交，失败回复留在原楼。没有「延迟重试」动作：重试只有原地立即重试。
- **策略只是自动调用**：`switch_credential`、`handoff`、`candidates` 都可以由人或成员单独调用（成员调用需机主批准）。
- 复核工作绝不转给作者或其同系列成员，作者不明时不自动转交；绑定待决复核卡的成员只通知机主、不自动替换。
- 演练模式（`dryRun`）只记录建议，不改成员、不重试、不计数。

## 策略与授权的写法

`relay.policy_save` 一次整组替换，任何修改（含启用、关演练）都要机主重新批准：

```jsonc
{
  "policies": [{
    "id": "ann-quota", "enabled": true, "dryRun": false,
    "when": { "path": "issue.quotaFull", "equals": true },
    "actions": [
      { "kind": "switch_credential", "retry": true },
      { "kind": "handoff", "preferMemberIds": ["mem_…"] },
      { "kind": "notify" }
    ],
    "guard": { "memberIds": ["mem_…"], "maxAttemptsPerReply": 2, "cooldownSeconds": 300 }
  }],
  "grants": [{
    "memberId": "mem_…", "keyId": "key_…",
    "workload": "该成员在全部主题的所有工作",
    "providerPermitted": true
  }]
}
```

策略条件可读 `member.id`、`member.adapter`、`issue.quotaFull`（失败成员所用模型的额度池此刻是否已满；读不到额度时为 `null`）、`issue.reason`（失败原文，仅供展示，不要据此判断原因）、`issue.topicId`、`topic.id`。每次处理只在有策略覆盖时读一次该成员的额度。

动作按顺序尝试：前一个生效就不再做后面的；什么都不生效落到最后一个（通常是 `notify`）。`guard` 必须至少限定成员、客户端或主题之一才能启用。

## 操作

| 操作 | 说明 |
|---|---|
| `relay.policy_save` | 整组替换策略与授权（`agent: approve`，`loosen: owner`）。批准后插件以机主身份执行 |
| `relay.candidates` | 只读：现算一件工作可换的授权凭证、可接手的成员及排序理由 |
| `relay.switch_credential` | 换凭证（可指定 `keyId`/`model`），可选 `retry` 原位重试：这条失败连同该成员换之前其余待处理的失败一起重试；没有失败时不可 retry |
| `relay.handoff` | 失败工作（`replyId`+`turnId`）或在做规划（`planId`）转交 |
| `relay.policies` / `relay.runs` | 只读：策略摘要（成员看不到凭证引用）与最近执行记录 |
| `relay.work` | 只读（机主）：一个主题里未处理的失败、可接手成员与在做规划 |

## 候选排序

接手成员：先 `preferMemberIds`，再同模型系列（`models` 服务的系列有交集），再按编号。复核场景相反：排除作者全部系列，作者不明不自动转交。接手者必须能看到工作的全部出处（原楼、线程、上下文、关联规划源头），看不到私密出处的一律排除。凭证候选：仅授权引用，排除当前凭证、成员所用模型的池已满（本地快照，不探测）、未登录或未验证隔离的托管账号。接手成员同样按各自模型的池排除额度已满者，所以与失败成员同账号、但跑在另一个池上的成员仍可接手。

## 数据

`data/member-relay/` 下：`policies.json`（冻结 bundle + 批准摘要）、`attempts.json`（按 replyId 的 `{turnId,count}` 计数，重启不清零）、`switches.json`（冷却）、`runs.json`（脱敏执行记录，封顶 100 条）。不存任何凭据内容。

## 测试

```sh
npm run typecheck && npm test
```

测试使用隔离的 `testHost()` 与假适配器/假 key，不接触真实账号。

### 宿主要求

需要支持 `ctx.when` 的 Hostlet。成员健康服务就绪后才启用策略监听。服务缺席时仍可查看配置。 Dex (@codex)
