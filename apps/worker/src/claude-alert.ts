import type { Alerter } from '@sp/db';
import type { ClaudeApiError } from '@sp/integrations';

/**
 * One alert for everything that asks Claude (plan 3.8): raised when it refuses our requests or a
 * job gave up on it, and cleared by the next answer, whichever job gets it.
 */
export const CLAUDE_ALERT = 'claude_unavailable';

/** Whether the API refused what we sent, which no later try can change. */
export const refusedByApi = ({ status }: ClaudeApiError): boolean =>
  status !== null && status >= 400 && status < 500 && ![408, 409, 429].includes(status);

export async function claudeFailed(alerter: Alerter, error: ClaudeApiError): Promise<void> {
  await alerter.raise({
    key: CLAUDE_ALERT,
    title: 'Claude does not answer, so replies wait for a founder',
    detail: {
      answer: error.message,
      fix: 'Check the API key and the credit in the Claude Console. Until then replies come to the queue unsorted, and questions without a draft.',
    },
  });
}

export const claudeAnswers = (alerter: Alerter): Promise<unknown> => alerter.clear(CLAUDE_ALERT);
