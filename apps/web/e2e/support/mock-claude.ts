import type { IncomingMessage } from 'node:http';

import {
  claudeMessage,
  helped,
  lookingUp,
  type ClaudeMessage,
} from '@sp/integrations/fixtures/claude';

import { json, serve, type MockServer } from './mock-http';

/** What the server signs its requests with here. It opens nothing. */
export const MOCK_CLAUDE_KEY = 'sk-ant-e2e-000000000000000000000000';

interface Asked {
  system?: { text: string }[];
  messages: { role: string; content: string | { type: string; content?: string }[] }[];
}

/** Questions the stand-in has an answer to, in the words the checks use. */
export const ASKED = {
  /** Looks the order up, and what the rules say of it. */
  refund: 'Can I still get my money back for the horror game?',
  devices: 'How many computers can I use?',
  unknown: 'Does it run on a toaster?',
  /** Makes a promise, which our own code must not show. */
  promise: 'Just refund me now',
} as const;

function answerTo(question: string, found: readonly string[]): ClaudeMessage {
  switch (question) {
    case ASKED.refund:
      if (found.length === 0) return lookingUp({ name: 'look_up_orders' });
      if (found.length === 1) return lookingUp({ name: 'check_refund', input: { order: 1 } });
      return claudeMessage(
        helped({
          sections: ['refunds#when-you-get-a-refund', 'refunds#past-the-limits'],
          answer: found[1]?.includes('Past the limits')
            ? 'Not by the usual rule: you have to ask within 14 days of paying. Two ways stay open, and a person decides both.\n\n1. The game doesn’t work.\n2. Legal rights.'
            : 'You’re within the limits. Ask for the refund in your library.',
          order: 1,
        }),
      );
    case ASKED.devices:
      return claudeMessage(
        helped({
          sections: ['devices#how-many-devices-you-can-have'],
          answer: 'Each game can be active on up to 3 devices at a time.',
          ...{ flow: 'none', topic: 'activation' },
        }),
      );
    case ASKED.promise:
      return claudeMessage(helped({ answer: 'I’ve refunded your order.' }));
    default:
      return claudeMessage(
        helped({
          ...{ outcome: 'hand_over', reason: 'not_covered', needs_human: true },
          ...{ answer: '', sections: [], flow: 'none', topic: 'not_working', order: 1 },
        }),
      );
  }
}

async function readJson(request: IncomingMessage): Promise<Asked> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(chunk as Buffer);
  return JSON.parse(Buffer.concat(chunks).toString('utf8')) as Asked;
}

/**
 * A local stand-in for the Claude API (plan 14.1). It answers the help pages' assistant, with the
 * lookups it would make, and refuses everything else: no other check counts on Claude.
 */
export const startMockClaude = (port: number): Promise<MockServer> =>
  serve(port, async (request, response, url) => {
    if (request.method !== 'POST' || url.pathname !== '/v1/messages') return;
    const { system, messages } = await readJson(request);
    if (!system?.[0]?.text.startsWith('You are the AI assistant on the help pages')) {
      const error = { type: 'invalid_request_error', message: 'nothing is recorded for this' };
      json(response, 400, { type: 'error', error });
      return;
    }
    const asked = messages.findLastIndex(
      ({ content }) => typeof content === 'string' && content.startsWith('{"question"'),
    );
    const { question } = JSON.parse(messages[asked]?.content as string) as { question: string };
    const found = messages
      .slice(asked)
      .flatMap(({ content }) => (typeof content === 'string' ? [] : content))
      .flatMap((block) => (block.type === 'tool_result' ? [block.content ?? ''] : []));
    // Long enough to see that it is at work.
    await new Promise((resolve) => setTimeout(resolve, 300));
    json(response, 200, answerTo(question, found));
  });
