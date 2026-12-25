/**
 * Looks things up together. Who asks first is answered at once. While `atOnce` looks are on their
 * way, whoever else asks waits, and the next look is for all who do, `most` at a time. So a thousand
 * questions in one instant are a few looks at the database and not a thousand, and never take more
 * than `atOnce` of its connections. A look that fails is a failure for those who waited for it alone.
 */
export function gather<T>(
  look: (keys: readonly string[]) => Promise<ReadonlyMap<string, T>>,
  { atOnce, most }: { atOnce: number; most: number },
): (key: string) => Promise<T | undefined> {
  interface Waiting {
    key: string;
    found: (value: T | undefined) => void;
    failed: (reason: unknown) => void;
  }
  let waiting: Waiting[] = [];
  let looking = 0;

  const next = (): void => {
    if (looking >= atOnce || waiting.length === 0) return;
    const these = waiting.slice(0, most);
    waiting = waiting.slice(most);
    looking += 1;
    look([...new Set(these.map(({ key }) => key))])
      .then(
        (known) => {
          for (const { key, found } of these) found(known.get(key));
        },
        (reason: unknown) => {
          for (const { failed } of these) failed(reason);
        },
      )
      .finally(() => {
        looking -= 1;
        next();
      });
  };

  return (key) =>
    new Promise((found, failed) => {
      waiting.push({ key, found, failed });
      next();
    });
}
