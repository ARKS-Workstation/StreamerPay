/** One line of an audit diff (design 7.2 Audit diff): kept, removed (`−`) or added (`+`). */
export interface DiffLine {
  kind: 'same' | 'removed' | 'added';
  text: string;
}

/** JSON with sorted keys, two-space indented, so equal values print equal lines. */
export function stableJson(value: unknown): string {
  const sort = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(sort);
    if (v && typeof v === 'object') {
      return Object.fromEntries(
        Object.entries(v as Record<string, unknown>)
          .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
          .map(([k, inner]) => [k, sort(inner)]),
      );
    }
    return v;
  };
  return value === null || value === undefined ? '' : JSON.stringify(sort(value), null, 2);
}

/**
 * The line diff between an audit row's `before` and `after` (plan 14.2): the longest common run
 * of lines is kept, the rest removed or added, removals first where both happen at one place.
 */
export function auditDiff(before: unknown, after: unknown): DiffLine[] {
  const a = stableJson(before)
    .split('\n')
    .filter((line, i, all) => line !== '' || all.length > 1);
  const b = stableJson(after)
    .split('\n')
    .filter((line, i, all) => line !== '' || all.length > 1);
  const left = a.length === 1 && a[0] === '' ? [] : a;
  const right = b.length === 1 && b[0] === '' ? [] : b;
  // lcs[i][j]: the longest common subsequence of left[i..] and right[j..].
  const lcs: number[][] = Array.from({ length: left.length + 1 }, () =>
    new Array<number>(right.length + 1).fill(0),
  );
  for (let i = left.length - 1; i >= 0; i -= 1) {
    for (let j = right.length - 1; j >= 0; j -= 1) {
      const row = lcs[i] as number[];
      row[j] =
        left[i] === right[j]
          ? (lcs[i + 1]?.[j + 1] ?? 0) + 1
          : Math.max(lcs[i + 1]?.[j] ?? 0, row[j + 1] ?? 0);
    }
  }
  const lines: DiffLine[] = [];
  let i = 0;
  let j = 0;
  while (i < left.length && j < right.length) {
    if (left[i] === right[j]) {
      lines.push({ kind: 'same', text: left[i] ?? '' });
      i += 1;
      j += 1;
    } else if ((lcs[i + 1]?.[j] ?? 0) >= (lcs[i]?.[j + 1] ?? 0)) {
      lines.push({ kind: 'removed', text: left[i] ?? '' });
      i += 1;
    } else {
      lines.push({ kind: 'added', text: right[j] ?? '' });
      j += 1;
    }
  }
  for (; i < left.length; i += 1) lines.push({ kind: 'removed', text: left[i] ?? '' });
  for (; j < right.length; j += 1) lines.push({ kind: 'added', text: right[j] ?? '' });
  return lines;
}
