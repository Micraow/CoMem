/**
 * 确定性整理记忆：合并共享别名、规范化同名、以及人工核对过的同一设备/服务器页面。
 *
 * 默认 dry-run，只打印计划；加 `--apply` 才写盘。`--scope` 指定作用域，
 * 例如 `--scope comem://user/pengbo`。`--apply` 前会把 entities/ 与 cases/
 * 整目录备份到 `<dataDir>/_meta/organize-backup-*`，并写 manifest.json。
 *
 * 不做模型改写；正文按段落去重后追加。`--apply` 完成后会重建 entities 与 cases
 * 的目录摘要。这个脚本只在服务停止时运行，避免与后台写入竞争。
 */
import { cpSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { createContainer } from '../src/bootstrap/container.js';
import {
  casesMemoryType,
  entitiesMemoryType,
  getMemoryType,
} from '../src/domain/memory-types/index.js';
import { Uri } from '../src/domain/uri.js';
import type { MemoryRecord } from '../src/services/memory/query.js';

interface Page {
  readonly id: number;
  readonly uri: Uri;
  readonly name: string;
  readonly kind: string;
  readonly summary: string;
  readonly content: string;
  readonly aliases: readonly string[];
  readonly sources: readonly string[];
  readonly entityId: string | null;
}

const GENERIC_ALIASES = new Set([
  'linux', 'arch', 'archlinux', 'windows', 'win11', 'mac', 'macos', 'vps', 'server',
  'project', '系统', '电脑', '服务器', '项目', '笔记本', 'desktop', 'environment',
]);

/** 人工核对过、无法只靠名称/别名自动归并的同一对象。 */
const CURATED_GROUPS: readonly (readonly string[])[] = [
  // 同一台 ThinkBook 16+ 2025 笔记本（设备页，不含操作系统/桌面环境实体）。
  ['arch-laptop', 'archlinux-laptop', 'arch-linux-laptop', 'arch-windows-dualboot-laptop',
    'core-ultra-9-285h-laptop', 'thinkbook-16-2025', 'thinkbook-16-plus-2025',
    'thinkbook-16-plus', 'thinkbook16-plus-2025'],
  // 同一个 KDE Wayland 桌面环境。
  ['arch-linux-kde-desktop', 'archlinux-kde-wayland-desktop'],
  // 北京航空航天大学。
  ['buaa', 'beihang-university', 'beijing-hangkong-hangtian-daxue'],
  // Azure 新加坡 / pengs 主机。
  ['azure-server', 'azure-singapore-server', 'azure-server-pengs', 'pengs-azure-server'],
  // Azure 香港 20.247.125.228。
  ['azurehk-server', 'azurehk-vm', 'azurehk-codexpro-server', 'azurehk-node',
    'azurehk-proxy-service', 'azure-hk-proxy-server', 'azure-vm'],
  // 同一个个人博客 / 站点项目。
  ['pengs-blog', 'pengs-top-blog'],
  // 同一个 EasyTier mesh。
  ['easytier-mesh-network', 'easytier-network'],
  // 同一个 RDMA WAN 研究项目。
  ['rdma-wan-optimization-ns3', 'rdma-wan-optimization'],
  // 同一个 UniHW LaTeX 模板。
  ['unihw-latex-template', 'unihw-template'],
  // 同一台 Debian 博客服务器。
  ['debian-blog-server', 'debian-server'],
];

const argv = process.argv.slice(2);
const option = (name: string): string | undefined => {
  const index = argv.indexOf(name);
  return index >= 0 ? argv[index + 1] : undefined;
};
const scopeText = option('--scope');
if (scopeText === undefined) {
  throw new Error('用法：organize-memories.ts --scope comem://user/<id> [--apply] [--config <path>]');
}
const apply = argv.includes('--apply');
const containerArgv = ['--config', option('--config') ?? 'config.yaml'];
const dataDirOption = option('--data-dir');
if (dataDirOption !== undefined) containerArgv.push('--data-dir', dataDirOption);
const container = await createContainer({ argv: containerArgv });
const { db, services, config, logger } = container;
const scope = Uri.parse(scopeText);
const scopeDir = scope.toString().replace('comem://', '');
const backupRoot = option('--backup-dir') ??
  join(config.dataDir, '_meta', `organize-backup-${new Date().toISOString().replace(/[:.]/g, '-')}`);
if (apply) mkdirSync(backupRoot, { recursive: true });

function backup(name: string): void {
  cpSync(join(config.dataDir, scopeDir, 'memories', name), join(backupRoot, name), {
    recursive: true,
  });
}

function aliasesOf(record: MemoryRecord): string[] {
  const raw = record.fields['aliases'];
  if (!Array.isArray(raw)) return [];
  return raw.filter((value): value is string => typeof value === 'string')
    .map((value) => value.trim())
    .filter((value) => value !== '' && value !== '[]');
}

async function pagesOf(memoryType: 'entities' | 'cases'): Promise<Page[]> {
  const rows = db.prepare(
    `SELECT uri, abstract FROM node
      WHERE level = 'L2' AND status = 'active' AND context_type = 'memory'
        AND memory_type = ? AND uri LIKE ? AND uri NOT GLOB '*/.history*'
      ORDER BY uri`,
  ).all(memoryType, `${scope.toString()}/memories/%`) as { uri: string; abstract: string | null }[];
  const pages: Page[] = [];
  for (const row of rows) {
    const uri = Uri.parse(row.uri);
    const record = await services.memory.read(uri);
    if (record === null) continue;
    pages.push({
      id: pages.length + 1,
      uri,
      name: typeof record.fields['name'] === 'string' ? record.fields['name'] : uri.name,
      kind: typeof record.fields['kind'] === 'string' ? record.fields['kind'] : '',
      summary: row.abstract ?? '',
      content: typeof record.fields['content'] === 'string' ? record.fields['content'] : '',
      aliases: aliasesOf(record),
      sources: record.sources,
      entityId: record.entityId ?? null,
    });
  }
  return pages;
}

function compact(value: string): string {
  return value.toLocaleLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
}

function normalText(value: string): string {
  return value.toLocaleLowerCase().replace(/\s+/g, '').replace(/[^\p{L}\p{N}]+/gu, '');
}

function paragraphs(value: string): string[] {
  return value.split(/\n{2,}/).map((part) => part.trim()).filter((part) => part !== '');
}

function mergeContent(canonical: Page, others: readonly Page[]): string {
  const seen = new Set(paragraphs(canonical.content).map(normalText));
  const merged = [canonical.content.trim()];
  for (const page of others) {
    const unique = paragraphs(page.content).filter((part) => {
      const key = normalText(part);
      if (key === '' || seen.has(key)) return false;
      seen.add(key);
      return true;
    });
    if (unique.length === 0) continue;
    merged.push(`### 合并自 ${page.name}\n\n${unique.join('\n\n')}`);
  }
  return merged.filter((part) => part !== '').join('\n\n');
}

function canonicalOf(pages: readonly Page[]): Page {
  return [...pages].sort((left, right) =>
    right.sources.length - left.sources.length ||
    right.content.length - left.content.length ||
    left.name.localeCompare(right.name),
  )[0] as Page;
}

function unionFind(pages: readonly Page[]): Map<string, Page[]> {
  const parent = new Map<string, string>();
  const find = (key: string): string => {
    const value = parent.get(key) ?? key;
    if (value === key) return key;
    const root = find(value);
    parent.set(key, root);
    return root;
  };
  const union = (left: string, right: string): void => {
    const a = find(left);
    const b = find(right);
    if (a !== b) parent.set(b, a);
  };
  for (const page of pages) {
    for (const key of [page.name, ...page.aliases]) {
      const value = compact(key);
      if (value.length < 2 || GENERIC_ALIASES.has(value)) continue;
      parent.set(value, find(value));
      union(page.name, value);
    }
  }
  for (const group of CURATED_GROUPS) {
    const first = group[0];
    if (first === undefined) continue;
    for (const name of group.slice(1)) union(first, name);
  }
  const buckets = new Map<string, Page[]>();
  for (const page of pages) {
    const root = find(page.name);
    const bucket = buckets.get(root) ?? [];
    bucket.push(page);
    buckets.set(root, bucket);
  }
  return buckets;
}

interface AppliedGroup {
  readonly canonical: string;
  readonly removed: readonly string[];
  readonly aliases: readonly string[];
}

async function mergeEntityGroups(
  groups: Iterable<readonly Page[]>,
): Promise<{ readonly applied: AppliedGroup[]; readonly remap: Map<string, string> }> {
  const applied: AppliedGroup[] = [];
  const remap = new Map<string, string>();
  for (const group of groups) {
    if (group.length < 2) continue;
    const canonical = canonicalOf(group);
    const others = group.filter((page) => page !== canonical);
    if (canonical.entityId !== null) {
      for (const page of others) {
        if (page.entityId !== null) remap.set(page.entityId, canonical.entityId);
      }
    }
    const aliases = new Map<string, string>();
    for (const page of group) {
      for (const value of [page.name, ...page.aliases]) {
        const text = value.trim();
        const key = text.toLocaleLowerCase();
        const compactKey = compact(text);
        if (text === '' || compactKey.length < 2 || GENERIC_ALIASES.has(compactKey)) continue;
        if (!aliases.has(key)) aliases.set(key, text);
      }
    }
    const content = mergeContent(canonical, others);
    const sources = [...new Set(group.flatMap((page) => page.sources))];
    if (apply) {
      await services.memory.upsertMemory(scope, entitiesMemoryType, {
        uri: canonical.uri,
        update: () => {
          const fields: Record<string, unknown> = {
            aliases: [...aliases.values()],
            content,
          };
          if (canonical.kind !== '') fields['kind'] = canonical.kind;
          return fields;
        },
        provenance: { sources: sources.map((source) => Uri.parse(source)) },
      });
      for (const page of others) await services.memory.remove(page.uri);
    }
    applied.push({
      canonical: canonical.uri.toString(),
      removed: others.map((page) => page.uri.toString()),
      aliases: [...aliases.values()],
    });
    logger.info('已合并实体页面。', {
      canonical: canonical.uri.toString(), removed: others.length,
    });
  }
  return { applied, remap };
}

function grams(value: string): Set<string> {
  const text = value.toLocaleLowerCase().replace(/[\s`#*_>\-\]()（），。；：！？、,.|]+/gu, '');
  return new Set(Array.from({ length: Math.max(0, text.length - 1) }, (_v, index) => text.slice(index, index + 2)));
}

function similarity(left: string, right: string): number {
  const a = grams(left);
  const b = grams(right);
  if (a.size === 0 || b.size === 0) return 0;
  let overlap = 0;
  for (const value of a) if (b.has(value)) overlap += 1;
  return overlap / (a.size + b.size - overlap);
}

async function mergeCases(pages: readonly Page[]): Promise<AppliedGroup[]> {
  const parent = pages.map((_page, index) => index);
  const find = (index: number): number => {
    while (parent[index] !== index) {
      parent[index] = parent[parent[index] as number] as number;
      index = parent[index] as number;
    }
    return index;
  };
  for (let left = 0; left < pages.length; left += 1) {
    for (let right = left + 1; right < pages.length; right += 1) {
      const a = pages[left] as Page;
      const b = pages[right] as Page;
      if (similarity(`${a.summary} ${a.content}`, `${b.summary} ${b.content}`) >= 0.35) {
        parent[find(right)] = find(left);
      }
    }
  }
  const buckets = new Map<number, Page[]>();
  for (const [index, page] of pages.entries()) {
    const root = find(index);
    const bucket = buckets.get(root) ?? [];
    bucket.push(page);
    buckets.set(root, bucket);
  }
  const applied: AppliedGroup[] = [];
  for (const group of buckets.values()) {
    if (group.length < 2) continue;
    const canonical = canonicalOf(group);
    const others = group.filter((page) => page !== canonical);
    const sources = [...new Set(group.flatMap((page) => page.sources))];
    if (apply) {
      await services.memory.upsertMemory(scope, casesMemoryType, {
        uri: canonical.uri,
        update: () => ({ content: mergeContent(canonical, others) }),
        provenance: { sources: sources.map((source) => Uri.parse(source)) },
      });
      for (const page of others) await services.memory.remove(page.uri);
    }
    applied.push({
      canonical: canonical.uri.toString(),
      removed: others.map((page) => page.uri.toString()),
      aliases: [],
    });
    logger.info('已合并案例页面。', {
      canonical: canonical.uri.toString(), removed: others.length,
    });
  }
  return applied;
}

async function repairEntityRefs(remap: ReadonlyMap<string, string>): Promise<number> {
  if (remap.size === 0) return 0;
  const dangling = db.prepare(
    `SELECT DISTINCT r.uri FROM memory_entity_ref r
      WHERE NOT EXISTS (SELECT 1 FROM memory_entity e WHERE e.entity_id = r.entity_id)`,
  ).all() as { uri: string }[];
  let changed = 0;
  for (const row of dangling) {
    const uri = Uri.parse(row.uri);
    const record = await services.memory.read(uri);
    if (record === null) continue;
    const schema = getMemoryType(record.memoryType);
    if (schema === undefined) continue;
    const refs = record.entityRefs ?? [];
    const next = [...new Set(refs.map((id) => remap.get(id) ?? id))];
    if (next.length === refs.length &&
      next.every((id, index) => id === refs[index])) {
      continue;
    }
    if (schema.operationMode === 'addOnly') {
      const path = join(config.dataDir, row.uri.replace('comem://', ''));
      const text = readFileSync(path, 'utf8');
      const block = next.length === 0
        ? ''
        : `entity_refs:\n${next.map((id) => `  - ${id}`).join('\n')}\n`;
      const replaced = /^entity_refs:\n(?: {2}- .*\n)*/mu.test(text)
        ? text.replace(/^entity_refs:\n(?: {2}- .*\n)*/mu, block)
        : text.replace(/\n---\n/u, `\n${block}---\n`);
      writeFileSync(path, replaced);
      await services.indexObserver.onNodeWritten(uri, 'file');
    } else {
      await services.memory.upsertMemory(scope, schema, {
        uri,
        update: (current) => current,
        structure: { entityRefs: next },
      });
    }
    changed += 1;
  }
  return changed;
}

if (apply) {
  backup('entities');
  backup('cases');
}
const entityPages = await pagesOf('entities');
const entityGroups = unionFind(entityPages);
const entityMerge = await mergeEntityGroups(entityGroups.values());
const entityApplied = entityMerge.applied;

const casePages = await pagesOf('cases');
const caseApplied = await mergeCases(casePages);
const refsRepaired = apply ? await repairEntityRefs(entityMerge.remap) : 0;

const manifest = {
  createdAt: new Date().toISOString(),
  entityPages: entityPages.length,
  casePages: casePages.length,
  refsRepaired,
  entityGroups: entityApplied,
  caseGroups: caseApplied,
};
if (apply) {
  writeFileSync(join(backupRoot, 'manifest.json'), JSON.stringify(manifest, null, 2));
  await services.indexObserver.drain();
  await services.summary.regenerate(scope.child('memories').child('entities'));
  await services.summary.regenerate(scope.child('memories').child('cases'));
  logger.info('记忆整理完成。', {
    backup: backupRoot,
    entitiesBefore: entityPages.length,
    entityGroups: entityApplied.length,
    entitiesRemoved: entityApplied.reduce((sum, group) => sum + group.removed.length, 0),
    casesBefore: casePages.length,
    caseGroups: caseApplied.length,
    casesRemoved: caseApplied.reduce((sum, group) => sum + group.removed.length, 0),
  });
} else {
  process.stdout.write(`${JSON.stringify(manifest, null, 2)}\n`);
}
await container.commitRunner.stop();
await container.scheduler.stop();
await container.close();
