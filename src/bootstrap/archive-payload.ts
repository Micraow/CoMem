/**
 * 归档任务载荷的运行时校验（架构文档 §10.1、§10.4）。
 *
 * `payload` 来自数据库的 JSON 列，不能按类型断言直接使用：字段改名、手改数据库、
 * 版本升级都会让形状对不上。校验和解析放在这里，执行器只消费已经收窄的值。
 */

import type { ArchiveTaskPayload } from '../domain/archive.js';
import type { CallerIdentity } from '../domain/identity.js';
import { parseCallerIdentity } from '../domain/identity.js';
import { Uri } from '../domain/uri.js';

/** 会话目录名（`services/session.ts` 的私有常量，同一个布局）。 */
const SESSIONS_DIRECTORY_NAME = 'sessions';

export function readArchivePayload(payload: unknown): ArchiveTaskPayload | null {
  if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) {
    return null;
  }
  const record = payload as Record<string, unknown>;
  const sessionUri = record['sessionUri'];
  const archiveUri = record['archiveUri'];
  const archiveId = record['archiveId'];
  const projectId = record['projectId'];
  const identity = readCallerIdentity(record['identity']);
  if (identity === null) {
    return null;
  }
  if (
    typeof sessionUri !== 'string' ||
    typeof archiveUri !== 'string' ||
    typeof archiveId !== 'string'
  ) {
    return null;
  }
  if (projectId !== undefined && typeof projectId !== 'string') {
    return null;
  }
  let result: ArchiveTaskPayload = { sessionUri, archiveUri, archiveId };
  if (projectId !== undefined) {
    result = { ...result, projectId };
  }
  if (identity !== undefined) {
    result = { ...result, identity };
  }
  return result;
}

/**
 * 解析并校验任务载荷里的调用方身份。
 *
 * 缺省（旧任务）返回 `undefined`；形状不对返回 `null`，让任务按坏载荷失败，而不是
 * 把 `undefined` 当身份传给 ACL 求值。
 */
function readCallerIdentity(value: unknown): CallerIdentity | null | undefined {
  if (value === undefined) {
    return undefined;
  }
  return parseCallerIdentity(value);
}

/**
 * 会话 URI 的作用域根：`{scope}/sessions/{id}` 去掉最后两段。
 *
 * 记忆 URI 由 `renderMemoryUri(scopeUri, ...)` 拼出来（`comem://user/alice/memories/...`），
 * 传会话 URI 会写到 `sessions/sess_xxx/memories/` 下——一份谁都找不到的记忆。项目
 * 会话的作用域是 `comem://user/alice/projects/foo`，所以不能退化成「scope + rootId」。
 *
 * 形状对不上返回 `null`：这是载荷写坏了，不是用户的输入错误。
 */
export function sessionScopeOf(sessionUri: string): Uri | null {
  const parsed = Uri.tryParse(sessionUri);
  if (parsed === null) {
    return null;
  }
  const sessionsDirectory = parsed.parent();
  if (sessionsDirectory === null || sessionsDirectory.name !== SESSIONS_DIRECTORY_NAME) {
    return null;
  }
  return sessionsDirectory.parent();
}
