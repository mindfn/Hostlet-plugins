import { Agent, type AgentEvent, type AgentMessage, type StreamFn } from '@earendil-works/pi-agent-core';
import { createAssistantMessageEventStream, type AssistantMessage, type Model, type ProviderResponse, type TextContent, type ToolResultMessage, type UserMessage } from '@earendil-works/pi-ai';
import { configuredContextWindow, keyedModel } from 'hostlet/adapter-kit';
import type { ApiKey, Instance, InstanceContext, StartInput, TurnInput } from 'hostlet/sdk';
import { JsonlSessionStore } from './jsonl-session-store.ts';
import { classifyProviderFailure, redactSecret } from './key-error-classifier.ts';
import { McpAskGate } from './mcp-ask-gate.ts';
import { connectMcpToolbox, type ConnectedMcpToolbox, type ConnectMcpOptions } from './mcp-bridge.ts';
import { buildPiModel, fourProtocolStreamFn, type SupportedPiApi } from './model-bridge.ts';

const DEFAULT_MAX_STEPS = 50;
const SESSION_MAX_AGE_MS = 15 * 24 * 60 * 60 * 1000;
const APPROX_CHARS_PER_TOKEN = 3.5;

export interface PiInstanceDependencies {
  sessionsDir: string;
  streamFn?: StreamFn;
  connectServer?: ConnectMcpOptions['connectServer'];
  maxSteps?: number;
}

interface ActiveTurn {
  id: string;
  steps: number;
  aborted: boolean;
  ended: boolean;
  lastResponse?: ProviderResponse;
  lastAssistant?: AssistantMessage;
  stepLimitHit?: boolean;
}

type PersistedMessage = UserMessage | AssistantMessage | ToolResultMessage;

function isPersistableMessage(message: AgentMessage): message is PersistedMessage {
  const role = (message as { role?: string }).role;
  if (role === 'user' || role === 'toolResult') return true;
  if (role === 'assistant') {
    const assistant = message as AssistantMessage;
    // Do not persist failed or aborted partial assistant messages so resume stays clean.
    return assistant.stopReason !== 'error' && assistant.stopReason !== 'aborted';
  }
  return false;
}

function estimateMessageTokens(message: AgentMessage): number {
  try {
    return Math.ceil(JSON.stringify(message).length / APPROX_CHARS_PER_TOKEN);
  } catch {
    return 128;
  }
}

/**
 * Last-resort overflow guard when a single turn's tool outputs exceed `contextWindow`
 * before Hostlet's `handoff` plugin triggers between turns. Drops oldest non-system
 * messages along complete assistant(toolCall) + toolResult group boundaries and prepends
 * an explicit truncation notice so context is never dropped silently.
 */
export function pruneOverflowMessages(
  messages: AgentMessage[],
  contextWindow: number,
  systemPromptChars = 0,
): AgentMessage[] {
  const budget = Math.max(4096, Math.floor(contextWindow * 0.92) - Math.ceil(systemPromptChars / APPROX_CHARS_PER_TOKEN));
  const systemPrefix: AgentMessage[] = [];
  const body: AgentMessage[] = [];
  for (const msg of messages) {
    if ((msg as { role?: string }).role === 'system') systemPrefix.push(msg);
    else body.push(msg);
  }

  let total = body.reduce((sum, msg) => sum + estimateMessageTokens(msg), 0);
  if (total <= budget || body.length <= 2) return messages;

  // Group assistant messages with their immediately following toolResult messages so pairs stay intact.
  const groups: AgentMessage[][] = [];
  for (let i = 0; i < body.length; i++) {
    const msg = body[i]!;
    const role = (msg as { role?: string }).role;
    if (role === 'assistant') {
      const group: AgentMessage[] = [msg];
      while (i + 1 < body.length && (body[i + 1] as { role?: string }).role === 'toolResult') {
        group.push(body[++i]!);
      }
      groups.push(group);
    } else {
      groups.push([msg]);
    }
  }

  let droppedGroups = 0;
  let droppedMessages = 0;
  while (groups.length > 1 && total > budget) {
    const removed = groups.shift()!;
    droppedGroups += 1;
    droppedMessages += removed.length;
    total -= removed.reduce((sum, msg) => sum + estimateMessageTokens(msg), 0);
  }

  if (droppedGroups === 0) return messages;
  const notice: UserMessage = {
    role: 'user',
    content: `[上下文兜底裁剪说明：因本轮上下文接近模型窗口上限（${contextWindow} tokens），已从最早历史移除 ${droppedMessages} 条消息（保留完整工具调用对）。]`,
    timestamp: Date.now(),
  };
  return [...systemPrefix, notice, ...groups.flat()];
}

