import { execFile } from 'node:child_process';
import { statfsSync } from 'node:fs';
import { totalmem } from 'node:os';
import { HttpError, onPath } from 'hostlet/sdk';

export const BGE_MODEL = 'BAAI/bge-small-zh-v1.5';
export const MLX_DEFAULT_MODEL = 'mlx-community/Qwen3-Embedding-0.6B-4bit-DWQ';
export const CPU_QWEN_MODEL = 'Qwen/Qwen3-Embedding-0.6B-Q';
export const E5_MODEL = 'intfloat/multilingual-e5-large';
const GIB = 1024 ** 3;

export const BACKENDS = {
  fastembed: { label: 'fastembed ONNX', venv: 'venv', runtime: ['fastembed==0.9.1', 'socksio==1.0.0'] },
  // 0.0.5 provides Qwen3 with Transformers 4. 0.1.0 requires Transformers 5.
  mlx: { label: 'MLX GPU', venv: 'venv-mlx', runtime: ['mlx', 'mlx-embeddings==0.0.5', 'transformers<5', 'huggingface-hub[hf_xet]<1.0', 'socksio==1.0.0'] },
} as const;
export type EmbedBackend = keyof typeof BACKENDS;
type Device = { os: NodeJS.Platform; arch: string };
type Capacity = { memoryGB: number; diskGB: number };
type Model = Capacity & { id: string; about: string; sizeGB: number; dimensions: number; contextTokens: number; recommendedMemoryGB?: number };

const bge: Model = { id: BGE_MODEL, about: '轻量中文模型', sizeGB: 0.09, dimensions: 512, contextTokens: 512, memoryGB: 2, diskGB: 1 };
const jina: Model = { id: 'jinaai/jina-embeddings-v2-base-zh', about: '中英双语，支持较长的文本输入', sizeGB: 0.64, dimensions: 768, contextTokens: 8192, memoryGB: 4, diskGB: 2 };
const APPLE_MODELS: Model[] = [
  { id: MLX_DEFAULT_MODEL, about: 'Qwen3 轻量多语言模型', sizeGB: 0.4, dimensions: 1024, contextTokens: 32768, memoryGB: 2, diskGB: 1 },
  { id: 'mlx-community/Qwen3-Embedding-4B-4bit-DWQ', about: 'Qwen3 多语言模型', sizeGB: 2.5, dimensions: 2560, contextTokens: 32768, memoryGB: 8, diskGB: 3, recommendedMemoryGB: 32 },
  { id: 'mlx-community/Qwen3-Embedding-8B-4bit-DWQ', about: 'Qwen3 多语言模型', sizeGB: 5, dimensions: 4096, contextTokens: 32768, memoryGB: 16, diskGB: 6, recommendedMemoryGB: 48 },
  bge, jina,
];
const CPU_MODELS: Model[] = [
  bge, jina,
  { id: CPU_QWEN_MODEL, about: 'Qwen3 多语言模型，支持较长的文本输入', sizeGB: 1.12, dimensions: 1024, contextTokens: 32768, memoryGB: 8, diskGB: 2 },
  { id: 'sentence-transformers/paraphrase-multilingual-mpnet-base-v2', about: '多语言模型', sizeGB: 1, dimensions: 768, contextTokens: 512, memoryGB: 4, diskGB: 2 },
  { id: E5_MODEL, about: '多语言检索模型，CPU 推理较慢', sizeGB: 2.24, dimensions: 1024, contextTokens: 512, memoryGB: 8, diskGB: 4 },
];

export const supportsMlx = ({ os, arch }: Device): boolean => os === 'darwin' && arch === 'arm64';
export const defaultModel = (device: Device): string => supportsMlx(device) ? MLX_DEFAULT_MODEL : BGE_MODEL;
export const backendOf = (model: string): EmbedBackend => model.startsWith('mlx-community/') ? 'mlx' : 'fastembed';

export function checkModel(model: string, device: Device): void {
  if (!/^[\w][\w.-]*\/[\w][\w.-]*$/.test(model)) throw new HttpError(400, '模型 ID 请使用组织名/模型名');
  if (backendOf(model) === 'mlx' && !supportsMlx(device)) throw new HttpError(400, 'MLX 模型需要 Apple Silicon Mac，请选择 fastembed 支持的模型');
}

export async function detectDevice(): Promise<Device> {
  const { platform: os, arch } = process;
  if (os !== 'darwin' || arch === 'arm64') return { os, arch };
  // Translated Node on Apple Silicon can still read the hardware flag.
  const appleSilicon = await new Promise<boolean>((resolve) => {
    execFile('/usr/sbin/sysctl', ['-n', 'hw.optional.arm64'], { timeout: 1000 }, (_error, stdout) => resolve(stdout.trim() === '1'));
  });
  return { os, arch: appleSilicon ? 'arm64' : arch };
}

export function diskFreeGB(path: string): number {
  const disk = statfsSync(path);
  return disk.bavail * disk.bsize / GIB;
}

export function modelOptions(device: Device & Capacity, model: string) {
  const apple = supportsMlx(device);
  const models = apple ? APPLE_MODELS : CPU_MODELS;
  const fits = (option: Capacity) => device.memoryGB >= option.memoryGB && device.diskGB >= option.diskGB;
  const preferred = apple ? MLX_DEFAULT_MODEL : device.memoryGB >= 16 ? CPU_QWEN_MODEL : BGE_MODEL;
  const recommended = models.find((option) => option.id === preferred && fits(option)) ?? models.find(fits);
  return models.map(({ recommendedMemoryGB, ...option }) => {
    const backend = backendOf(option.id);
    const label = backend === 'mlx' ? 'MLX GPU' : 'ONNX CPU';
    const hint = !fits(option) ? '本机内存或可用磁盘低于建议值'
      : recommendedMemoryGB ? label + ' · 建议 ' + recommendedMemoryGB + ' GB 以上内存' : label;
    return { ...option, backend, hint, current: option.id === model, recommended: option.id === recommended?.id };
  });
}

export async function embedPreview(path: string, model: string, installed: boolean, device: Device) {
  const memoryGB = totalmem() / GIB;
  const diskGB = diskFreeGB(path);
  const [uv, python3] = await Promise.all([onPath('uv'), onPath('python3')]);
  return {
    model, installed,
    environment: { ...device, uv, python3, memoryGB: Math.round(memoryGB * 10) / 10, diskGB: Math.round(diskGB * 10) / 10 },
    models: modelOptions({ ...device, memoryGB, diskGB }, model),
    customHint: supportsMlx(device)
      ? '可输入 mlx-community 下的 MLX 文本嵌入模型，或 fastembed 0.9.1 支持的模型 ID。'
      : '输入 fastembed 0.9.1 已支持的文本嵌入模型 ID（组织名/模型名）。',
  };
}
