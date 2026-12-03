import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Mock } from 'vitest';

import { ContentStore } from '../../../src/adapters/fs/content-store.js';
import { createPathLockManager } from '../../../src/adapters/fs/lock.js';
import { toDiskPath } from '../../../src/adapters/fs/path.js';
import { FakeLlmProvider } from '../../helpers/fake-llm-provider.js';
import { openDatabase, runMigrations } from '../../../src/adapters/sqlite/database.js';
import { MemoryLinkRepository } from '../../../src/adapters/sqlite/memory-link-repository.js';
import type { ArchiveMeta, MemoryDiff, MemoryOperationsFile } from '../../../src/domain/archive.js';
import { ComemError } from '../../../src/domain/errors.js';
import type { LlmOptions, LlmPrompt, LlmResult } from '../../../src/domain/llm.js';
import type { Logger } from '../../../src/domain/log.js';
import type { MemoryTypeSchema } from '../../../src/domain/memory-type.js';
import { casesMemoryType } from '../../../src/domain/memory-types/cases.js';
import { experiencesMemoryType } from '../../../src/domain/memory-types/experiences.js';
import { eventsMemoryType } from '../../../src/domain/memory-types/events.js';
import { preferencesMemoryType } from '../../../src/domain/memory-types/preferences.js';
import { profileMemoryType } from '../../../src/domain/memory-types/profile.js';
import type { BatchOperation } from '../../../src/domain/merge-op.js';
import type { ContentPart, SessionMessage } from '../../../src/domain/session.js';
import type { DirectorySummary } from '../../../src/domain/summary.js';
import { Uri } from '../../../src/domain/uri.js';
import {
  CommitPipeline,
  type StepContext,
  type StepContextPorts,
} from '../../../src/services/commit/pipeline.js';
import { ArchiveSummaryStep } from '../../../src/services/commit/steps/archive-summary.js';
import { DreamerStep } from '../../../src/services/commit/steps/dreamer.js';
import type { DreamerDiffArchive } from '../../../src/services/dreamer/archive-diff.js';
import {
  type ExperiencePorts,
} from '../../../src/services/dreamer/experience.js';
import { validateExperienceEvidence } from '../../../src/services/dreamer/experience-evidence.js';
import { DreamerService } from '../../../src/services/dreamer/service.js';
import {
  EXTRACT_RESULT_KEY,
  isMemoryExtractResult,
  MemoryExtractStep,
  type MemoryExtractStepDeps,
  type MemoryExtractResult,
} from '../../../src/services/commit/steps/memory-extract.js';
import {
  MemoryMergeStep,
  MERGE_RESULT_KEY,
  type MemoryMergeStepDeps,
} from '../../../src/services/commit/steps/memory-merge.js';
import { SummaryInvalidateStep } from '../../../src/services/commit/steps/summary-invalidate.js';
import { LlmService } from '../../../src/services/llm.js';
import {
  listCurrentMemories,
  MemoryService,
  type MemoryRecord,
  type MemoryServicePorts,
} from '../../../src/services/memory.js';
import { MemoryLinkService } from '../../../src/services/memory-link.js';
import { entitiesMemoryType } from '../../../src/domain/memory-types/entities.js';

const SCOPE = 'comem://user/alice';
const ARCHIVE = `${SCOPE}/sessions/sess_1/history/archive_001`;
const CODE_STYLE = `${SCOPE}/memories/preferences/code-style.md`;
const UPDATED_AT = '2026-11-08T00:00:00.000Z';

let dataDir: string;
let store: ContentStore;
let logger: Logger;
let memory: MemoryService;
let locks: ReturnType<typeof createPathLockManager>;
let linkDb: DatabaseSync;
let linkService: MemoryLinkService;
let writeSpy: Mock<(uri: Uri, text: string) => Promise<unknown>>;

beforeEach(async () => {
  dataDir = await mkdtemp(join(tmpdir(), 'comem-steps-'));
  logger = createLogger();
  store = new ContentStore({ dataDir, logger });
  locks = createPathLockManager({ dataDir, logger });
  linkDb = openDatabase(':memory:');
  runMigrations(linkDb);
  linkService = new MemoryLinkService({
    repository: new MemoryLinkRepository({ db: linkDb, logger }),
    logger,
  });
  writeSpy = vi.fn(async (uri: Uri, text: string) =>
    store.writeBytes(uri, Uint8Array.from(Buffer.from(text, 'utf8'))),
  );
  memory = createMemoryService();
});

/**
 * 真实 `MemoryService`（真实 `ContentStore` + 真实路径锁）。
 *
 * `search` 可换：经验归纳的预取依赖它返回「已有经验」的命中，默认空数组等于
 * 「这条 scope 下没有已有经验」。
 */
function createMemoryService(
  find: MemoryServicePorts['search']['find'] = async () => [],
): MemoryService {
  return new MemoryService({
    filesystem: {
      read: async (uri) => ({ text: Buffer.from(await store.readBytes(uri)).toString('utf8') }),
      write: writeSpy,
      stat: (uri) => store.stat(uri),
      remove: (uri) => store.remove(uri),
      list: (uri) => store.list(uri),
    },
    locks,
    search: { find },
    logger,
    autoApprove: false,
  });
}

afterEach(async () => {
  linkDb.close();
  await rm(dataDir, { recursive: true, force: true });
});

function createLogger(): Logger {
  const logger: Logger = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  };
  return logger;
}

function createMeta(): ArchiveMeta {
  return {
    archiveId: 'archive_001',
    phase1: {
      status: 'ready',
      messagesSha256: 'sha',
      archivedMessageIds: [],
      retainedMessageIds: [],
    },
    stepsDone: [],
    skippedSteps: [],
    taskId: 'task_1',
  };
}

function createContext(overrides: Partial<StepContext> = {}): StepContext {
  return {
    archiveUri: Uri.parse(ARCHIVE),
    scopeUri: Uri.parse(SCOPE),
    messages: [message('source', 'user', [{ kind: 'text', text: '我偏好 TypeScript。' }])],
    meta: createMeta(),
    latestArchiveOverview: null,
    state: new Map<string, unknown>(),
    markStepDone: async () => undefined,
    ...overrides,
  };
}

function message(id: string, role: SessionMessage['role'], parts: readonly ContentPart[]): SessionMessage {
  return { id, role, parts, createdAt: new Date().toISOString(), turn: 1 };
}

function record(uri: string, memoryType: string, fields: Record<string, unknown>): MemoryRecord {
  return {
    uri: Uri.parse(uri),
    memoryType,
    fields,
    status: 'active',
    updatedAt: UPDATED_AT,
    sources: [],
    validFrom: null,
    validUntil: null,
    supersedes: null,
  };
}

/** 抽取步骤的端口替身：按记忆类型返回预置的「已读记忆」。 */
class FakeMemoryPort {
  readonly calls: { memoryType: string; query: string; topN: number }[] = [];
  readonly pages = new Map<string, MemoryRecord[]>();

  async prefetch(
    _scopeUri: Uri,
    schema: MemoryTypeSchema,
    query: string,
    topN: number,
  ): Promise<readonly MemoryRecord[]> {
    this.calls.push({ memoryType: schema.type, query, topN });
    return this.pages.get(schema.type) ?? [];
  }
}

/** 归档产物替身：内存里存最近一次写入，`rehydrate` 从它读回。 */
function createArtifacts(): {
  readonly archive: MemoryExtractStepDeps['archive'];
  readonly written: MemoryOperationsFile[];
} {
  const written: MemoryOperationsFile[] = [];
  return {
    archive: {
      writeMemoryOperations: async (_archiveUri, operations) => {
        written.push(operations);
      },
      readMemoryOperations: async () => written.at(-1) ?? null,
    },
    written,
  };
}

function createExtractStep(
  provider: FakeLlmProvider,
  options: { readonly prefetchTopN?: number } = {},
): {
  readonly step: MemoryExtractStep;
  readonly fakeMemory: FakeMemoryPort;
  readonly provider: FakeLlmProvider;
  readonly written: MemoryOperationsFile[];
} {
  const llm = new LlmService({ provider, logger, retryBaseDelayMs: 0 });
  const fakeMemory = new FakeMemoryPort();
  const artifacts = createArtifacts();
  const step = new MemoryExtractStep({
    memory: fakeMemory,
    llm,
    archive: artifacts.archive,
    logger,
    profile: { maxChars: 800 },
    ...(options.prefetchTopN === undefined ? {} : { prefetchTopN: options.prefetchTopN }),
  });
  return { step, fakeMemory, provider, written: artifacts.written };
}

function extracted(context: StepContext): MemoryExtractResult {
  const value = context.state.get(EXTRACT_RESULT_KEY);
  if (!isMemoryExtractResult(value)) {
    throw new Error('state 里没有抽取结果');
  }
  return value;
}

it('记忆抽取禁用 LLM 内部重试，由提交步骤统一控制重放', async () => {
  const { step, provider } = createExtractStep(
    new FakeLlmProvider([{ json: { operations: [] } }]),
  );

  await step.run(createContext());

  expect(provider.calls).toHaveLength(1);
  expect(provider.calls[0]?.options).toMatchObject({
    purpose: 'memory_extract',
    retry: false,
  });
});

