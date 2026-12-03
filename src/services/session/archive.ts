/**
 * 阶段一提交（架构文档 §10.1 的两阶段、§10.2 的归档边界、§6.5–6.6 的目录形状）。
 *
 * 六步顺序不能变：分配归档序号 → 写归档消息 → 写 `preparing` 元数据 → 重写 live
 * → 元数据置 `ready` → 建任务。`.done` 只在阶段二最后写，这里是唯一的完成信号。
 *
 * 重放时先找 `preparing` 的归档，读它的 `messages.jsonl`（步骤 2 是原子写，文件
 * 一定完整），再把 live 重写成「排除这些消息 ID」——两种崩溃时序下结果一致，且已经
 * 归档的消息不会被重复计数。
 *
 * 并发：`add_message` 与阶段一用同一把 `TREE` 锁（§10.6）；锁由公开方法
 * `SessionService.commitPhase1` 持有，本模块的函数都在锁内运行。
 */

import type { ArchiveMeta, ArchiveTaskPayload } from '../../domain/archive.js';
import { isLowValueArchive } from '../../domain/archive.js';
import { ComemError } from '../../domain/errors.js';
import type { CallerIdentity } from '../../domain/identity.js';
import type { Uri } from '../../domain/uri.js';

import { recordArchivedMessages } from './archive-index.js';
import {
  findInterruptedArchive,
  projectFields,
  resumeArchive,
  writeSessionMeta,
} from './archive-resume.js';
import { notifyNodeWritten } from './hooks.js';
import { serializeMessages } from './messages.js';
import type { ArchivePorts, CommitPhase1Result } from './ports.js';
import { ensureProjectBinding, projectBindingOf } from './project.js';
import {
  ARCHIVE_DIRECTORY_PREFIX,
  ARCHIVE_SEQUENCE_DIGITS,
  historyUri as historyOf,
  messagesSha256 as sha256OfMessages,
  messagesUri,
  requireSession,
} from './storage.js';


/**
 * 阶段一（§10.1）。**调用方必须已持有会话的 `TREE` 锁**。
 *
 * 六步的顺序见文件头。任何一步崩溃，下一次调用都会从 `preparing` 的归档继续。
 */
