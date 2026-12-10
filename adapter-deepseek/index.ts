import { acpClientPlugin, type AcpRpcError } from 'hostlet/adapter-kit';
import * as sdk from 'hostlet/sdk';

export default acpClientPlugin(
  sdk,
  {
    id: 'deepseek',
    title: 'DeepSeek',
    command: 'dsh',
    args: ['--profile', 'acp'],
    memberTemplate: { name: 'DeepSeek' },
    skillsDir: '.dsh/skills',
    textBeforeTools: 'progress',
    loadError(_data: Record<string, unknown>, error?: AcpRpcError) {
      if (error?.code === -32602 && error.message?.startsWith('Invalid params: session is not resumable: ')) {
        return new sdk.SessionGoneError(error.message);
      }
    },
    failure(_data, error) {
      if (error?.code !== -32603 || !error.message) return;
      // The ACP reply drops the provider status and code. Match only messages owned by dsh.
      if (
        error.message.startsWith('Internal error: turn failed: llm-deepseek: no API key for provider route "deepseek-official";') ||
        error.message.startsWith('Internal error: turn failed: Sign in to DeepSeek to use the account provider.')
      ) return 'account';
    },
  },
  '通过 dsh --profile acp 接入官方 DeepSeek Harness。沿用 dsh 的本地凭据与会话，显示工具步骤和上下文占用。',
);