it('记忆抽取的供应商超时不在 LLM 层重复三次，由提交步骤统一重放', async () => {
  const provider = new FakeLlmProvider([
    { error: new ComemError('PROVIDER_UNAVAILABLE', '供应商调用超时。') },
    { json: { operations: [] } },
  ]);
  const { step } = createExtractStep(provider);

  await expect(step.run(createContext())).rejects.toMatchObject({
    code: 'PROVIDER_UNAVAILABLE',
  });

  expect(provider.calls).toHaveLength(1);
});

describe('实体抽取产物', () => {
  it('先分配同批实体编号，再保存经验引用，归档恢复使用同一个编号', async () => {
    const { step, written } = createExtractStep(new FakeLlmProvider([{ json: { operations: [
      { kind: 'upsert', pageId: 101, type: 'experiences', identity: { topic: 'install' }, entityPages: [100], operations: [{ kind: 'replace', field: 'content', value: '安装时关闭 RAID。' }] },
      { kind: 'upsert', pageId: 100, type: 'entities', identity: { name: 'laptop' }, operations: [{ kind: 'replace', field: 'content', value: '用户的主力笔记本。' }] },
    ] } }]));
    const context = createContext();
    await step.run(context);
    const structures = new Map(extracted(context).structures);
    const entity = structures.get(`${SCOPE}/memories/entities/laptop.md`);
    expect(entity?.entityId).toMatch(/^[0-9a-f-]{36}$/);
    expect(structures.get(`${SCOPE}/memories/experiences/install.md`)?.entityRefs).toEqual([entity?.entityId]);
    expect(written[0]?.structures).toEqual([...structures]);
    const retry = createContext();
    await step.rehydrate(retry);
    expect(extracted(retry).structures).toEqual(extracted(context).structures);
  });

  it('未知实体编号保留原引用并给出诊断，重复页面编号不污染其它目标', async () => {
    const { step } = createExtractStep(new FakeLlmProvider([{ json: { operations: [
      { kind: 'upsert', pageId: 100, type: 'entities', identity: { name: 'first' }, entityPages: [999], operations: [{ kind: 'replace', field: 'content', value: '第一台' }] },
      { kind: 'upsert', pageId: 100, type: 'entities', identity: { name: 'second' }, operations: [{ kind: 'replace', field: 'content', value: '第二台' }] },
    ] } }]));
    const context = createContext();
    await step.run(context);
    expect(extracted(context).skipped.map((item) => item.reasonCode)).toContain('invalid_entity_page');
    expect(extracted(context).skipped.map((item) => item.reasonCode)).toContain('duplicate_page_id');
    expect(extracted(context).structures).toHaveLength(1);
  });
});

describe('ArchiveSummaryStep', () => {
  it('粗筛归档写占位摘要，不调用模型', async () => {
    const regenerate = vi.fn<(rootUri: Uri) => Promise<string[]>>(async () => [ARCHIVE]);
    const replace = vi.fn<
      (directoryUri: Uri, summary: DirectorySummary) => Promise<'changed' | 'unchanged'>
    >(async () => 'changed');
    const generate = vi.fn();
    const step = new ArchiveSummaryStep({
      summary: { regenerate, replace },
      llm: { generate },
      workingMemory: { enabled: false },
      logger,
    });
    const meta: ArchiveMeta = {
      ...createMeta(),
      skippedSteps: [{ step: 'memory_extract', reason: 'coarse_filtered' }],
    };

    await step.run(
      createContext({
        meta,
        messages: [message('m1', 'user', [{ kind: 'text', text: '你好' }])],
      }),
    );

    expect(generate).not.toHaveBeenCalled();
    expect(regenerate).not.toHaveBeenCalled();
    expect(replace).toHaveBeenCalledOnce();
    expect(replace.mock.calls[0]?.[1].abstract).toContain('粗筛');
    expect(replace.mock.calls[0]?.[1].degraded).toBe(false);
  });

  it('工作记忆关闭时只重建一次归档摘要，并由摘要服务读取受控 JSONL', async () => {
    const regenerate = vi.fn<(rootUri: Uri) => Promise<string[]>>(async () => [ARCHIVE]);
    const replace = vi.fn<(directoryUri: Uri, summary: DirectorySummary) => Promise<'changed' | 'unchanged'>>(
      async () => 'changed',
    );
    const generate = vi.fn();
    const step = new ArchiveSummaryStep({
      summary: { regenerate, replace },
      llm: { generate },
      workingMemory: { enabled: false },
      logger,
    });

    await step.run(createContext());

    expect(regenerate).toHaveBeenCalledOnce();
    expect(regenerate).toHaveBeenCalledWith(Uri.parse(ARCHIVE));
    expect(generate).not.toHaveBeenCalled();
    expect(replace).not.toHaveBeenCalled();
  });

  it('开启工作记忆时生成 6 段并写归档目录的 .overview.md', async () => {
    const overview = [
      '# 会话工作记忆',
      '',
      '**一行概述**：代码风格 | 定下严格模式 | 已完成',
      '',
      '## 分析',
      '',
      '无',
      '',
      '## 主要请求与意图',
      '',
      '无',
      '',
      '## 关键概念',
      '',
      '无',
      '',
      '## 待办',
      '',
      '无',
      '',
      '## 背景约束',
      '',
      '无',
      '',
      '## 相关上下文',
      '',
      '无',
    ].join('\n');
    const regenerate = vi.fn<(rootUri: Uri) => Promise<string[]>>(async () => [ARCHIVE]);
    const replace = vi.fn<
      (directoryUri: Uri, summary: DirectorySummary) => Promise<'changed' | 'unchanged'>
    >(async () => 'changed');
    const generate = vi.fn<(prompt: LlmPrompt, options?: LlmOptions) => Promise<LlmResult>>(
      async () => ({
        text: overview,
        usage: { promptTokens: 1, completionTokens: 1 },
        finishReason: 'stop',
      }),
    );
    const step = new ArchiveSummaryStep({
      summary: { regenerate, replace },
      llm: { generate },
      workingMemory: { enabled: true },
      logger,
    });

    await step.run(
      createContext({
        messages: [message('m1', 'user', [{ kind: 'text', text: '记住代码风格' }])],
        latestArchiveOverview: '# 上次',
      }),
    );

    expect(regenerate).not.toHaveBeenCalled();
    expect(generate).toHaveBeenCalledTimes(1);
    const prompt = generate.mock.calls[0]?.[0];
    expect(prompt?.messages[0]?.content).toContain('# 上次');
    expect(prompt?.messages[0]?.content).toContain('记住代码风格');

    const call = replace.mock.calls[0];
    expect(call?.[0].toString()).toBe(ARCHIVE);
    expect(call?.[1]).toEqual({
      abstract: '**一行概述**：代码风格 | 定下严格模式 | 已完成',
      overview,
      degraded: false,
    });
  });

  it('工作记忆为空时抛 PROVIDER_UNAVAILABLE', async () => {
    const step = new ArchiveSummaryStep({
      summary: { regenerate: async () => [], replace: async () => 'changed' },
      llm: {
        generate: async () => ({
          text: '   ',
          usage: { promptTokens: 0, completionTokens: 0 },
          finishReason: 'stop',
        }),
      },
      workingMemory: { enabled: true },
      logger,
    });

    await expect(step.run(createContext())).rejects.toMatchObject({
      code: 'PROVIDER_UNAVAILABLE',
    });
  });
});

