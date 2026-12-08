import { STORED_MESSAGE_KIND } from '@sp/domain';

import type { MessageTemplates } from './messages';

/**
 * Every template the send job renders, by `messages.template_id` (plan 4.1). Each message joins
 * with the task that writes it: E1 and E2 with M1a.15, E3 and the sequence with M1a.18, nudges,
 * recaps and service messages with theirs. A queued message whose template is not here is
 * cancelled as refused, and the founders are alerted.
 */
export const MESSAGE_TEMPLATES: MessageTemplates = {};

/**
 * Checks a template set at start-up: every ID in the form `messages.template_id` allows, and every
 * kind one that is queued as a message (founder alerts are not). Throws naming the first problem.
 */
export function checkTemplates(templates: MessageTemplates): void {
  for (const [id, template] of Object.entries(templates)) {
    if (!/^[a-z0-9_.-]+$/.test(id)) throw new Error(`template ID ${id} is not lowercase a-z0-9_.-`);
    if (!STORED_MESSAGE_KIND[template.kind]) {
      throw new Error(`template ${id} renders ${template.kind}, which is never queued`);
    }
  }
}
