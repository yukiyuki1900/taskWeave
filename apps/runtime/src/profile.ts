import type { ExecutionSpec, ExecutionTarget, PinnedReference, TaskKind } from '@taskweave/contracts';
import { configHash, parseConfig, sha256, TaskWeaveError } from '@taskweave/core';
import type { ArtifactFiles, ModelProvider } from '@taskweave/core/ports';
import type { RuntimeResolver } from '@taskweave/core';
import type { RuntimeConfig } from '@taskweave/core/types';
import { CompatibleProvider, DemoProvider, localServices, TaskStore } from '@taskweave/adapters';

export interface ModelProfile { type: 'demo' | 'compatible'; providerId: string; baseUrl?: string; model?: string }
export function profile(kind: TaskKind, demo: boolean): { model: ModelProfile; provider: ModelProvider } {
  const provider = demo ? new DemoProvider(kind) : new CompatibleProvider({
    baseUrl: process.env.TASKWEAVE_BASE_URL || 'https://api.deepseek.com/v1',
    model: process.env.TASKWEAVE_MODEL || 'deepseek-flash', apiKey: process.env.TASKWEAVE_API_KEY || ''
  });
  return { provider, model: demo ? { type: 'demo', providerId: provider.id } : { type: 'compatible', providerId: provider.id,
    baseUrl: process.env.TASKWEAVE_BASE_URL || 'https://api.deepseek.com/v1', model: process.env.TASKWEAVE_MODEL || 'deepseek-flash' } };
}
const agent = (kind: TaskKind) => ({ type: 'builtin', version: 1, kind, managed: true });
async function put(files: ArtifactFiles, space: string, value: unknown): Promise<PinnedReference> {
  const saved = await files.put(space, Buffer.from(JSON.stringify(value)));
  return { id: saved.sha256, version: '1', sha256: saved.sha256 };
}
export async function pinProfile(files: ArtifactFiles, space: string, kind: TaskKind, config: RuntimeConfig, demo: boolean) {
  return { agent: await put(files, space, agent(kind)), model: await put(files, space, profile(kind, demo).model), executionConfig: await put(files, space, parseConfig(config)) };
}
export class LocalRuntimeResolver implements RuntimeResolver {
  constructor(private readonly files: ArtifactFiles, private readonly demo: boolean) {}
  async resolve(target: ExecutionTarget, spec: ExecutionSpec, directory: string) {
    if (spec.resources.length || spec.checkpoint) throw new TaskWeaveError('RUNTIME_RESOURCE_UNSUPPORTED', '当前 Runtime 仅支持内置 Agent、复制目录和固定配置；不导入外部资源或新执行检查点');
    const read = async (pin: PinnedReference) => {
      if (pin.id !== pin.sha256 || pin.version !== '1') throw new TaskWeaveError('RUNTIME_PROFILE_MISMATCH', '执行配置引用不受当前宿主支持');
      return JSON.parse(Buffer.from(await this.files.read(target.spaceId, pin.sha256)).toString('utf8')) as unknown;
    };
    const agentValue = await read(spec.agent); const modelValue = await read(spec.model);
    const config = parseConfig(await read(spec.executionConfig));
    const expected = profile(spec.task.kind, this.demo);
    if (sha256(JSON.stringify(agentValue)) !== sha256(JSON.stringify(agent(spec.task.kind)))
      || sha256(JSON.stringify(modelValue)) !== sha256(JSON.stringify(expected.model))
      || configHash(config) !== spec.executionConfig.sha256) throw new TaskWeaveError('RUNTIME_PROFILE_MISMATCH', '宿主模型或执行配置与固定版本不一致');
    // TaskStore supplies only the existing per-workspace lock. Runtime checkpoints/receipts are SQLite backed.
    return { provider: expected.provider, config, services: localServices, lock: await TaskStore.open(directory) };
  }
}