describe('MemoryExtractStep', () => {
  it('没有可抽取材料时不调用模型或预取，仍写可重放的空操作产物', async () => {
    const provider = new FakeLlmProvider([]);
    const { step, fakeMemory, written } = createExtractStep(provider);
    const context = createContext({ messages: [message('tools', 'tool', [
      { kind: 'tool_use', toolUseId: 'one', name: 'Bash', input: { command: 'env' } },
      { kind: 'tool_result', toolUseId: 'one', output: 'SECRET=private', isError: false },
    ])] });
    await step.run(context);
    expect(fakeMemory.calls).toEqual([]);
    expect(written[0]?.operations).toEqual([]);
    expect(extracted(context).operations).toEqual([]);
    const replay = createContext({ state: new Map() });
    await step.rehydrate(replay);
    expect(extracted(replay).operations).toEqual([]);
  });

  it('把预取记忆编号成 page_id，并把输出解析回 URI', async () => {
    const provider = new FakeLlmProvider([
      {
        json: {
          operations: [
            {
              kind: 'upsert',
              pageId: 1,
              type: 'preferences',
              identity: { topic: 'code-style' },
              operations: [
                {
                  kind: 'patch',
                  field: 'content',
                  blocks: [{ search: 'TypeScript', replace: 'TypeScript 严格模式' }],
                },
              ],
            },
          ],
        },
      },
    ]);
    const { step, fakeMemory } = createExtractStep(provider, { prefetchTopN: 3 });
    fakeMemory.pages.set('preferences', [
      record(CODE_STYLE, 'preferences', { topic: 'code-style', content: '偏好 TypeScript' }),
    ]);

    const context = createContext({
      messages: [message('m1', 'user', [{ kind: 'text', text: '我偏好 TypeScript 严格模式' }])],
    });
    await step.run(context);

    expect(fakeMemory.calls).toHaveLength(9);
    expect(fakeMemory.calls[0]).toMatchObject({ query: '我偏好 TypeScript 严格模式', topN: 3 });

    const result = extracted(context);
    expect(result.operations).toEqual([
      {
        kind: 'upsert',
        uri: CODE_STYLE,
        operation: {
          kind: 'patch',
          field: 'content',
          blocks: [{ search: 'TypeScript', replace: 'TypeScript 严格模式' }],
        },
      },
    ]);
    expect(result.skipped).toEqual([]);
    expect(result.memoryTypes.get(CODE_STYLE)).toBe('preferences');
  });

  it('抽取结果落盘，重放时 rehydrate 能读回（§10.4）', async () => {
    const provider = new FakeLlmProvider([
      {
        json: {
          operations: [
            {
              kind: 'upsert',
              pageId: 100,
              type: 'preferences',
              identity: { topic: 'code-style' },
              operations: [{ kind: 'replace', field: 'content', value: '新内容' }],
            },
          ],
        },
      },
    ]);
    const { step, written } = createExtractStep(provider);

    const context = createContext();
    await step.run(context);

    // 产物必须落盘：`stepsDone` 声称这一步跑完了，重放会跳过它。
    expect(written).toHaveLength(1);
    expect(written[0]).toMatchObject({ archiveUri: ARCHIVE });
    // 新建项会先补一条 identity 的 `replace`，再是模型给的字段操作（§11.4）。
    expect(written[0]?.operations.map((operation) => operation.uri)).toEqual([
      CODE_STYLE,
      CODE_STYLE,
    ]);
    // `memoryTypes` 落盘是二元组数组（JSON 没有 Map），不是 `{}`。
    expect(written[0]?.memoryTypes).toEqual([[CODE_STYLE, 'preferences']]);
    // 落盘形状必须能原样序列化：`JSON.stringify(new Map())` 会得到 `{}`，那正是
    // 「产物只存在内存里」的形态。
    expect(JSON.parse(JSON.stringify(written[0]))).toEqual(written[0]);

    // 新的 run()：`state` 是空的，rehydrate 从盘上恢复。
    const replay = createContext();
    await step.rehydrate(replay);
    const restored = extracted(replay);
    expect(restored.operations).toEqual(extracted(context).operations);
    expect(restored.memoryTypes.get(CODE_STYLE)).toBe('preferences');
    expect(restored.memoryTypes).toBeInstanceOf(Map);
  });

  it('盘上没有 memory_operations.json 时 rehydrate 抛 INVALID_ARGUMENT', async () => {
    // `stepsDone` 声称跑过、盘上却没有产物：真正的装配 / 数据错误，重试没用。
    const { step } = createExtractStep(new FakeLlmProvider([]));

    await expect(step.rehydrate(createContext())).rejects.toMatchObject({
      code: 'INVALID_ARGUMENT',
      message: expect.stringContaining('memory_operations.json'),
    });
  });

  it('新建项 pageId >= 100 时按 identity 生成新 URI', async () => {
    const provider = new FakeLlmProvider([
      {
        json: {
          operations: [
            {
              kind: 'upsert',
              pageId: 100,
              type: 'preferences',
              identity: { topic: 'new-topic' },
              operations: [{ kind: 'replace', field: 'content', value: '新内容' }],
            },
          ],
        },
      },
    ]);
    const { step } = createExtractStep(provider);
    const context = createContext();
    await step.run(context);

    // 新建项的 identity 也以 `replace` 操作插到最前面，合并步骤拿到的是完整字段。
    expect(extracted(context).operations).toEqual([
      {
        kind: 'upsert',
        uri: `${SCOPE}/memories/preferences/new-topic.md`,
        operation: { kind: 'replace', field: 'topic', value: 'new-topic' },
      },
      {
        kind: 'upsert',
        uri: `${SCOPE}/memories/preferences/new-topic.md`,
        operation: { kind: 'replace', field: 'content', value: '新内容' },
      },
    ]);
  });

  it('引用没有读过的编号时整条进 skipped，不抛错', async () => {
    const provider = new FakeLlmProvider([
      {
        json: {
          operations: [
            {
              kind: 'upsert',
              pageId: 7,
              type: 'preferences',
              identity: { topic: 'ghost' },
              operations: [{ kind: 'replace', field: 'content', value: 'x' }],
            },
            { kind: 'delete', pageId: 9 },
          ],
        },
      },
    ]);
    const { step } = createExtractStep(provider);
    const context = createContext();
    await step.run(context);

    const result = extracted(context);
    expect(result.operations).toEqual([]);
    expect(result.skipped.map((item) => item.reasonCode)).toEqual(['unknown_page', 'unknown_page']);
  });

  it('未知记忆类型进 skipped', async () => {
    const provider = new FakeLlmProvider([
      {
        json: {
          operations: [
            {
              kind: 'upsert',
              pageId: 100,
              type: 'not-a-memory-type',
              identity: { topic: 'x' },
              operations: [{ kind: 'replace', field: 'content', value: 'x' }],
            },
          ],
        },
      },
    ]);
    const { step } = createExtractStep(provider);
    const context = createContext();
    await step.run(context);

    expect(extracted(context).skipped[0]?.reasonCode).toBe('unknown_memory_type');
  });

  it('字段名不在 schema 里进 skipped', async () => {
    const provider = new FakeLlmProvider([
      {
        json: {
          operations: [
            {
              kind: 'upsert',
              pageId: 100,
              type: 'preferences',
              identity: { topic: 'x' },
              operations: [{ kind: 'replace', field: 'nope', value: 'x' }],
            },
          ],
        },
      },
    ]);
    const { step } = createExtractStep(provider);
    const context = createContext();
    await step.run(context);

    expect(extracted(context).skipped[0]?.reasonCode).toBe('unknown_field');
    expect(extracted(context).operations).toEqual([]);
  });

  it('没有字段操作进 skipped', async () => {
    const provider = new FakeLlmProvider([
      {
        json: {
          operations: [
            { kind: 'upsert', pageId: 100, type: 'preferences', identity: { topic: 'x' }, operations: [] },
          ],
        },
      },
    ]);
    const { step } = createExtractStep(provider);
    const context = createContext();
    await step.run(context);

    expect(extracted(context).skipped[0]?.reasonCode).toBe('empty_operations');
  });

  it('identity 推出的路径与已读 page 不一致时进 skipped', async () => {
    const provider = new FakeLlmProvider([
      {
        json: {
          operations: [
            {
              kind: 'upsert',
              pageId: 1,
              type: 'preferences',
              identity: { topic: 'another-topic' },
              operations: [{ kind: 'replace', field: 'content', value: 'x' }],
            },
          ],
        },
      },
    ]);
    const { step, fakeMemory } = createExtractStep(provider);
    fakeMemory.pages.set('preferences', [
      record(CODE_STYLE, 'preferences', { topic: 'code-style', content: 'x' }),
    ]);
    const context = createContext();
    await step.run(context);

    expect(extracted(context).skipped[0]?.reasonCode).toBe('page_mismatch');
  });

  it('用户记忆抽取默认隐藏工具输出（§10.1）', async () => {
    const provider = new FakeLlmProvider([{ json: { operations: [] } }]);
    const { step } = createExtractStep(provider);
    const context = createContext({
      messages: [
        message('m1', 'user', [{ kind: 'text', text: '这条要保留' }]),
        message('m2', 'assistant', [
          { kind: 'tool_use', toolUseId: 'call_1', name: 'read', input: { path: '/etc/passwd' } },
        ]),
        message('m3', 'tool', [
          { kind: 'tool_result', toolUseId: 'call_1', output: 'TOKEN=secret-token', isError: false },
        ]),
      ],
    });

    await step.run(context);

    const rendered =
      provider.calls[0]?.prompt.messages.map((item) => item.content).join('\n') ?? '';
    expect(rendered).toContain('这条要保留');
    expect(rendered).not.toContain('secret-token');
    expect(rendered).not.toContain('/etc/passwd');
    expect(rendered).not.toContain('[tool_use');
    expect(rendered).not.toContain('[tool_result');
  });

  it('输出解析失败不在步骤内重试，直接抛 INVALID_ARGUMENT 交给提交管线重放', async () => {
    const provider = new FakeLlmProvider([
      { json: { operations: '不是数组' } },
      { json: { operations: '仍然不是数组' } },
    ]);
    const { step } = createExtractStep(provider);

    await expect(step.run(createContext())).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    expect(provider.calls).toHaveLength(1);
  });

  it('截断（finishReason === length）不重试：只调一次模型', async () => {
    // `generate` 路径（§11.4 的截断判定在 LlmService 里）。`generateJson` 的
    // 截断会被适配器映射成解析失败，见报告的「不确定」一节。
    const provider = new FakeLlmProvider([{ text: '半句', finishReason: 'length' }]);
    const llm = new LlmService({ provider, logger, retryBaseDelayMs: 0 });

    await expect(
      llm.generate({ messages: [{ role: 'user', content: '抽一下' }] }),
    ).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
    expect(provider.calls).toHaveLength(1);
  });
});

