/**
 * 提交管线第 1 步：归档摘要（架构文档 §9.1、§9.2、§10.1、§10.5）。
 *
 * 归档目录 `archive_NNN/` 本身是一个目录节点：它的 `.abstract.md` 是 L0，
 * `.overview.md` 是 L1。这一步把它按 §9.2 自底向上生成出来，后续步骤（记忆抽取、
 * 摘要失效）依赖它已有的摘要基线。
 *
 * ## 工作记忆（§10.5）
 *
 * 开启工作记忆时直接生成结构化 L1，L0 从中提取。关闭时生成普通归档摘要。
 */

import { ComemError } from '../../../domain/errors.js';
import type { LlmPrompt } from '../../../domain/llm.js';
import type { Logger } from '../../../domain/log.js';
import { renderMessageText, type SessionMessage } from '../../../domain/session.js';
import { extractAbstract } from '../../../domain/summary.js';

import type { LlmService } from '../../llm.js';
import type { SummaryService } from '../../summary.js';

import { CommitStep, type StepContext } from '../pipeline.js';

export interface WorkingMemoryInput {
  readonly messages: readonly SessionMessage[];
  /** 上一个归档的工作记忆；第一次提交为 `null`（§10.5） */
  readonly previousOverview: string | null;
}

export interface ArchiveSummaryStepDeps {
  readonly summary: Pick<SummaryService, 'regenerate' | 'replace'>;
  readonly llm: Pick<LlmService, 'generate'>;
  readonly workingMemory: {
    /** §18 的 `memory.workingMemory.enabled`，v1 默认 `false` */
    readonly enabled: boolean;
  };
  readonly logger: Logger;
}

/** 6 段工作记忆的结构（架构文档 §10.5 的代码块，逐字对应）。 */
const WORKING_MEMORY_SECTIONS = [
  '## 分析',
  '## 主要请求与意图',
  '## 关键概念',
  '## 待办',
  '## 背景约束',
  '## 相关上下文',
] as const;

function buildWorkingMemoryPrompt(input: WorkingMemoryInput): LlmPrompt {
  const system = [
    '你是 CoMem 的会话归档器。把一段刚结束的会话压缩成一份结构化的工作记忆，',
    '让下一次提交能判断「这次聊的偏好是延续还是改变」。',
    '',
    '## 输出结构',
    '只输出 Markdown 正文，不要 frontmatter，不要代码块，不要解释：',
    [
      '# 会话工作记忆',
      '',
      '**一行概述**：[主题]：[意图] | [结果] | [状态]',
      '',
      ...WORKING_MEMORY_SECTIONS.flatMap((section) => [section, '', '<内容>', '']),
    ].join('\n'),
    '## 约束',
    '- 六个二级标题必须原样出现，顺序不变，每段都要写；没有内容时写「无」。',
    '- 一行概述放在正文最前面，不单独占一个标题。',
    '- 只写会话里真的出现过的事实，不要编造。',
  ].join('\n');

  const transcript =
    input.messages.length === 0
      ? '（这次没有会话消息。）'
      : input.messages.map((message) => `### ${message.role}\n${renderMessageText(message)}`).join('\n\n');

  const sections = [`## 会话记录`, transcript];
  if (input.previousOverview !== null && input.previousOverview.trim() !== '') {
    // §10.5：上一个归档的概览让抽取知道「上次聊到哪」。放在会话记录之前，
    // 模型先看到历史再看这次的增量，叙述顺序与时间顺序一致。
    sections.unshift('## 上一次归档的工作记忆', input.previousOverview);
  }
  sections.push('## 任务', '按上面的结构输出工作记忆。');

  return { system, messages: [{ role: 'user', content: sections.join('\n\n') }] };
}

export class ArchiveSummaryStep extends CommitStep {
  readonly name = 'archive_summary' as const;

  readonly #summary: ArchiveSummaryStepDeps['summary'];
  readonly #llm: ArchiveSummaryStepDeps['llm'];
  readonly #workingMemory: ArchiveSummaryStepDeps['workingMemory'];
  readonly #logger: Logger;

  constructor(deps: ArchiveSummaryStepDeps) {
    super();
    this.#summary = deps.summary;
    this.#llm = deps.llm;
    this.#workingMemory = deps.workingMemory;
    this.#logger = deps.logger;
  }

  async run(context: StepContext): Promise<void> {
    if (
      context.meta.skippedSteps.some(
        (entry) => entry.step === 'memory_extract' && entry.reason === 'coarse_filtered',
      )
    ) {
      const messageCount = context.messages.length;
      const abstract = `共 ${String(messageCount)} 条消息；没有可提取的有效用户输入或正文过短，按粗筛规则跳过摘要生成与记忆抽取。`;
      await this.#summary.replace(context.archiveUri, {
        abstract,
        overview: `# 粗筛归档\n\n${abstract}`,
        degraded: false,
      });
      this.#logger.info('粗筛归档已写占位摘要', {
        archive: context.archiveUri.toString(),
        messageCount,
      });
      return;
    }

    if (!this.#workingMemory.enabled) {
      await this.#summary.regenerate(context.archiveUri);
      return;
    }

    const result = await this.#llm.generate(
      buildWorkingMemoryPrompt({
        messages: context.messages,
        previousOverview: context.latestArchiveOverview,
      }),
      { purpose: 'working_memory' },
    );
    const overview = result.text;
    if (overview.trim() === '') {
      throw new ComemError('PROVIDER_UNAVAILABLE', '工作记忆生成结果为空，已中止这次提交。', {
        archive: context.archiveUri.toString(),
      });
    }

    await this.#summary.replace(context.archiveUri, {
      abstract: extractAbstract(overview),
      overview,
      degraded: false,
    });
    this.#logger.info('归档工作记忆已生成', {
      archive: context.archiveUri.toString(),
      overviewChars: overview.length,
    });
  }
}
