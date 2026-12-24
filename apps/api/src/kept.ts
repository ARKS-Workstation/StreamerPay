/**
 * Keeps each answer for some seconds and gives it again to whoever asks for the same, so that many
 * who ask at once cost one look at the database. Who asks while an answer is being made waits for
 * that one. A failure is not kept. Of the answers only the latest `most` are, because anybody may
 * ask for anything. `clock` counts milliseconds, and never goes back.
 */
export function keepAnswers<T>(
  seconds: number,
  { clock = () => performance.now(), most = 2000 }: { clock?: () => number; most?: number } = {},
): (asked: string, answer: () => Promise<T>) => Promise<T> {
  const kept = new Map<string, { until: number; answer: Promise<T> }>();
  return (asked, make) => {
    const now = clock();
    const known = kept.get(asked);
    if (known && now < known.until) return known.answer;
    const answer = make();
    kept.delete(asked);
    kept.set(asked, { until: now + seconds * 1000, answer });
    for (const oldest of kept.keys()) {
      if (kept.size <= most) break;
      kept.delete(oldest);
    }
    answer.catch(() => {
      if (kept.get(asked)?.answer === answer) kept.delete(asked);
    });
    return answer;
  };
}