function createMergeStep(
  memoryOverride: Partial<MemoryMergeStepDeps['memory']> = {},
  linksOverride: MemoryMergeStepDeps['links'] = linkService,
): {
  readonly step: MemoryMergeStep;
  readonly writeMemoryDiff: Mock<(archiveUri: Uri, diff: MemoryDiff) => Promise<void>>;
  readonly diffs: MemoryDiff[];
} {
  const diffs: MemoryDiff[] = [];
  const writeMemoryDiff = vi.fn(async (_archiveUri: Uri, diff: MemoryDiff) => {
    diffs.push(diff);
  });
  const step = new MemoryMergeStep({
    memory: {
      upsertMemory: (scopeUri, schema, input) => memory.upsertMemory(scopeUri, schema, input),
      remove: (uri) => memory.remove(uri),
      ...memoryOverride,
    },
    archive: {
      writeMemoryDiff,
      readMemoryDiff: async () => diffs.at(-1) ?? null,
    },
    links: linksOverride,
    logger,
  });
  return { step, writeMemoryDiff, diffs };
}

function mergeContext(
  operations: readonly BatchOperation[],
  memoryTypes: readonly (readonly [string, string])[],
  skipped: MemoryExtractResult['skipped'] = [],
): StepContext {
  const result: MemoryExtractResult = { operations, skipped, memoryTypes: new Map(memoryTypes) };
  return createContext({ state: new Map([[EXTRACT_RESULT_KEY, result]]) });
}


/**
 * `memory_diff.json` 的内存替身。
 *
 * 初始是一份**空的清单**：`experience_distill` 排在 `memory_merge` 之后，后者无论
 * 有没有操作都会写这份文件。单独跑这一步时用一个空清单模拟「合并已经跑过」。
 */
function createDistillArchive(): DreamerDiffArchive & {
  readonly diffs: MemoryDiff[];
} {
  const diffs: MemoryDiff[] = [
    {
      archiveUri: ARCHIVE,
      extractedAt: UPDATED_AT,
      operations: { adds: [], updates: [], deletes: [] },
      skippedOperations: [],
      summary: { totalAdds: 0, totalUpdates: 0, totalDeletes: 0, totalSkipped: 0 },
    },
  ];
  return {
    writeMemoryDiff: async (_archiveUri: Uri, diff: MemoryDiff) => {
      diffs.push(diff);
    },
    readMemoryDiff: async () => diffs.at(-1) ?? null,
    diffs,
  };
}

const DISTILL_CASE_A = `${SCOPE}/memories/cases/raid-install.md`;
const DISTILL_CASE_B = `${SCOPE}/memories/cases/raid-upgrade.md`;
const DISTILL_CASE_B_ARCHIVE = `${SCOPE}/sessions/sess_2/history/archive_001`;
const DISTILL_CASE_EVIDENCE = [
  {
    kind: 'case' as const,
    caseUri: DISTILL_CASE_A,
    quote: '首次安装前关闭 RAID 后完成部署。',
  },
  {
    kind: 'case' as const,
    caseUri: DISTILL_CASE_B,
    quote: '升级前关闭 RAID 后构建通过。',
  },
] as const;

function distillCase(
  suffix: string,
  content: string,
  source: string,
): MemoryRecord {
  const uri = Uri.parse(`${SCOPE}/memories/cases/${suffix}.md`);
  return {
    uri,
    memoryType: casesMemoryType.type,
    fields: { case: suffix, content },
    status: 'active',
    updatedAt: UPDATED_AT,
    sources: [source],
    validFrom: null,
    validUntil: null,
    supersedes: null,
  };
}

const DISTILL_CASES = [
  distillCase('raid-install', '首次安装前关闭 RAID 后完成部署。', ARCHIVE),
  distillCase('raid-upgrade', '升级前关闭 RAID 后构建通过。', DISTILL_CASE_B_ARCHIVE),
] as const;

/** 经验归纳步骤的装配：默认用真实 `MemoryService` / `MemoryLinkService`。 */
function createDistillStep(
  provider: FakeLlmProvider,
  options: {
    readonly memory?: ExperiencePorts['memory'];
    readonly links?: ExperiencePorts['links'];
    readonly archive?: DreamerDiffArchive;
  } = {},
): DreamerStep {
  const llm = new LlmService({ provider, logger, retryBaseDelayMs: 0 });
  const memoryPort = options.memory ?? memory;
  const dreamer = new DreamerService({
    memory, llm, logger,
    stat: { stat: async () => null }, search: { glob: async () => [] },
    archive: {
      memory: {
        read: (uri) => memoryPort.read(uri),
        prefetch: (scope, schema, query, topN) => schema.type === casesMemoryType.type
          ? Promise.resolve(DISTILL_CASES)
          : memoryPort.prefetch(scope, schema, query, topN),
        upsertMemory: (scopeUri, schema, input) => memoryPort.upsertMemory(scopeUri, schema, input),
      },
      links: options.links ?? linkService, logger,
      listCurrent: (scope, schema) => listCurrentMemories(
        {
          read: async (uri) => ({ text: Buffer.from(await store.readBytes(uri)).toString('utf8') }),
          write: writeSpy,
          stat: (uri) => store.stat(uri),
          remove: (uri) => store.remove(uri),
          list: (uri) => store.list(uri),
        },
        logger,
        scope,
        schema,
      ),
      canUse: async () => true, evidence: async () => [],
    },
  });
  return new DreamerStep({ dreamer, archive: options.archive ?? createDistillArchive(), invalidate: async () => {} });
}

