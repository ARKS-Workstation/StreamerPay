import { CHAT_REPLY_SECONDS, terms } from '@sp/config';
import { chatReply, countCommand, type ChatReply } from '@sp/db';
import {
  CHAT_COMMANDS,
  chatReplies,
  readCreatorCode,
  readNightbotChannel,
  type PlatformChannel,
} from '@sp/domain';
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
  clock?: () => Date;
}

/** Whether the bot asks from a channel of the streamer's (AT-40): what it says of itself. */
const fromOwnChannel = (header: string | string[] | undefined, own: PlatformChannel[]): boolean => {
  const asks = readNightbotChannel(typeof header === 'string' ? header : undefined);
  return own.some(
    (channel) =>
      channel.platform === asks?.platform && channel.platformChannelId === asks.platformChannelId,
  );
};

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
 *
 * Every use is counted, once its reply has gone, so that the count never holds up a chat. Who typed
 * the command is in Nightbot's headers as well: that is neither read nor logged (Privacy Policy
 * 11.5).
 */
export function chatCommands({ sql, publicOrigin, elapsed, clock = () => new Date() }: ChatDeps) {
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
          const { text, creator } = await kept(`${command} ${code ?? ''}`, () =>
            chatReply(sql, replies, command, code),
          );
          const now = clock();
          await reply.type('text/plain; charset=utf-8').send(text);
          if (!creator || request.method !== 'GET') return reply;
          const { creatorId, codeId, channels } = creator;
          const verified = fromOwnChannel(request.headers['nightbot-channel'], channels);
          try {
            await countCommand(sql, { creatorId, codeId, command, verified, now });
          } catch (error) {
            request.log.error({ err: error, command }, 'a chat command was not counted');
          }
          return reply;
        },
      );
    }
  };
}
