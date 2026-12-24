import type { FiledReplies, LabelledReply } from '@sp/db';
import { founderReason, type ModelAnswer, type ReplyClassification } from '@sp/domain';
import { ClaudeApiError, classifyReply, type Claude } from '@sp/integrations';

import { judge, report, score, type Score } from './score';
import type { SetReply } from './set';

/**
 * A run of the eval (plan 15, M1b exit; P23: corrected replies are the test set for changes to the
 * prompt). Every labelled reply is put to the model as the worker does it (`classifyReply`), and
 * its answer is compared with the label.
 */

/** Asked at once, after the first: the whole set takes a minute or two, below any rate limit. */
const AT_ONCE = 4;

type Labelled = LabelledReply & Partial<Pick<SetReply, 'channels' | 'founder'>>;
type Answer = ModelAnswer<ReplyClassification>;
type Sorted = readonly [Labelled, Answer];

/** The API stopped answering, so there is no score: a missing answer is not a wrong one. */
export class EvalStopped extends Error {
  constructor(id: string, answered: number, error: ClaudeApiError) {
    super(`No score: stopped at ${id}, after ${answered} answers. ${error.message}.`);
    this.name = 'EvalStopped';
  }
}

/** Has the model sort every reply; the answers come in the order of the replies. */
async function sortReplies(claude: Claude, replies: readonly Labelled[]): Promise<Sorted[]> {
  const sorted: Sorted[] = [];
  const stop = new AbortController();
  const queue = [...replies.entries()];
  const work = async (most = Infinity) => {
    for (let done = 0; done < most; done += 1) {
      const next = queue.shift();
      if (!next || stop.signal.aborted) return;
      const [i, reply] = next;
      const { text, subject, stage } = reply;
      try {
        sorted[i] = [reply, await classifyReply(claude, { text, subject, stage }, stop.signal)];
      } catch (error) {
        if (!(error instanceof ClaudeApiError) || stop.signal.aborted) throw error;
        stop.abort();
        throw new EvalStopped(reply.id, sorted.filter(Boolean).length, error);
      }
    }
  };
  // The first answer writes the cache that the others read.
  await work(1);
  await Promise.all(Array.from({ length: AT_ONCE }, () => work()));
  return sorted;
}

export interface EvalInput {
  claude: Claude;
  /** What the report calls the answers: the model's name, or where they were recorded. */
  answers: string;
  set: readonly SetReply[];
  /** The replies that founders filed (`--from-db`). */
  filed?: FiledReplies;
  /** Take what the model said of those when they came, and ask it nothing about them (`--mock`). */
  asFiled?: boolean;
}

export interface EvalResult extends Score {
  /** The answers to the replies of the set, in its order. */
  answers: readonly { id: string; answer: Answer }[];
  report: string;
}

export async function evalReplies(input: EvalInput): Promise<EvalResult> {
  const { claude, set, filed, asFiled = false } = input;
  const theirs = filed?.replies ?? [];
  const asked = await sortReplies(claude, asFiled ? set : [...set, ...theirs]);
  const before = theirs.flatMap(({ said, ...reply }): Sorted[] =>
    said ? [[reply, { status: 'answered', ...said, founder: founderReason(said.output) }]] : [],
  );
  const judged = (asFiled ? [...asked, ...before] : asked).map(([reply, answer]) =>
    judge(reply, answer),
  );
  const leftOut = [
    [filed?.unopened ?? 0, 'sealed with a key that is not in SEALING_KEYS'],
    [asFiled ? theirs.length - before.length : 0, 'never sorted by the model'],
  ] as const;
  return {
    ...score(judged),
    answers: asked.slice(0, set.length).map(([{ id }, answer]) => ({ id, answer })),
    report: [
      report(judged, { answers: input.answers }),
      ...(filed ? [`Filed by founders: ${judged.length - set.length} of these.`] : []),
      ...leftOut.flatMap(([count, why]) => (count > 0 ? [`Left out: ${count}, ${why}.`] : [])),
    ].join('\n'),
  };
}