describe('MemoryMergeStep', () => {
  it('同 URI 的 5 条 patch 合并成一次写', async () => {
    await memory.upsertMemory(Uri.parse(SCOPE), preferencesMemoryType, {
      topic: 'code-style',
      content: 'l1\nl2\nl3\nl4\nl5',
    });
    writeSpy.mockClear();

    const operations: BatchOperation[] = ['l1', 'l2', 'l3', 'l4', 'l5'].map((line) => ({
      kind: 'upsert',
      uri: CODE_STYLE,
      operation: { kind: 'patch', field: 'content', blocks: [{ search: line, replace: `${line}-x` }] },
    }));

    const { step, diffs } = createMergeStep();
    await step.run(mergeContext(operations, [[CODE_STYLE, 'preferences']]));

    // 5 条 patch 合并成一次**规范文件**写入。覆盖写还会顺带写一份版本快照
    // （`.history/...`，另一个 URI），所以按 URI 过滤而不是数总次数。
    const canonicalWrites = writeSpy.mock.calls.filter(
      ([uri]) => uri.toString() === CODE_STYLE,
    );
    expect(canonicalWrites).toHaveLength(1);
    expect((await memory.read(Uri.parse(CODE_STYLE)))?.fields['content']).toBe(
      'l1-x\nl2-x\nl3-x\nl4-x\nl5-x',
    );
    expect(diffs[0]?.summary).toMatchObject({ totalAdds: 0, totalUpdates: 1, totalSkipped: 0 });
    expect(diffs[0]?.operations.updates[0]?.before).toBe('## content\n\nl1\nl2\nl3\nl4\nl5');
    expect(diffs[0]?.operations.updates[0]?.after).toBe(
      '## content\n\nl1-x\nl2-x\nl3-x\nl4-x\nl5-x',
    );
  });

  it('两个归档并发 patch 同一个 profile，两次修改都保留', async () => {
    const profileUri = `${SCOPE}/memories/profile.md`;
    await memory.upsertMemory(Uri.parse(SCOPE), profileMemoryType, {
      name: 'alice',
      content: '第一段。\n第二段。',
    });

    // 两个写者都先完成「读正文」再各自写回：写盘放慢一次往返（30ms 远大于一次
    // 临时目录写盘）。补丁在锁外应用时，后写者一定用它那份陈旧正文覆盖先写者。
    writeSpy.mockImplementation(async (uri: Uri, text: string) => {
      await delay(30);
      return store.writeBytes(uri, Uint8Array.from(Buffer.from(text, 'utf8')));
    });

    const patch = (search: string, replace: string): BatchOperation[] => [
      {
        kind: 'upsert',
        uri: profileUri,
        operation: { kind: 'patch', field: 'content', blocks: [{ search, replace }] },
      },
    ];

    // `profile` 只有一个 `content` 字段：字段级合并保护不到它，两条补丁必须
    // 串行地打在「前一条写回后的正文」上。
    await Promise.all([
      createMergeStep().step.run(mergeContext(patch('第一段。', '第一段（A）。'), [[profileUri, 'profile']])),
      createMergeStep().step.run(mergeContext(patch('第二段。', '第二段（B）。'), [[profileUri, 'profile']])),
    ]);

    expect((await memory.read(Uri.parse(profileUri)))?.fields['content']).toBe(
      '第一段（A）。\n第二段（B）。',
    );
  });

  it('SEARCH 多命中时整条失败，且不影响同批次其它 URI', async () => {
    const dupUri = `${SCOPE}/memories/preferences/dup.md`;
    const goodUri = `${SCOPE}/memories/preferences/good.md`;
    await memory.upsertMemory(Uri.parse(SCOPE), preferencesMemoryType, {
      topic: 'dup',
      content: 'a a',
    });
    await memory.upsertMemory(Uri.parse(SCOPE), preferencesMemoryType, {
      topic: 'good',
      content: 'hello',
    });

    const operations: BatchOperation[] = [
      {
        kind: 'upsert',
        uri: dupUri,
        operation: { kind: 'patch', field: 'content', blocks: [{ search: 'a', replace: 'b' }] },
      },
      {
        kind: 'upsert',
        uri: goodUri,
        operation: {
          kind: 'patch',
          field: 'content',
          blocks: [{ search: 'hello', replace: 'hi' }],
        },
      },
    ];

    const { step, diffs } = createMergeStep();
    await step.run(mergeContext(operations, [[dupUri, 'preferences'], [goodUri, 'preferences']]));

    expect((await memory.read(Uri.parse(dupUri)))?.fields['content']).toBe('a a');
    expect((await memory.read(Uri.parse(goodUri)))?.fields['content']).toBe('hi');
    expect(diffs[0]?.skippedOperations[0]?.reasonCode).toBe('patch_ambiguous');
    expect(diffs[0]?.summary).toMatchObject({ totalUpdates: 1, totalSkipped: 1 });
  });

  it('新 preferences 的正文 patch 落空时不生成只含 frontmatter 的空壳', async () => {
    const emptyUri = `${SCOPE}/memories/preferences/homework-answer-style.md`;
    const goodUri = `${SCOPE}/memories/preferences/keep-good-data.md`;
    await memory.upsertMemory(Uri.parse(SCOPE), preferencesMemoryType, {
      topic: 'keep-good-data',
      content: '正常正文',
    });
    writeSpy.mockClear();

    const operations: BatchOperation[] = [
      {
        kind: 'upsert',
        uri: emptyUri,
        operation: { kind: 'replace', field: 'topic', value: 'homework-answer-style' },
      },
      {
        kind: 'upsert',
        uri: emptyUri,
        operation: { kind: 'replace', field: 'topic', value: 'homework-answer-style' },
      },
      {
        kind: 'upsert',
        uri: emptyUri,
        operation: {
          kind: 'patch',
          field: 'content',
          blocks: [{ search: '一段新文件里不存在的正文', replace: '替换正文' }],
        },
      },
      {
        kind: 'upsert',
        uri: goodUri,
        operation: {
          kind: 'patch',
          field: 'content',
          blocks: [{ search: '正常正文', replace: '正常正文已更新' }],
        },
      },
    ];

    const { step, diffs } = createMergeStep();
    await step.run(
      mergeContext(operations, [
        [emptyUri, 'preferences'],
        [goodUri, 'preferences'],
      ]),
    );

    expect(await memory.read(Uri.parse(emptyUri))).toBeNull();
    expect(
      writeSpy.mock.calls.filter(([uri]) => uri.toString() === emptyUri),
    ).toHaveLength(0);
    expect((await memory.read(Uri.parse(goodUri)))?.fields['content']).toBe('正常正文已更新');
    expect(diffs[0]?.operations).toMatchObject({ adds: [], updates: [{ uri: goodUri }] });
    expect(diffs[0]?.skippedOperations.map((item) => item.reasonCode)).toEqual([
      'patch_not_found',
      'empty_content',
    ]);
    expect(diffs[0]?.summary).toMatchObject({ totalAdds: 0, totalUpdates: 1, totalSkipped: 2 });
  });

  it('归档合并把已有正文变成空串时跳过写入并保留原值', async () => {
    await memory.upsertMemory(Uri.parse(SCOPE), preferencesMemoryType, {
      topic: 'code-style',
      content: '必须保留的正常正文',
    });
    const before = await memory.read(Uri.parse(CODE_STYLE));
    writeSpy.mockClear();

    const { step, diffs } = createMergeStep();
    await step.run(
      mergeContext(
        [
          {
            kind: 'upsert',
            uri: CODE_STYLE,
            operation: { kind: 'replace', field: 'topic', value: 'code-style' },
          },
          {
            kind: 'upsert',
            uri: CODE_STYLE,
            operation: { kind: 'replace', field: 'content', value: '   ' },
          },
        ],
        [[CODE_STYLE, 'preferences']],
      ),
    );

    expect(await memory.read(Uri.parse(CODE_STYLE))).toEqual(before);
    expect(
      writeSpy.mock.calls.filter(([uri]) => uri.toString() === CODE_STYLE),
    ).toHaveLength(0);
    expect(diffs[0]?.operations).toEqual({ adds: [], updates: [], deletes: [] });
    expect(diffs[0]?.skippedOperations).toEqual([
      expect.objectContaining({
        memoryType: 'preferences',
        reasonCode: 'empty_content',
      }),
    ]);
  });

  it('addOnly 类型目标已存在时降级成跳过，同批其它 URI 照常写入', async () => {
    const eventUri = `${SCOPE}/memories/events/2026-11-08-conflict.md`;
    await memory.upsertMemory(Uri.parse(SCOPE), eventsMemoryType, {
      event: '2026-11-08-conflict',
      content: '第一条事件。',
      occurredAt: '2026-11-08T00:00:00.000Z',
    });
    const before = await memory.read(Uri.parse(eventUri));

    const operations: BatchOperation[] = [
      {
        kind: 'upsert',
        uri: eventUri,
        operation: { kind: 'replace', field: 'event', value: '2026-11-08-conflict' },
      },
      {
        kind: 'upsert',
        uri: eventUri,
        operation: { kind: 'replace', field: 'content', value: '另一条事件。' },
      },
      {
        kind: 'upsert',
        uri: CODE_STYLE,
        operation: { kind: 'replace', field: 'topic', value: 'code-style' },
      },
      {
        kind: 'upsert',
        uri: CODE_STYLE,
        operation: { kind: 'replace', field: 'content', value: '新增的偏好' },
      },
    ];

    const { step, diffs } = createMergeStep();
    // 不抛：一条已存在的记录不该拖垮整批操作。
    await step.run(
      mergeContext(operations, [
        [eventUri, 'events'],
        [CODE_STYLE, 'preferences'],
      ]),
    );

    // 已有事件一个字节都没变（`addOnly` 不允许覆盖写）。
    expect(await memory.read(Uri.parse(eventUri))).toEqual(before);
    // 同批的另一条 URI 照常写入。
    expect((await memory.read(Uri.parse(CODE_STYLE)))?.fields['content']).toBe('新增的偏好');
    // 内容不同 = 同 URI 的另一条事件，不是幂等重放：`reason` 要说清楚，不能静默。
    expect(diffs[0]?.skippedOperations).toHaveLength(1);
    expect(diffs[0]?.skippedOperations[0]).toMatchObject({
      memoryType: 'events',
      reasonCode: 'uri_conflict',
    });
    expect(diffs[0]?.skippedOperations[0]?.reason).toContain(eventUri);
    expect(diffs[0]?.summary).toMatchObject({ totalAdds: 1, totalSkipped: 1 });
  });

  it('同批次 upsert + delete 同一 URI 时保留 upsert', async () => {
    await memory.upsertMemory(Uri.parse(SCOPE), preferencesMemoryType, {
      topic: 'code-style',
      content: 'old',
    });

    const operations: BatchOperation[] = [
      {
        kind: 'upsert',
        uri: CODE_STYLE,
        operation: {
          kind: 'patch',
          field: 'content',
          blocks: [{ search: 'old', replace: 'new' }],
        },
      },
      { kind: 'delete', uri: CODE_STYLE },
    ];

    const { step, diffs } = createMergeStep();
    await step.run(mergeContext(operations, [[CODE_STYLE, 'preferences']]));

    expect((await memory.read(Uri.parse(CODE_STYLE)))?.fields['content']).toBe('new');
    expect(diffs[0]?.operations.deletes).toEqual([]);
  });

  it('delete 操作删除文件并记入 deletes', async () => {
    const uri = `${SCOPE}/memories/preferences/gone.md`;
    await memory.upsertMemory(Uri.parse(SCOPE), preferencesMemoryType, {
      topic: 'gone',
      content: 'x',
    });

    const { step, diffs } = createMergeStep();
    await step.run(mergeContext([{ kind: 'delete', uri }], [[uri, 'preferences']]));

    expect(await memory.read(Uri.parse(uri))).toBeNull();
    expect(diffs[0]?.operations.deletes).toEqual([uri]);
    expect(diffs[0]?.summary).toMatchObject({ totalDeletes: 1 });
  });

  it('写盘失败时 memory_diff.json 不写', async () => {
    const failing = createMergeStep({
      upsertMemory: async () => {
        throw new ComemError('INTERNAL', '写盘失败。');
      },
    });

    const operations: BatchOperation[] = [
      {
        kind: 'upsert',
        uri: CODE_STYLE,
        operation: { kind: 'replace', field: 'content', value: 'x' },
      },
    ];

    await expect(
      failing.step.run(mergeContext(operations, [[CODE_STYLE, 'preferences']])),
    ).rejects.toMatchObject({ code: 'INTERNAL' });
    expect(failing.writeMemoryDiff).not.toHaveBeenCalled();
  });

  it('缺抽取结果时抛 INVALID_ARGUMENT', async () => {
    const { step } = createMergeStep();

    await expect(step.run(createContext())).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
  });

  it('抽取阶段被跳过的操作原样进 memory_diff', async () => {
    const { step, diffs } = createMergeStep();
    await step.run(
      mergeContext([], [], [
        { memoryType: 'events', reasonCode: 'invalid_ranges', reason: '消息区间无法解析，跳过' },
      ]),
    );

    expect(diffs[0]?.skippedOperations).toHaveLength(1);
    expect(diffs[0]?.summary).toMatchObject({ totalSkipped: 1 });
  });

  it('rehydrate 从 memory_diff.json 恢复写入集合（重放时摘要失效仍能拿到）', async () => {
    await memory.upsertMemory(Uri.parse(SCOPE), preferencesMemoryType, {
      topic: 'code-style',
      content: 'old',
    });
    const gone = `${SCOPE}/memories/preferences/gone.md`;
    await memory.upsertMemory(Uri.parse(SCOPE), preferencesMemoryType, {
      topic: 'gone',
      content: 'x',
    });

    const { step } = createMergeStep();
    await step.run(
      mergeContext(
        [
          {
            kind: 'upsert',
            uri: CODE_STYLE,
            operation: {
              kind: 'patch',
              field: 'content',
              blocks: [{ search: 'old', replace: 'new' }],
            },
          },
          { kind: 'delete', uri: gone },
        ],
        [
          [CODE_STYLE, 'preferences'],
          [gone, 'preferences'],
        ],
      ),
    );

    // 重放：`state` 是新的，`written` / `deleted` 只能从 `memory_diff.json` 推出。
    const replay = createContext();
    await step.rehydrate(replay);

    expect(replay.state.get(MERGE_RESULT_KEY)).toMatchObject({
      written: [Uri.parse(CODE_STYLE)],
      deleted: [Uri.parse(gone)],
    });
  });

  it('盘上没有 memory_diff.json 时 rehydrate 抛 INVALID_ARGUMENT', async () => {
    const { step } = createMergeStep();

    await expect(step.rehydrate(createContext())).rejects.toMatchObject({
      code: 'INVALID_ARGUMENT',
      message: expect.stringContaining('memory_diff.json'),
    });
  });

  it('把写入结果放进 state 供摘要失效步骤消费', async () => {
    await memory.upsertMemory(Uri.parse(SCOPE), preferencesMemoryType, {
      topic: 'code-style',
      content: 'old',
    });
    const context = mergeContext(
      [
        {
          kind: 'upsert',
          uri: CODE_STYLE,
          operation: {
            kind: 'patch',
            field: 'content',
            blocks: [{ search: 'old', replace: 'new' }],
          },
        },
      ],
      [[CODE_STYLE, 'preferences']],
    );

    const { step } = createMergeStep();
    await step.run(context);

    const merged = context.state.get(MERGE_RESULT_KEY);
    expect(merged).toMatchObject({ written: [Uri.parse(CODE_STYLE)], deleted: [] });
  });

  it('复核类型写入后是 pending', async () => {
    const uri = `${SCOPE}/memories/experiences/monorepo-migration.md`;
    const { step } = createMergeStep();

    await step.run(
      mergeContext(
        [
          {
            kind: 'upsert',
            uri,
            operation: { kind: 'replace', field: 'topic', value: 'monorepo-migration' },
          },
          {
            kind: 'upsert',
            uri,
            operation: { kind: 'replace', field: 'content', value: '经验' },
          },
        ],
        [[uri, 'experiences']],
      ),
    );

    expect((await memory.read(Uri.parse(uri)))?.status).toBe('pending');
    expect(experiencesMemoryType.type).toBe('experiences');
  });

  it('写盘时把本次归档记进 frontmatter 的 sources（服务端确定，不由模型输出）', async () => {
    const { step } = createMergeStep();

    await step.run(
      mergeContext(
        [
          {
            kind: 'upsert',
            uri: CODE_STYLE,
            operation: { kind: 'replace', field: 'topic', value: 'code-style' },
          },
          {
            kind: 'upsert',
            uri: CODE_STYLE,
            operation: { kind: 'replace', field: 'content', value: '偏好严格模式。' },
          },
        ],
        [[CODE_STYLE, 'preferences']],
      ),
    );

    const raw = await readFile(toDiskPath(dataDir, Uri.parse(CODE_STYLE)), 'utf8');
    expect(raw).toContain(`sources:\n  - ${ARCHIVE}\n`);
    expect((await memory.read(Uri.parse(CODE_STYLE)))?.sources).toEqual([ARCHIVE]);

    // 同一归档重放一次：去重后不变，不会多出第二个 URI。
    await step.run(
      mergeContext(
        [
          {
            kind: 'upsert',
            uri: CODE_STYLE,
            operation: { kind: 'replace', field: 'content', value: '偏好严格模式。' },
          },
        ],
        [[CODE_STYLE, 'preferences']],
      ),
    );
    expect((await memory.read(Uri.parse(CODE_STYLE)))?.sources).toEqual([ARCHIVE]);
  });

  it('写盘成功后写入 derived_from 链接，指向本次归档（memory_link 是 sources 的派生读模型）', async () => {
    const { step } = createMergeStep();

    await step.run(
      mergeContext(
        [
          {
            kind: 'upsert',
            uri: CODE_STYLE,
            operation: { kind: 'replace', field: 'topic', value: 'code-style' },
          },
          {
            kind: 'upsert',
            uri: CODE_STYLE,
            operation: { kind: 'replace', field: 'content', value: '偏好严格模式。' },
          },
        ],
        [[CODE_STYLE, 'preferences']],
      ),
    );

    const links = linkService.linksOf(Uri.parse(CODE_STYLE));
    expect(links).toHaveLength(1);
    expect(links[0]?.toUri.toString()).toBe(ARCHIVE);
    expect(links[0]?.linkType).toBe('derived_from');
    expect(links[0]?.weight).toBe(1);
    expect(links[0]?.matchText).toBe('');
    // 反查：从归档 URI 能列出这次归档产出的记忆。
    expect(linkService.backlinksOf(Uri.parse(ARCHIVE)).map((link) => link.fromUri.toString())).toEqual([
      CODE_STYLE,
    ]);
  });

  it('同一归档重放两次：memory_link 命中 (from, to, match_text) 不新增行', async () => {
    const operations: BatchOperation[] = [
      {
        kind: 'upsert',
        uri: CODE_STYLE,
        operation: { kind: 'replace', field: 'topic', value: 'code-style' },
      },
      {
        kind: 'upsert',
        uri: CODE_STYLE,
        operation: { kind: 'replace', field: 'content', value: '偏好严格模式。' },
      },
    ];
    const addLinks = vi.fn<MemoryMergeStepDeps['links']['addLinks']>((fromUri, list) =>
      linkService.addLinks(fromUri, list),
    );
    const { step } = createMergeStep({}, { addLinks });

    await step.run(mergeContext(operations, [[CODE_STYLE, 'preferences']]));
    expect(linkService.linksOf(Uri.parse(CODE_STYLE))).toHaveLength(1);

    // 重放会再写一次盘（内容相同也刷新 updated_at），links 由仓储的去重键收敛。
    await step.run(mergeContext(operations, [[CODE_STYLE, 'preferences']]));

    // 两次都真的写到了 links 上，不是第二次没写盘才「没新增」。
    expect(addLinks).toHaveBeenCalledTimes(2);
    const links = linkService.linksOf(Uri.parse(CODE_STYLE));
    expect(links).toHaveLength(1);
    expect(links[0]?.weight).toBe(1);
  });

  it('links 写失败不让归档失败：记忆已落盘，memory_diff.json 照写', async () => {
    const links: MemoryMergeStepDeps['links'] = {
      addLinks: () => {
        throw new Error('memory_link 写失败');
      },
    };
    const errorSpy = vi.spyOn(logger, 'error');
    const { step, diffs } = createMergeStep({}, links);

    await expect(
      step.run(
        mergeContext(
          [
            {
              kind: 'upsert',
              uri: CODE_STYLE,
              operation: { kind: 'replace', field: 'topic', value: 'code-style' },
            },
            {
              kind: 'upsert',
              uri: CODE_STYLE,
              operation: { kind: 'replace', field: 'content', value: '派生读模型失败也不能回滚真相。' },
            },
          ],
          [[CODE_STYLE, 'preferences']],
        ),
      ),
    ).resolves.toBeUndefined();

    // 真相没有回滚：文件写成功，归档产物照写。
    expect((await memory.read(Uri.parse(CODE_STYLE)))?.fields['content']).toBe(
      '派生读模型失败也不能回滚真相。',
    );
    expect(diffs).toHaveLength(1);
    expect(linkService.linksOf(Uri.parse(CODE_STYLE))).toHaveLength(0);
    // 失败必须可见：派生数据丢失不能静默。
    expect(errorSpy).toHaveBeenCalledTimes(1);
    expect(String(errorSpy.mock.calls[0]?.[0])).toContain('记忆关联边写入失败');
  });
});