function formatToolResultOutput(result: unknown): string {
  if (!result || typeof result !== 'object') return result == null ? '' : String(result);
  const rec = result as { content?: Array<TextContent | { type: string; mimeType?: string }> };
  if (Array.isArray(rec.content)) {
    return rec.content
      .map((block) => (block.type === 'text' && 'text' in block ? String(block.text) : `[${block.type}]`))
      .join('\n');
  }
  try {
    return JSON.stringify(result);
  } catch {
    return String(result);
  }
}

function safeJsonStringify(value: unknown): string {
  try {
    return JSON.stringify(value ?? {});
  } catch {
    return String(value);
  }
}

export function createPiInstance(ctx: InstanceContext, deps: PiInstanceDependencies): Instance {
  const store = new JsonlSessionStore<PersistedMessage>({
    sessionsDir: deps.sessionsDir,
    onWarning: (msg) => ctx.log(msg),
  });
  const askGate = new McpAskGate((event) => ctx.emit(event));
  const maxSteps = deps.maxSteps ?? DEFAULT_MAX_STEPS;

  let sessionId = '';
  let key: ApiKey | undefined;
  let model: Model<SupportedPiApi> | undefined;
  let configuredModelId = '';
  let systemPrompt = '';
  let toolbox: ConnectedMcpToolbox | undefined;
  let agent: Agent | undefined;
  let unsubscribe: (() => void) | undefined;

  let activeTurn: ActiveTurn | undefined;
  let stopped = false;

  const endTurn = (
    turnId: string,
    outcome: 'completed' | 'failed' | 'canceled',
    extra?: { error?: string; failure?: 'network' | 'account' | 'provider'; retryAt?: number },
  ) => {
    if (!activeTurn || activeTurn.id !== turnId || activeTurn.ended) return;
    activeTurn.ended = true;
    const finalized = activeTurn;
    activeTurn = undefined;
    ctx.emit({
      type: 'turn_end',
      turn: finalized.id,
      outcome,
      ...(extra?.error !== undefined ? { error: extra.error } : {}),
      ...(extra?.failure !== undefined ? { failure: extra.failure } : {}),
      ...(extra?.retryAt !== undefined ? { retryAt: extra.retryAt } : {}),
    });
  };

  const handleAgentEvent = (event: AgentEvent) => {
    const turn = activeTurn;
    if (!turn || turn.ended) return;

    switch (event.type) {
      case 'turn_start':
        turn.steps += 1;
        if (turn.steps > maxSteps) {
          turn.stepLimitHit = true;
          agent?.abort();
        }
        break;

      case 'message_update': {
        const inner = event.assistantMessageEvent;
        if (inner.type === 'text_delta' && inner.delta) {
          ctx.emit({ type: 'text', turn: turn.id, delta: inner.delta });
        } else if (inner.type === 'thinking_delta' && inner.delta) {
          ctx.emit({ type: 'thinking', turn: turn.id, delta: inner.delta });
        }
        break;
      }

      case 'tool_execution_start':
        ctx.emit({
          type: 'tool',
          turn: turn.id,
          id: event.toolCallId,
          phase: 'start',
          name: event.toolName,
          input: safeJsonStringify(event.args),
        });
        break;

      case 'tool_execution_end':
        ctx.emit({
          type: 'tool',
          turn: turn.id,
          id: event.toolCallId,
          phase: 'end',
          name: event.toolName,
          output: formatToolResultOutput(event.result),
          failed: event.isError,
        });
        break;

      case 'message_end': {
        const msg = event.message;
        if (isPersistableMessage(msg)) {
          store.append(sessionId, [msg]);
        }
        if ((msg as { role?: string }).role === 'assistant') {
          const assistant = msg as AssistantMessage;
          turn.lastAssistant = assistant;
          const reportedModel = assistant.responseModel || assistant.model || configuredModelId;
          if (reportedModel) {
            ctx.emit({
              type: 'model',
              turn: turn.id,
              model: reportedModel,
              ...(configuredModelId ? { configuredModel: configuredModelId } : {}),
            });
          }
          const u = assistant.usage;
          if (u && (u.input > 0 || u.output > 0 || u.cacheRead > 0 || u.cacheWrite > 0 || u.totalTokens > 0)) {
            const totalInput = u.input + u.cacheRead + u.cacheWrite;
            ctx.emit({
              type: 'usage',
              turn: turn.id,
              usage: {
                inputTokens: totalInput,
                outputTokens: u.output,
                cachedReadTokens: u.cacheRead,
                cachedWriteTokens: u.cacheWrite,
                totalTokens: u.totalTokens || totalInput + u.output,
                contextUsed: totalInput,
                contextSize: model?.contextWindow ?? 0,
              },
              turnOutputTokens: u.output,
            });
          }
        }
        break;
      }

      default:
        break;
    }
  };

  const cleanup = async () => {
    askGate.cancelAll();
    if (unsubscribe) {
      unsubscribe();
      unsubscribe = undefined;
    }
    if (agent) {
      agent.abort();
      agent = undefined;
    }
    if (toolbox) {
      const current = toolbox;
      toolbox = undefined;
      await current.close();
    }
  };

  return {
    async start(input: StartInput): Promise<string> {
      if (!input.key) {
        throw new Error(`${ctx.member.name} 使用 Pi（内置）适配器，需要在成员「编辑」里绑定 API 密钥`);
      }
      await cleanup();
      stopped = false;

      // Best-effort rotation of expired sessions (> 15 days idle).
      try {
        store.archiveExpired(SESSION_MAX_AGE_MS);
      } catch {
        // Non-fatal maintenance.
      }

      const chosenModel = keyedModel(input.options, ctx.member.name);
      const customWindow = configuredContextWindow(input.options);
      const piModel = buildPiModel({
        key: input.key,
        modelId: chosenModel,
        ...(customWindow !== undefined ? { configuredContextWindow: customWindow } : {}),
      });

      const isNewSession = !input.sessionId;
      const loadedMessages: PersistedMessage[] = input.sessionId ? store.load(input.sessionId) : [];
      const activeSessionId = input.sessionId ?? store.createId();

      const connectedToolbox = await connectMcpToolbox({
        servers: input.mcpServers,
        cwd: input.cwd,
        log: (msg) => ctx.log(msg),
        ...(deps.connectServer ? { connectServer: deps.connectServer } : {}),
      });

      sessionId = activeSessionId;
      key = input.key;
      model = piModel;
      configuredModelId = chosenModel;
      systemPrompt = input.systemPrompt ?? '';
      toolbox = connectedToolbox;

      const rawStreamFn = deps.streamFn ?? fourProtocolStreamFn;
      const guardedStreamFn: StreamFn = (targetModel, context, options) => {
        if (options?.signal?.aborted || activeTurn?.aborted || activeTurn?.stepLimitHit || stopped) {
          const abortedStream = createAssistantMessageEventStream();
          const abortedMsg: AssistantMessage = {
            role: 'assistant',
            api: targetModel.api,
            provider: targetModel.provider,
            model: targetModel.id,
            content: [],
            usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
            stopReason: 'aborted',
            timestamp: Date.now(),
          };
          queueMicrotask(() => {
            abortedStream.push({ type: 'error', reason: 'aborted', error: abortedMsg });
          });
          return abortedStream;
        }
        return rawStreamFn(targetModel, context, options);
      };

      const createdAgent = new Agent({
        initialState: {
          systemPrompt,
          model: piModel,
          tools: connectedToolbox.tools,
          messages: loadedMessages,
        },
        streamFn: guardedStreamFn,
        // Never fall back to process.env.*_API_KEY; only use Hostlet-provided StartInput.key.
        getApiKey: () => key?.apiKey,
        // Do not impersonate the standalone pi CLI.
        identity: { attribution: null },
        sessionId: activeSessionId,
        onResponse: (response) => {
          if (activeTurn) activeTurn.lastResponse = response;
        },
        transformContext: async (messages) => pruneOverflowMessages(messages, piModel.contextWindow, systemPrompt.length),
        finishTurn: () => {
          const turn = activeTurn;
          if (!turn || turn.aborted || turn.ended || stopped) {
            return { action: 'end' };
          }
          if (turn.steps >= maxSteps) {
            turn.stepLimitHit = true;
            return { action: 'end' };
          }
          return undefined;
        },
        beforeToolCall: async (toolCtx, signal) => {
          const turn = activeTurn;
          if (!turn || turn.ended || turn.aborted) {
            return { block: true, reason: '回合已取消', terminate: true };
          }
          if (turn.steps >= maxSteps) {
            turn.stepLimitHit = true;
            return { block: true, reason: `已达到单轮最大步数上限（${maxSteps}）`, terminate: true };
          }
          const meta = toolbox?.metaByToolName.get(toolCtx.toolCall.name);
          if (!meta || !meta.external) return undefined;

          const decision = await askGate.request({
            turnId: turn.id,
            server: meta.serverName,
            tool: meta.originalToolName,
            input: toolCtx.args,
            ...(signal ? { signal } : {}),
          });
          if (decision === 'allow') return undefined;
          if (decision === 'canceled') return { block: true, reason: '工具审批已取消', terminate: true };
          return { block: true, reason: `用户拒绝执行外部工具 ${meta.serverName}/${meta.originalToolName}` };
        },
      });

      unsubscribe = createdAgent.subscribe(handleAgentEvent);
      agent = createdAgent;

      if (isNewSession) {
        ctx.emit({ type: 'session', id: activeSessionId });
      }
      return activeSessionId;
    },

    send(input: TurnInput): void {
      if (!agent || !key || stopped) {
        ctx.emit({ type: 'turn_end', turn: input.turnId, outcome: 'failed', error: 'Pi 实例尚未启动或已停止' });
        return;
      }
      const turn: ActiveTurn = {
        id: input.turnId,
        steps: 0,
        aborted: false,
        ended: false,
      };
      activeTurn = turn;

      const userMessage: UserMessage = {
        role: 'user',
        content: input.text,
        timestamp: Date.now(),
      };

      void agent.prompt(userMessage).then(
        () => {
          if (turn.ended) return;
          if (turn.stepLimitHit) {
            endTurn(turn.id, 'failed', { error: `超过单轮最大步数上限（${maxSteps}）` });
            return;
          }
          if (turn.aborted) {
            endTurn(turn.id, 'canceled');
            return;
          }
          const last = turn.lastAssistant;
          if (last?.stopReason === 'aborted') {
            endTurn(turn.id, 'canceled');
            return;
          }
          if (last?.stopReason === 'error') {
            const classified = classifyProviderFailure({
              message: last.errorMessage ?? '模型调用失败',
              ...(turn.lastResponse ? { status: turn.lastResponse.status, headers: turn.lastResponse.headers } : {}),
              apiKey: key?.apiKey,
            });
            endTurn(turn.id, 'failed', {
              error: classified.message,
              ...(classified.failure ? { failure: classified.failure } : {}),
              ...(classified.retryAt !== undefined ? { retryAt: classified.retryAt } : {}),
            });
            return;
          }
          endTurn(turn.id, 'completed');
        },
        (error: unknown) => {
          if (turn.ended) return;
          if (turn.aborted) {
            endTurn(turn.id, 'canceled');
            return;
          }
          const classified = classifyProviderFailure({
            error,
            ...(turn.lastResponse ? { status: turn.lastResponse.status, headers: turn.lastResponse.headers } : {}),
            apiKey: key?.apiKey,
          });
          endTurn(turn.id, 'failed', {
            error: redactSecret(classified.message, key?.apiKey),
            ...(classified.failure ? { failure: classified.failure } : {}),
            ...(classified.retryAt !== undefined ? { retryAt: classified.retryAt } : {}),
          });
        },
      );
    },

    async interrupt(): Promise<void> {
      const turn = activeTurn;
      if (turn) {
        turn.aborted = true;
      }
      askGate.cancelAll();
      agent?.abort();
      if (agent) {
        await agent.waitForIdle().catch(() => {});
      }
      if (turn && !turn.ended) {
        endTurn(turn.id, 'canceled');
      }
    },

    answer(askId: string, optionId: string): void {
      askGate.answer(askId, optionId);
    },

    async stop(): Promise<void> {
      stopped = true;
      const turn = activeTurn;
      if (turn) {
        turn.aborted = true;
      }
      askGate.cancelAll();
      const runningAgent = agent;
      runningAgent?.abort();
      if (runningAgent) {
        await runningAgent.waitForIdle().catch(() => {});
      }
      if (turn && !turn.ended) {
        endTurn(turn.id, 'canceled', { error: '实例已停止' });
      }
      await cleanup();
    },
  };
}
