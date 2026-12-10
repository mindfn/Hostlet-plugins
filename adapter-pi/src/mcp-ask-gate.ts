import { randomUUID } from 'node:crypto';
import type { AskOption, CardItem, InstanceEvent } from 'hostlet/sdk';

export type AskDecision = 'allow' | 'reject' | 'canceled';

export interface ApprovalRequest {
  turnId: string;
  server: string;
  tool: string;
  input: unknown;
  signal?: AbortSignal;
}

const STANDARD_ASK_OPTIONS: AskOption[] = [
  { id: 'allow_once', label: '允许这一次', kind: 'allow_once' },
  { id: 'allow_always', label: '本次会话都允许', kind: 'allow_always' },
  { id: 'reject_once', label: '拒绝', kind: 'reject_once' },
];

const MAX_INPUT_PREVIEW = 1200;

function formatInputPreview(input: unknown): string {
  try {
    const raw = JSON.stringify(input ?? {}, null, 2);
    return raw.length > MAX_INPUT_PREVIEW ? `${raw.slice(0, MAX_INPUT_PREVIEW)}\n…（已截断）` : raw;
  } catch {
    return String(input);
  }
}

/**
 * Session-scoped approval gate for external MCP tools (`McpServer.external === true`).
 * Emits Hostlet standard `ask` events (`allow_once` / `allow_always` / `reject_once`),
 * supports synchronous `a2a.autoAllow` resolution, and cleanly drains all pending asks
 * on `interrupt()` or `stop()`.
 */
export class McpAskGate {
  private readonly emit: (event: InstanceEvent) => void;
  private readonly allowAlways = new Set<string>();
  private readonly pending = new Map<string, { scopeKey: string; settle: (decision: AskDecision) => void }>();

  constructor(emit: (event: InstanceEvent) => void) {
    this.emit = emit;
  }

  private keyOf(server: string, tool: string): string {
    return `${server}\0${tool}`;
  }

  request(req: ApprovalRequest): Promise<AskDecision> {
    const scopeKey = this.keyOf(req.server, req.tool);
    if (this.allowAlways.has(scopeKey)) return Promise.resolve('allow');
    if (req.signal?.aborted) return Promise.resolve('canceled');

    const askId = `ask_${randomUUID()}`;
    return new Promise<AskDecision>((resolve) => {
      let settled = false;
      const finish = (decision: AskDecision) => {
        if (settled) return;
        settled = true;
        this.pending.delete(askId);
        req.signal?.removeEventListener('abort', onAbort);
        resolve(decision);
      };
      const onAbort = () => finish('canceled');

      // Register before emitting so synchronous `a2a.autoAllow` answers settle immediately.
      this.pending.set(askId, { scopeKey, settle: finish });
      req.signal?.addEventListener('abort', onAbort, { once: true });

      const details: Pick<CardItem, 'fields' | 'code'> = {
        fields: [
          { label: '外部 MCP 服务', value: req.server },
          { label: '工具', value: req.tool },
        ],
        code: { label: '参数', text: formatInputPreview(req.input) },
      };

      this.emit({
        type: 'ask',
        turn: req.turnId,
        askId,
        title: `允许调用外部工具 ${req.server}/${req.tool}？`,
        options: STANDARD_ASK_OPTIONS,
        details,
      });
    });
  }

  answer(askId: string, optionId: string): boolean {
    const entry = this.pending.get(askId);
    if (!entry) return false;
    if (optionId === 'allow_always') {
      this.allowAlways.add(entry.scopeKey);
      entry.settle('allow');
      return true;
    }
    if (optionId === 'allow_once') {
      entry.settle('allow');
      return true;
    }
    entry.settle('reject');
    return true;
  }

  cancelAll(): void {
    for (const entry of [...this.pending.values()]) {
      entry.settle('canceled');
    }
    this.pending.clear();
  }

  get pendingCount(): number {
    return this.pending.size;
  }
}