describe('DreamerStep', () => {
  const EXPERIENCE = `${SCOPE}/memories/experiences/monorepo-migration.md`;

  it('经验归纳可将新经验关联到已预取的设备实体', async () => {
    await memory.upsertMemory(Uri.parse(SCOPE), entitiesMemoryType, {
      name: 'laptop', aliases: ['ThinkBook'], kind: 'device', content: '主力笔记本运行 Arch Linux。',
    });
    const record = await memory.read(Uri.parse(`${SCOPE}/memories/entities/laptop.md`));
    const searched: ExperiencePorts['memory'] = {
      upsertMemory: (...args) => memory.upsertMemory(...args),
      read: (uri) => memory.read(uri),
      prefetch: async () => [record!],
    };
    const provider = new FakeLlmProvider([{ json: { experiences: [
      {
        category: 'tooling',
        topic: 'monorepo-migration',
        claim: '在启用了 RAID 的笔记本上安装该仓库前，先关闭 RAID。',
        situation: ['目标机器启用了 RAID，且安装步骤会访问同一组磁盘。'],
        approach: ['关闭 RAID。', '继续安装。'],
        reflection: ['本次安装完成。'],
        evidence: [
          {
            kind: 'message',
            messageId: 'raid-1',
            role: 'user',
            quote: '这台机器启用了 RAID，安装需要访问同一组磁盘。',
          },
          ...DISTILL_CASE_EVIDENCE,
        ],
        entityPages: [1],
      },
    ] } }]);
    await createDistillStep(provider, { memory: searched }).run(createContext({
      messages: [message('raid-1', 'user', [{
        kind: 'text',
        text: '这台机器启用了 RAID，安装需要访问同一组磁盘。',
      }])],
    }));
    expect((await memory.read(Uri.parse(EXPERIENCE)))?.entityRefs).toEqual([record?.entityId]);
    expect(provider.calls[0]?.prompt.messages[0]?.content).toContain('ThinkBook');
    expect(provider.calls[0]?.prompt.messages[0]?.content).toContain('messageId: raid-1');
  });

  it('归纳结果整段落盘：pending + sources 指向归档 + derived_from 链接', async () => {
    const provider = new FakeLlmProvider([
      {
        json: {
          experiences: [
            {
              category: 'workflow',
              topic: 'monorepo-migration',
              claim: '迁移前先固定依赖版本，再修改构建脚本。',
              situation: ['仓库依赖版本尚未锁定。'],
              approach: ['固定依赖版本。', '修改构建脚本。', '运行完整构建。'],
              reflection: ['固定版本后构建通过。', '只覆盖本次验证过的构建环境。'],
              evidence: [
                {
                  kind: 'message',
                  messageId: 'm1',
                  role: 'user',
                  quote: '这次迁移踩了依赖版本的坑。',
                },
                ...DISTILL_CASE_EVIDENCE,
              ],
            },
          ],
        },
      },
    ]);
    const step = createDistillStep(provider);

    await step.run(
      createContext({
        messages: [message('m1', 'user', [{ kind: 'text', text: '这次迁移踩了依赖版本的坑。' }])],
      }),
    );

    // 文件路径由 identity 推出（`{topic}.md`），正文就是模型给的那一段。
    const raw = await readFile(toDiskPath(dataDir, Uri.parse(EXPERIENCE)), 'utf8');
    expect(raw).toContain('memory_type: experiences');
    expect(raw).toContain('status: pending');
    expect(raw).toContain(
      `sources:\n  - ${ARCHIVE}\n  - ${DISTILL_CASE_A}\n  - ${DISTILL_CASE_B}\n  - ${DISTILL_CASE_B_ARCHIVE}\n`,
    );
    expect(raw).toContain('category: workflow');
    expect(raw).toContain('summary: 迁移前先固定依赖版本，再修改构建脚本。');
    expect(raw).toContain('迁移前先固定依赖版本，再修改构建脚本。');
    expect(raw).toContain('## 适用情境');
    expect(raw).toContain('## 做法');
    expect(raw).toContain('## 反思与边界');
    expect(raw).toContain(
      `message \`m1\` (user)，archive \`${ARCHIVE}\`：这次迁移踩了依赖版本的坑。`,
    );
    expect(raw).toContain(`case \`${DISTILL_CASE_A}\``);

    const record = await memory.read(Uri.parse(EXPERIENCE));
    expect(record?.status).toBe('pending');
    expect(record?.fields['category']).toBe('workflow');
    expect(record?.fields['content']).toContain('迁移前先固定依赖版本，再修改构建脚本。');
    expect(record?.fields['content']).toContain('1. 固定依赖版本。');
    expect(record?.sources).toEqual([
      ARCHIVE,
      DISTILL_CASE_A,
      DISTILL_CASE_B,
      DISTILL_CASE_B_ARCHIVE,
    ]);

    // `memory_link` 是 `sources` 的派生读模型：案例和它背后的归档都可追溯。
    const links = linkService.linksOf(Uri.parse(EXPERIENCE));
    expect(links.map((link) => link.toUri.toString())).toEqual(record?.sources);
    expect(links.every((link) => link.linkType === 'derived_from')).toBe(true);
    expect(linkService.backlinksOf(Uri.parse(ARCHIVE)).map((link) => link.fromUri.toString())).toEqual([
      EXPERIENCE,
    ]);

    // 提示词里有会话过程与任务说明，没有 `page_id`（归纳不引用已读编号）。
    const prompt = provider.calls[0]?.prompt;
    expect(prompt?.system).toContain('归纳');
    expect(prompt?.messages[0]?.content).toContain('这次迁移踩了依赖版本的坑。');
    expect(prompt?.messages[0]?.content).toContain('messageId: m1');
    expect(prompt?.messages[0]?.content).toContain('角色：user');
    expect(prompt?.messages[0]?.content).not.toContain('page_id');
  });

  it('预取到已有经验时喂给模型，同一个 topic 是整段重写而不是追加', async () => {
    // 预取只返回 `active`：先走一次复核通过，让旧经验成为「已有经验」。
    await memory.upsertMemory(Uri.parse(SCOPE), experiencesMemoryType, {
      topic: 'monorepo-migration',
      content: '旧结论：先升级依赖。',
    });
    await memory.approve(Uri.parse(EXPERIENCE));

    const searched = createMemoryService(async () => [
      { uri: EXPERIENCE, abstract: '旧结论', score: 1 },
    ]);
    const provider = new FakeLlmProvider([
      {
        json: {
          experiences: [
            {
              category: 'workflow',
              topic: 'monorepo-migration',
              claim: '合并后的结论：先固定依赖版本，再升级。',
              situation: ['需要迁移或升级尚未锁定版本的仓库。'],
              approach: ['固定依赖版本。', '升级依赖。', '运行完整构建。'],
              reflection: ['本次固定版本后升级成功。'],
              evidence: DISTILL_CASE_EVIDENCE,
            },
          ],
        },
      },
    ]);
    const step = createDistillStep(provider, { memory: searched });

    await step.run(createContext());

    // 旧正文进了提示词：不预取的话「合并」只剩覆盖丢失。
    const rendered = provider.calls[0]?.prompt.messages[0]?.content ?? '';
    expect(rendered).toContain('monorepo-migration');
    expect(rendered).toContain('旧结论：先升级依赖。');
    expect(rendered).toContain('有效期：');

    // 写回的是整段新正文，旧结论没有残留（upsert 是字段级合并，`content` 被覆盖）。
    const record = await memory.read(Uri.parse(EXPERIENCE));
    expect(record?.fields['content']).toContain('合并后的结论：先固定依赖版本，再升级。');
    // 同一个 topic 还是一个文件；旧来源保留，并追加这次引用的案例和归档。
    expect(await memory.listPending(Uri.parse(SCOPE))).toHaveLength(1);
    expect(record?.sources).toContain(ARCHIVE);
    expect(linkService.linksOf(Uri.parse(EXPERIENCE)).length).toBeGreaterThan(1);
  });

  it('同一批重放两次不产生第二条经验：URI 由 topic 决定', async () => {
    const output = {
      json: { experiences: [{
        category: 'workflow',
        topic: 'monorepo-migration',
        claim: '迁移前先固定依赖版本。',
        situation: ['仓库需要迁移。'],
        approach: ['固定依赖版本。'],
        reflection: ['本次迁移成功。'],
        evidence: DISTILL_CASE_EVIDENCE,
      }] },
    };

    await createDistillStep(new FakeLlmProvider([output])).run(createContext());
    const first = await memory.read(Uri.parse(EXPERIENCE));
    const firstLinks = linkService.linksOf(Uri.parse(EXPERIENCE));
    await createDistillStep(new FakeLlmProvider([output, output])).run(createContext());

    const pending = await memory.listPending(Uri.parse(SCOPE));
    expect(pending.map((record) => record.uri.toString())).toEqual([EXPERIENCE]);
    const second = await memory.read(Uri.parse(EXPERIENCE));
    expect(second?.sources).toEqual(first?.sources);
    // 正文相同、来源相同：磁盘上的字段没有因为重放而多出一份。
    expect(second?.fields['content']).toBe(first?.fields['content']);
    expect(linkService.linksOf(Uri.parse(EXPERIENCE))).toEqual(firstLinks);
  });

  it('写出的经验追加进归档清单：重放不会留下同 URI 的两条记录', async () => {
    const archive = createDistillArchive();
    const output = {
      json: { experiences: [{
        category: 'workflow',
        topic: 'monorepo-migration',
        claim: '迁移前先固定依赖版本。',
        situation: ['仓库需要迁移。'],
        approach: ['固定依赖版本。'],
        reflection: ['本次迁移成功。'],
        evidence: DISTILL_CASE_EVIDENCE,
      }] },
    };

    await createDistillStep(new FakeLlmProvider([output]), { archive }).run(createContext());
    await createDistillStep(new FakeLlmProvider([output, output]), { archive }).run(createContext());

    // 清单按 URI 去重：第二次写入是更新，不再同时留一条新增。
    const diff = archive.diffs.at(-1);
    const entries = [...(diff?.operations.adds ?? []), ...(diff?.operations.updates ?? [])];
    expect(entries.map((entry) => entry.uri)).toEqual([EXPERIENCE]);
    expect(entries[0]?.memoryType).toBe('experiences');
    expect((diff?.summary.totalAdds ?? 0) + (diff?.summary.totalUpdates ?? 0)).toBe(1);
  });

  it('空数组是合法结论：不写盘、记 info、步骤成功', async () => {
    const provider = new FakeLlmProvider([{ json: { experiences: [] } }]);
    const step = createDistillStep(provider);

    await expect(step.run(createContext())).resolves.toBeUndefined();

    expect(await memory.listPending(Uri.parse(SCOPE))).toEqual([]);
    expect(logger.info).toHaveBeenCalledWith(
      'Dreamer 归档整理完成',
      expect.objectContaining({ archive: ARCHIVE }),
    );
    expect(linkService.linksOf(Uri.parse(EXPERIENCE))).toEqual([]);
  });

  it('结构非法时拒绝整批且不写任何经验', async () => {
    const invalid = {
      json: { experiences: [{
        category: 'workflow',
        topic: 'monorepo-migration',
        claim: '迁移前先固定依赖版本。',
        situation: ['仓库需要迁移。'],
        approach: ['固定依赖版本。'],
        reflection: ['本次迁移成功。'],
        evidence: [],
      }] },
    };
    const provider = new FakeLlmProvider([invalid, invalid]);

    await expect(createDistillStep(provider).run(createContext())).rejects.toMatchObject({
      code: 'INVALID_ARGUMENT',
    });

    expect(await memory.listPending(Uri.parse(SCOPE))).toEqual([]);
    expect(linkService.linksOf(Uri.parse(EXPERIENCE))).toEqual([]);
    expect(provider.remaining).toBe(0);
  });

  it('证据 ID、角色或 quote 与输入不精确匹配时拒绝整批写入', async () => {
    const messageEvidence = {
      kind: 'message' as const,
      messageId: 'source',
      role: 'user' as const,
      quote: '我偏好 TypeScript。',
    };
    const base = {
      category: 'workflow',
      topic: 'monorepo-migration',
      claim: '迁移前先固定依赖版本。',
      situation: ['仓库需要迁移。'],
      approach: ['固定依赖版本。'],
      reflection: ['本次迁移成功。'],
      evidence: [
        ...DISTILL_CASE_EVIDENCE,
        messageEvidence,
      ],
    };
    const cases = [
      {
        reason: 'message_not_in_input',
        evidence: { ...messageEvidence, messageId: 'missing' },
      },
      {
        reason: 'role_mismatch',
        evidence: { ...messageEvidence, role: 'assistant' as const },
      },
      {
        reason: 'quote_not_exact',
        evidence: { ...messageEvidence, quote: '我偏好 JavaScript。' },
      },
    ] as const;

    for (const item of cases) {
      let error: unknown;
      try {
        validateExperienceEvidence(
          [{ ...base, evidence: [...DISTILL_CASE_EVIDENCE, item.evidence] }],
          createContext().messages,
          DISTILL_CASES,
        );
      } catch (caught) {
        error = caught;
      }
      expect(error).toMatchObject({
        code: 'INVALID_ARGUMENT',
        details: { reason: item.reason },
      });
    }

    let mixedError: unknown;
    try {
      validateExperienceEvidence(
        [
          base,
          {
            ...base,
            topic: 'another-topic',
            evidence: [
              ...DISTILL_CASE_EVIDENCE,
              { ...messageEvidence, messageId: 'missing' },
            ],
          },
        ],
        createContext().messages,
        DISTILL_CASES,
      );
    } catch (caught) {
      mixedError = caught;
    }
    expect(mixedError).toMatchObject({
      code: 'INVALID_ARGUMENT',
      details: { reason: 'message_not_in_input' },
    });

    expect(await memory.listPending(Uri.parse(SCOPE))).toEqual([]);
    expect(linkService.linksOf(Uri.parse(EXPERIENCE))).toEqual([]);
  });

  it('links 写失败不让归档失败：记忆已落盘', async () => {
    const errorSpy = vi.spyOn(logger, 'error');
    const links: ExperiencePorts['links'] = {
      addLinks: () => {
        throw new Error('memory_link 写失败');
      },
    };
    const provider = new FakeLlmProvider([
      { json: { experiences: [{
        category: 'workflow',
        topic: 'monorepo-migration',
        claim: '照常落盘。',
        situation: ['写入关联边失败时。'],
        approach: ['继续写入记忆。'],
        reflection: ['本次记忆已落盘。'],
        evidence: DISTILL_CASE_EVIDENCE,
      }] } },
    ]);

    await expect(
      createDistillStep(provider, { links }).run(createContext()),
    ).resolves.toBeUndefined();

    expect((await memory.read(Uri.parse(EXPERIENCE)))?.fields['content']).toContain('照常落盘。');
    expect(errorSpy).toHaveBeenCalledWith(
      '记忆关联边写入失败，已忽略：记忆已落盘，可从 sources 重建。',
      expect.objectContaining({ uri: EXPERIENCE }),
    );
  });

  it('llm_disabled 时步骤被跳过，归档照常完成', async () => {
    const provider = new FakeLlmProvider([]);
    const step = createDistillStep(provider);
    let meta = createMeta();
    const writeDone = vi.fn(async () => undefined);
    const ports: StepContextPorts = {
      readMessages: async () => [],
      readArchiveMeta: async () => meta,
      writeArchiveMeta: async (next) => {
        meta = next;
      },
      latestArchiveOverview: async () => null,
      writeDone,
      logger,
    };
    const pipeline = new CommitPipeline({
      steps: [step],
      ports,
      logger,
      skippedSteps: new Map([['dreamer', 'llm_disabled']]),
    });

    await pipeline.run(Uri.parse(ARCHIVE), Uri.parse(SCOPE));

    // 步骤既不在 `skippedSteps` 里重复判，也不调模型。
    expect(provider.calls).toHaveLength(0);
    expect(meta.stepsDone).toEqual(['dreamer']);
    expect(meta.skippedSteps).toEqual([{ step: 'dreamer', reason: 'llm_disabled' }]);
    // 归档照常走到 `.done`：缺模型不是「无法归档」。
    expect(writeDone).toHaveBeenCalledTimes(1);
    expect(logger.warn).toHaveBeenCalledWith(
      'dreamer 被跳过：providers.llm.default.type 是 disabled',
      expect.objectContaining({ step: 'dreamer', reason: 'llm_disabled' }),
    );
    expect(await memory.listPending(Uri.parse(SCOPE))).toEqual([]);
  });
});