export async function commitPhase1(
  ports: ArchivePorts,
  sessionUri: Uri,
  requestedProjectId?: string,
  coarseFilter?: { readonly minChars: number },
  identity?: CallerIdentity,
): Promise<CommitPhase1Result> {
  const initialMeta = await requireSession(ports.meta, sessionUri);
  const historyUri = historyOf(sessionUri, ports.archiveDirectoryName);
  const interrupted = await findInterruptedArchive(ports, historyUri);
  const interruptedMeta =
    interrupted === null ? null : await ports.meta.readArchive(interrupted);
  const frozenProjectId = interruptedMeta?.projectId;
  const requestedProject =
    requestedProjectId === undefined
      ? undefined
      : projectBindingOf(sessionUri, requestedProjectId).projectId;
  if (
    frozenProjectId !== undefined &&
    requestedProject !== undefined &&
    frozenProjectId !== requestedProject
  ) {
    throw new ComemError(
      'CONFLICT',
      `中断归档已冻结项目 ${frozenProjectId}，不能改为 ${requestedProject}。`,
      {
        uri: sessionUri.toString(),
        archiveUri: interrupted?.toString(),
        frozenProjectId,
        projectId: requestedProject,
      },
    );
  }
  await ensureProjectBinding(
    ports,
    sessionUri,
    initialMeta,
    frozenProjectId ?? requestedProject,
  );
  if (interrupted !== null) {
    if (await ports.store.exists(messagesUri(interrupted))) {
      return resumeArchive(ports, sessionUri, interrupted, identity);
    }
    // 崩溃在步骤 1 与 2 之间：只有空目录，没有消息。删掉重新分配。
    await ports.store.remove(interrupted, { recursive: true });
  }

  const session = await ports.loadSession(sessionUri);
  const keepRecentCount = ports.autoCommit.keepRecentCount;
  const archived =
    keepRecentCount <= 0
      ? session.messages
      : session.messages.slice(0, Math.max(0, session.messages.length - keepRecentCount));
  if (archived.length === 0) {
    // 空归档只会产出一个空任务：没有消息可抽取，阶段二会写一份空摘要再标记完成。
    // 拒绝比制造一个没有内容的归档更诚实。
    throw new ComemError('INVALID_ARGUMENT', `没有可归档的消息：${sessionUri.toString()}`, {
      uri: sessionUri.toString(),
      messageCount: session.messages.length,
      keepRecentCount,
    });
  }
  const retained = session.messages.slice(archived.length);
  const coarse =
    coarseFilter !== undefined && isLowValueArchive(archived, coarseFilter.minChars);

  // 步骤 1：分配归档序号。
  const archiveId = await nextArchiveId(ports, sessionUri);
  const archiveUri = historyUri.child(archiveId);

  // 步骤 2：写归档消息（原子写）。
  await ports.store.writeText(messagesUri(archiveUri), serializeMessages(archived));
  // 消息已经在归档里了：重投的同一批不能再落回 live。索引只在本进程有缓存时
  // 更新，没有缓存就等下一次 `addMessage` 从磁盘重建。
  recordArchivedMessages(ports, sessionUri, archiveUri, archived);
  const messagesSha256 = await sha256OfMessages(ports.store, messagesUri(archiveUri));
  // 归档目录里的「原始对话」也要是一个可寻址的节点：不建索引行 / 不物化权限，
  // 用户点开归档只看得到元数据（见 `SessionServiceOptions.observer`）。
  await notifyNodeWritten(ports, messagesUri(archiveUri));

  // 步骤 3：`.meta.json` 先写 `preparing`。到这里为止，归档消息已经完整落盘。
  const preparing: ArchiveMeta = {
    archiveId,
    ...projectFields(session.projectId),
    phase1: {
      status: 'preparing',
      messagesSha256,
      archivedMessageIds: archived.map((message) => message.id),
      retainedMessageIds: retained.map((message) => message.id),
    },
    stepsDone: [],
    // 阶段一不跳过步骤；粗筛在阶段一写元数据时就标好，阶段二据此跳过记忆步骤。
    skippedSteps: coarse
      ? (['memory_extract', 'memory_merge', 'dreamer'] as const).map((step) => ({
          step,
          reason: 'coarse_filtered' as const,
        }))
      : [],
    taskId: null,
  };
  await ports.meta.writeArchive(archiveUri, preparing);

  // 步骤 4：重写 live 消息，只保留 keepRecentCount 条。
  await ports.store.writeText(messagesUri(sessionUri), serializeMessages(retained));
  await notifyNodeWritten(ports, messagesUri(sessionUri));

  // 步骤 5：`phase1` 置 `ready`。**不写 `.done`**——那是阶段二的最后一步。
  const ready: ArchiveMeta = { ...preparing, phase1: { ...preparing.phase1, status: 'ready' } };
  await ports.meta.writeArchive(archiveUri, ready);

  // 步骤 6：建任务，并把 taskId 回填进归档元数据。
  const task = ports.tasks.create('archive', {
    sessionUri: sessionUri.toString(),
    archiveUri: archiveUri.toString(),
    archiveId,
    ...projectFields(session.projectId),
    ...(identity === undefined
      ? {}
      : { identity: { subject: identity.subject, principals: [...identity.principals] } }),
  } satisfies ArchiveTaskPayload);
  await ports.meta.writeArchive(archiveUri, { ...ready, taskId: task.id });

  await writeSessionMeta(ports, sessionUri, retained);
  ports.logger.info('阶段一归档完成', {
    uri: sessionUri.toString(),
    archiveUri: archiveUri.toString(),
    archivedCount: archived.length,
    taskId: task.id,
  });
  return { taskId: task.id, archiveUri, archivedCount: archived.length };
}



/**
 * 下一个归档序号：会话的 `commitCount + 1`（§10.2「单调递增，从不复用」）。
 *
 * **不能用「`history/` 里的最大序号 + 1」**：删掉最新的归档目录之后，那个编号会
 * 被下一次提交重新分配。归档编号是归档的身份证——`memory_diff.json`、任务
 * payload、控制台的归档列表都按它引用，复用会让两条不同的归档指向同一个名字。
 *
 * 计数器放在 `.meta.json` 的 `commitCount` 里：它是文件，删库不丢（§7），而且
 * 本来就随每次提交递增，不需要另存一份。`history/` 目录仍然可以随时重建。
 */
async function nextArchiveId(ports: ArchivePorts, sessionUri: Uri): Promise<string> {
  const meta = await requireSession(ports.meta, sessionUri);
  return `${ARCHIVE_DIRECTORY_PREFIX}${String(meta.commitCount + 1).padStart(
    ARCHIVE_SEQUENCE_DIGITS,
    '0',
  )}`;
}
