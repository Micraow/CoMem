/**
 * 阶段一的重放与共享元数据写入（架构文档 §10.1、§10.4）。
 *
 * 从 `archive.ts` 拆出来：这些函数只在「崩溃后补完」与「收尾写会话元数据」时跑，
 * 与正常路径的六步提交不是同一条阅读线。拆分后 `archive.ts` 只保留首次提交。
 */

import type { ArchiveMeta, ArchiveTaskPayload } from '../../domain/archive.js';
import type { CallerIdentity } from '../../domain/identity.js';
import type { SessionMessage } from '../../domain/session.js';
import type { Uri } from '../../domain/uri.js';

import { listArchiveUris, recordArchivedMessages } from './archive-index.js';
import { notifyNodeWritten } from './hooks.js';
import { readMessages, serializeMessages, sumTokens } from './messages.js';
import type { ArchivePorts, CommitPhase1Result } from './ports.js';
import { ensureProjectBinding } from './project.js';
import {
  messagesSha256 as sha256OfMessages,
  messagesUri,
  requireSession,
} from './storage.js';

export function projectFields(projectId: string | undefined): { projectId?: string } {
  if (projectId === undefined) {
    return {};
  }
  return { projectId };
}

/**
 * 补完一次停在 `preparing` 的归档。
 *
 * 读归档的 `messages.jsonl`（步骤 2 已经原子写完，内容完整），把 live 重写成
 * 「排除这些消息 ID」，再写 `ready` 与任务。不重新分配序号：这个归档目录就是
 * 这次提交的产物。
 */
export async function resumeArchive(
  ports: ArchivePorts,
  sessionUri: Uri,
  archiveUri: Uri,
  identity?: CallerIdentity,
): Promise<CommitPhase1Result> {
  const archiveId = archiveUri.name;
  const existing = await ports.meta.readArchive(archiveUri);
  const sessionMeta = await requireSession(ports.meta, sessionUri);
  const projectId = existing?.projectId ?? sessionMeta.projectId;
  if (projectId !== undefined) {
    await ensureProjectBinding(ports, sessionUri, sessionMeta, projectId);
  }
  const archived = await readMessages(ports.store, messagesUri(archiveUri));
  const messagesSha256 = await sha256OfMessages(ports.store, messagesUri(archiveUri));
  recordArchivedMessages(ports, sessionUri, archiveUri, archived);
  // 崩溃可能停在「归档消息写完、索引行没写」之间：补完时把归档节点补上。
  await notifyNodeWritten(ports, messagesUri(archiveUri));
  const live = await readMessages(ports.store, messagesUri(sessionUri));
  const archivedMessageIds = new Set(archived.map((message) => message.id));
  const retained = live.filter((message) => !archivedMessageIds.has(message.id));

  // 步骤 4 重放：已经归档的消息从 live 里去掉。
  await ports.store.writeText(messagesUri(sessionUri), serializeMessages(retained));
  await notifyNodeWritten(ports, messagesUri(sessionUri));

  // 步骤 5 重放。
  const ready: ArchiveMeta = {
    archiveId,
    ...projectFields(projectId),
    phase1: {
      status: 'ready',
      messagesSha256,
      archivedMessageIds: [...archivedMessageIds],
      retainedMessageIds: retained.map((message) => message.id),
    },
    stepsDone: existing?.stepsDone ?? [],
    // 补完归档时保留已经记录过的跳过原因：阶段二可能已经跑过并跳过了某几步。
    skippedSteps: existing?.skippedSteps ?? [],
    taskId: existing?.taskId ?? null,
  };
  await ports.meta.writeArchive(archiveUri, ready);

  // 步骤 6 重放：任务已经建过就复用，不再造第二个。
  let taskId = ready.taskId;
  if (taskId === null) {
    const task = ports.tasks.create('archive', {
      sessionUri: sessionUri.toString(),
      archiveUri: archiveUri.toString(),
      archiveId,
      ...projectFields(projectId),
      ...(identity === undefined
        ? {}
        : { identity: { subject: identity.subject, principals: [...identity.principals] } }),
    } satisfies ArchiveTaskPayload);
    taskId = task.id;
    await ports.meta.writeArchive(archiveUri, { ...ready, taskId });
  }

  await writeSessionMeta(ports, sessionUri, retained);
  ports.logger.warn('补完了中断的归档。', {
    uri: sessionUri.toString(),
    archiveUri: archiveUri.toString(),
    archivedCount: archived.length,
    taskId,
  });
  return { taskId, archiveUri, archivedCount: archived.length };
}

/**
 * 找停在 `preparing` 的归档（或只有目录、没有元数据的归档）。
 *
 * 取序号最小的一个：正常崩溃只会留下一个，出现多个说明磁盘状态被手工改过，
 * 从最早的开始补才能保持归档顺序。
 */
export async function findInterruptedArchive(
  ports: ArchivePorts,
  historyUri: Uri,
): Promise<Uri | null> {
  for (const archiveUri of await listArchiveUris(ports.store, historyUri)) {
    const meta = await ports.meta.readArchive(archiveUri);
    if (meta === null || meta.phase1.status === 'preparing') {
      return archiveUri;
    }
  }
  return null;
}

export async function writeSessionMeta(
  ports: ArchivePorts,
  sessionUri: Uri,
  retained: readonly SessionMessage[],
): Promise<void> {
  const meta = await requireSession(ports.meta, sessionUri);
  await ports.meta.writeSession(sessionUri, {
    ...meta,
    commitCount: meta.commitCount + 1,
    lastCommitAt: new Date().toISOString(),
    pendingTokens: sumTokens(retained),
  });
}