describe('SummaryInvalidateStep', () => {
  it('同一目录下的 N 个文件只触发一次父目录标记', async () => {
    const invalidate = vi.fn<(nodeUri: Uri) => Promise<{ recomputed: string[]; markedStale: string[]; stoppedAt: string }>>(async () => ({ recomputed: [], markedStale: [], stoppedAt: '' }));
    const step = new SummaryInvalidateStep({ summary: { invalidate }, logger });
    const written = ['a.md', 'b.md', 'c.md'].map((name) =>
      Uri.parse(`${SCOPE}/memories/preferences/${name}`),
    );

    await step.run(createContext({ state: new Map([[MERGE_RESULT_KEY, { written, deleted: [] }]]) }));

    expect(invalidate).toHaveBeenCalledTimes(1);
    expect(invalidate.mock.calls[0]?.[0].toString()).toBe(written[0]?.toString());
  });

  it('不同目录各触发一次', async () => {
    const invalidate = vi.fn<(nodeUri: Uri) => Promise<{ recomputed: string[]; markedStale: string[]; stoppedAt: string }>>(async () => ({ recomputed: [], markedStale: [], stoppedAt: '' }));
    const step = new SummaryInvalidateStep({ summary: { invalidate }, logger });
    const written = [
      Uri.parse(`${SCOPE}/memories/preferences/a.md`),
      Uri.parse(`${SCOPE}/memories/preferences/b.md`),
      Uri.parse(`${SCOPE}/memories/experiences/c.md`),
    ];

    await step.run(createContext({ state: new Map([[MERGE_RESULT_KEY, { written, deleted: [] }]]) }));

    expect(invalidate).toHaveBeenCalledTimes(2);
  });

  it('删除的 URI 也进失效集合', async () => {
    const invalidate = vi.fn<(nodeUri: Uri) => Promise<{ recomputed: string[]; markedStale: string[]; stoppedAt: string }>>(async () => ({ recomputed: [], markedStale: [], stoppedAt: '' }));
    const step = new SummaryInvalidateStep({ summary: { invalidate }, logger });

    await step.run(
      createContext({
        state: new Map([
          [MERGE_RESULT_KEY, { written: [], deleted: [Uri.parse(`${SCOPE}/memories/preferences/x.md`)] }],
        ]),
      }),
    );

    expect(invalidate).toHaveBeenCalledTimes(1);
  });

  it('没有合并结果时不做任何标记', async () => {
    const invalidate = vi.fn<(nodeUri: Uri) => Promise<{ recomputed: string[]; markedStale: string[]; stoppedAt: string }>>(async () => ({ recomputed: [], markedStale: [], stoppedAt: '' }));
    const step = new SummaryInvalidateStep({ summary: { invalidate }, logger });

    await step.run(createContext());

    expect(invalidate).not.toHaveBeenCalled();
    expect(logger.debug).toHaveBeenCalledWith(
      '没有记忆写入，跳过摘要失效',
      expect.objectContaining({ archive: ARCHIVE }),
    );
  });
});
