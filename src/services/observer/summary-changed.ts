/**
 * 一次写是否改变了父目录摘要的输入。
 *
 * 父目录的 L1 只使用子文件的 `abstract` / `status` / `memoryType` / `contextType`
 * 和子目录的 L0 摘要；正文变化但摘要输入没变（只改 `entity_refs`、`sources`、
 * `updated_at`）不需要让祖先链重算。目录写入永远返回 `true`：即使 L0 没变，
 * 目录的子项列表也可能变了。
 */

export interface SummaryInputRow {
  readonly abstract: string | null;
  readonly status: string;
  readonly memoryType: string | null;
  readonly contextType: string;
}

export function summaryInputChanged(
  previous: SummaryInputRow | null,
  record: SummaryInputRow,
  kind: 'file' | 'directory',
): boolean {
  if (kind === 'directory' || previous === null) {
    return true;
  }
  return previous.abstract !== record.abstract ||
    previous.status !== record.status ||
    previous.memoryType !== record.memoryType ||
    previous.contextType !== record.contextType;
}
