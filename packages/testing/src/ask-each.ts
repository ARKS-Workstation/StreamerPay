/**
 * Asks about each item of an eval and gives the answers in the items' order: about the first alone,
 * since its answer writes the cache that the others read, and then about `atOnce` of them at a time.
 * The first that fails stops the rest, and is what this throws.
 */
export async function askEach<T, A>(
  items: readonly T[],
  ask: (item: T, signal: AbortSignal) => Promise<A>,
  atOnce = 4,
): Promise<A[]> {
  const answers: A[] = [];
  const stop = new AbortController();
  const queue = [...items.entries()];
  const work = async (most = Infinity) => {
    for (let done = 0; done < most; done += 1) {
      const next = queue.shift();
      if (!next || stop.signal.aborted) return;
      const [i, item] = next;
      try {
        answers[i] = await ask(item, stop.signal);
      } catch (error) {
        if (stop.signal.aborted) return;
        stop.abort();
        throw error;
      }
    }
  };
  await work(1);
  await Promise.all(Array.from({ length: atOnce }, () => work()));
  return answers;
}
