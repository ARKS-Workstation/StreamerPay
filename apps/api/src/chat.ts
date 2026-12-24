import { CHAT_REPLY_SECONDS, terms } from '@sp/config';
import { chatReply, type ChatReply } from '@sp/db';
import { CHAT_COMMANDS, chatReplies, readCreatorCode } from '@sp/domain';
import type postgres from 'postgres';
import { Type } from 'typebox';

import { keepAnswers } from './kept';
import { rateLimited } from './rate-limit';
import type { ApiServer } from './server';

export interface ChatDeps {
  sql: postgres.Sql;
  /** PUBLIC_ORIGIN, whose addresses the replies give. */
  publicOrigin: string;
  /** Counts the milliseconds a reply is kept for; `performance.now` unless a test sets it. */
  elapsed?: () => number;
}

/** The scope for `/chat`: plain text that is nobody's page, and asked for anew every time. */
export function chatScope(register: (scope: ApiServer) => void) {
  return async (scope: ApiServer) => {
    scope.addHook('onRequest', async (_request, reply) => {
      reply.headers({
        // Kept here and nowhere else, so that every use of a command reaches us to be counted.
        'cache-control': 'no-store',
        'x-content-type-options': 'nosniff',
        'x-robots-tag': 'noindex',
      });
    });
    register(scope);
  };
}

/**
 * `GET /chat/<code>/game`, `/chat/<code>/code` and `/chat/<code>/earn` (plan 9.8, T40): the line
 * that a streamer's own chat bot writes when somebody types `!game`, `!code` or `!earn`. Nightbot
 * asks with `$(urlfetch URL)`, StreamElements with `${customapi.URL}`.
 *
 * A code that nobody can use gets a sentence too, and with status 200: for any other status the
 * bots write no more than its number in the chat.
 */
export function chatCommands({ sql, publicOrigin, elapsed }: ChatDeps) {
  const replies = chatReplies(publicOrigin, terms);
  const kept = keepAnswers<ChatReply>(CHAT_REPLY_SECONDS, elapsed ? { clock: elapsed } : {});
  return (scope: ApiServer) => {
    for (const command of CHAT_COMMANDS) {
      scope.get(
        `/:code/${command}`,
        {
          preHandler: rateLimited('chat.reply'),
          schema: { params: Type.Object({ code: Type.String() }) },
        },
        async (request, reply) => {
          const code = readCreatorCode(request.params.code);
          const { text } = await kept(`${command} ${code ?? ''}`, () =>
            chatReply(sql, replies, command, code),
          );
          return reply.type('text/plain; charset=utf-8').send(text);
        },
      );
    }
  };
}
