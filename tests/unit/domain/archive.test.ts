import { describe, expect, it } from 'vitest';

import { isLowValueArchive } from '../../../src/domain/archive.js';
import type { ContentPart, SessionMessage } from '../../../src/domain/session.js';

function message(id: string, role: SessionMessage['role'], text: string): SessionMessage {
  const parts: ContentPart[] = [{ kind: 'text', text }];
  return { id, role, parts, createdAt: '2026-12-03T00:00:00.000Z', turn: 1 };
}

describe('isLowValueArchive', () => {
  it('没有用户消息时判为低价值', () => {
    expect(isLowValueArchive([message('a', 'assistant', '一段很长的回答'.repeat(100))])).toBe(true);
  });

  it('只有寒暄时判为低价值', () => {
    expect(
      isLowValueArchive([
        message('a', 'user', '你好'),
        message('b', 'assistant', '你好，有什么可以帮你？'),
      ]),
    ).toBe(true);
  });

  it('正文过短时判为低价值', () => {
    expect(
      isLowValueArchive([
        message('a', 'user', '这个怎么弄'),
        message('b', 'assistant', '这样弄。'),
      ]),
    ).toBe(true);
  });

  it('有实质问题且正文足够长时保留', () => {
    expect(
      isLowValueArchive([
        message('a', 'user', '这个项目为什么在并发 24 路时开始返 502？'),
        message('b', 'assistant', '上游连接池和限流共同作用。'.repeat(60)),
      ]),
    ).toBe(false);
  });
});
