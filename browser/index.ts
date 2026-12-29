import type { ExternalPluginContext, Home, MountedServer, Plugin, ProbedTool, ToolCaller } from 'hostlet/sdk';
import { BrowserProcess } from './src/browser-process.ts';
import type { BrowserBackendKind, BrowserSettings } from './src/browser-process.ts';
import { isRequest, rpcError } from './src/loopback-transport.ts';
import type { Reply } from './src/loopback-transport.ts';
import { initialize, openPlaywright } from './src/playwright-mcp.ts';
import type { Connection } from './src/playwright-mcp.ts';

const unsafeTool = 'browser_run_code_unsafe';

export default function browser(home: Home, ext: ExternalPluginContext): Plugin {
  return {
    name: 'browser',
    group: '给成员的工具',
    start(ctx) {
      const entry = ctx.get('entry');
      const topics = ctx.get('topics');
      ctx.on('config.changed', ({ scope }: { scope?: string }) => {
        if (scope === `plugin:${ext.id}`) ext.reload?.();
      });
      const config = ext.config.all();
      const settings: BrowserSettings = {
        backend: (config.backend as BrowserBackendKind | undefined) ?? 'desktop',
        headless: config.headless as boolean,
        channel: config.channel as BrowserSettings['channel'],
        idleTimeoutMinutes: config.idleTimeoutMinutes as number,
      };
      const manager = new BrowserProcess(settings, home.path('data', 'browser', 'profile'), entry.url, {
        desktopBrowser: entry.desktopBrowser,
      });
      let metadata: Promise<Connection> | undefined;
      let catalog: ProbedTool[] = [];
      const discovery = () => metadata ??= openPlaywright(() => [], async () => {
        throw new Error('Browser discovery cannot start Chrome');
      }).catch((error: unknown) => {
        metadata = undefined;
        throw error;
      });

      const dispatch = async (body: unknown, caller: ToolCaller | undefined, protocolVersion?: string): Promise<Reply | undefined> => {
        if (!isRequest(body)) return rpcError(null, -32600, 'Invalid JSON-RPC request');
        if (body.id === undefined) return undefined;
        const { id, method, params } = body;
        try {
          switch (method) {
            case 'initialize': {
              const requested = (params as { protocolVersion?: unknown } | undefined)?.protocolVersion;
              const reply = await initialize(await discovery(), typeof requested === 'string' ? requested : protocolVersion);
              if ('error' in reply) return { ...reply, id };
              const result = reply.result as { capabilities: { tools: Record<string, unknown> } };
              // The host's stateless MCP endpoint has no server-notification stream.
              return { ...reply, id, result: { ...result, capabilities: { ...result.capabilities, tools: { listChanged: false } } } };
            }
            case 'tools/list': {
              const reply = await (await discovery()).request(method, params);
              if ('error' in reply) return { ...reply, id };
              const result = reply.result as { tools: ProbedTool[] };
              catalog = result.tools.filter(({ name }) => name !== unsafeTool);
              return { ...reply, id, result: { ...result, tools: catalog } };
            }
            case 'ping':
              return { ...await (await discovery()).request(method), id };
            case 'tools/call': {
              const name = (params as { name?: unknown } | undefined)?.name;
              if (typeof name !== 'string' || !name) return rpcError(id, -32602, 'Missing tool name');
              if (name === unsafeTool) return rpcError(id, -32602, 'This tool is not available in the shared browser');
              const { topicId, member } = caller!; // tools refuses calls from probe tokens before dispatch.
              const topic = topics.get(topicId);
              if (!topic || topic.deletedAt !== null || topic.archivedAt !== null) return rpcError(id, -32000, 'This topic is unavailable');
              return await manager.call({
                topicId, binding: JSON.stringify([topicId, member.id]), protocolVersion,
                roots: [topic.dir, ...topics.refsOf(topicId).map(({ path }) => path)], call: { ...body, id },
              });
            }
            default:
              return rpcError(id, -32601, `Method not found: ${method}`);
          }
        } catch (error) {
          return rpcError(id, -32000, error instanceof Error ? error.message : String(error));
        }
      };

      const mounted: MountedServer = {
        plugin: ctx.name,
        tools: () => catalog,
        async handle(body, caller, { protocolVersion }) {
          if (!Array.isArray(body)) return dispatch(body, caller, protocolVersion);
          if (!body.length) return rpcError(null, -32600, 'Empty JSON-RPC batch');
          const replies = (await Promise.all(body.map((request) => dispatch(request, caller, protocolVersion)))).filter(Boolean);
          return replies.length ? replies : undefined;
        },
      };
      ctx.effect(() => manager.stop());
      ctx.effect(async () => { if (metadata) await (await metadata).close(); });
      ctx.when('tools', (tools) => tools.mount(ctx.name, mounted));
      ctx.effect(entry.group('browser', '共享浏览器运行状态'));
      ctx.effect(entry.op({
        name: 'browser.status', about: '查看共享浏览器当前状态。',
        http: ['GET', '/api/browser/status'], run: () => manager.status(),
      }));
      ctx.effect(entry.op({
        name: 'browser.restart', about: '重启共享浏览器工作进程，下次调用时重新连接或启动并沿用已保存的登录资料。',
        http: ['POST', '/api/browser/restart'],
        async run() {
          await manager.restart();
          return manager.status();
        },
      }));
    },
  };
}
