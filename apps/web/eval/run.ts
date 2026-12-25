import { assistantCost } from '@sp/db';
import { asksForPerson } from '@sp/domain';
import {
  ClaudeApiError,
  helpAssistant,
  type AssistantReply,
  type Claude,
  type HelpSection,
} from '@sp/integrations';
import { askEach } from '@sp/testing/ask-each';

import { lookupsOf } from './people';
import { judge, report, score, type Judged, type Score } from './score';
import { turnsOf, type SetQuestion } from './set';

/**
 * A run of the assistant's eval (plan 14.1, 15 M2): each question goes the way that it goes on the
 * site. What code sends to a person never reaches the model (`askAssistant`); the rest goes to it with the
 * help pages and the lookups, and what it says is checked as always (`helpAssistant`).
 */

/** The API stopped answering, so there is no score: a missing answer is not a wrong one. */
export class EvalStopped extends Error {
  constructor(id: string, answered: number, error: ClaudeApiError) {
    super(`No score: stopped at ${id}, after ${answered} answers. ${error.message}.`);
    this.name = 'EvalStopped';
  }
}

export interface AssistantEval {
  claude: Claude;
  /** What it knows: `assistantSections()`. */
  sections: readonly HelpSection[];
  set: readonly SetQuestion[];
  /** What the report calls the answers: the model's name, or where they were recorded. */
  answers: string;
  /** Nobody is paid for these, so the report says nothing of a price. */
  free?: boolean;
}

export interface EvalResult extends Score {
  judged: readonly Judged[];
  report: string;
  /** What the run cost, in cents. */
  cents: number;
}

export async function evalAssistant(run: AssistantEval): Promise<EvalResult> {
  const { claude, sections, set, answers, free = false } = run;
  const known = new Map(sections.map((section) => [section.id, section]));
  let [cost, answered] = [0n, 0];

  const judged = await askEach(set, async (question, signal): Promise<Judged> => {
    const { lookups, used } = lookupsOf(question.who);
    let failed: ClaudeApiError | null = null;
    // The assistant itself makes a hand-over of an API that does not answer. Here that ends the run.
    const heard: Claude = {
      ...claude,
      converse: (task, conversation) =>
        claude.converse(task, conversation).catch((error: unknown) => {
          if (error instanceof ClaudeApiError) failed = error;
          throw error;
        }),
    };
    const reason = asksForPerson(question.question);
    const reply: AssistantReply = reason
      ? { status: 'handed_over', reason, topic: null, order: null, problems: [], model: null }
      : await helpAssistant(heard, sections).answer(turnsOf(question), lookups, {
          signal,
          used: (usage) => {
            cost += assistantCost(usage);
          },
        });
    if (failed) throw new EvalStopped(question.id, answered, failed);
    answered += 1;
    return judge(question, reply, { sections: known, used });
  });

  const cents = Number(cost) / 1_000_000;
  const said = report(judged, { answers, cents: free ? null : cents });
  return { ...score(judged), judged, cents, report: said };
}
