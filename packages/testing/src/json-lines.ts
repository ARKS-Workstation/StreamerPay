/** What a line has to be: a schema of zod, by the part of it that is used here. */
interface LineSchema<T> {
  safeParse: (
    value: unknown,
  ) =>
    | { success: true; data: T }
    | { success: false; error: { issues: { path: PropertyKey[]; message: string }[] } };
}

/**
 * Reads a file of an eval: one JSON object a line, each with an `id` of its own. A line that does
 * not fit is named by its number.
 */
export function readJsonLines<T extends { id: string }>(file: string, line: LineSchema<T>): T[] {
  const seen = new Set<string>();
  return file.split('\n').flatMap((written, i) => {
    if (written.trim() === '') return [];
    const fail = (why: string) => new Error(`line ${i + 1}: ${why}`);
    let value: unknown;
    try {
      value = JSON.parse(written);
    } catch {
      throw fail('not JSON');
    }
    const read = line.safeParse(value);
    if (!read.success) {
      const [issue] = read.error.issues;
      throw fail(`${issue?.path.join('.') || 'the line'}: ${issue?.message ?? 'does not fit'}`);
    }
    if (seen.has(read.data.id)) throw fail(`a second "${read.data.id}"`);
    seen.add(read.data.id);
    return [read.data];
  });
}
