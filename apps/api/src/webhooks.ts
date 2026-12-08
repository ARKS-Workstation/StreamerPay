import type { ApiServer } from './server';

declare module 'fastify' {
  interface FastifyRequest {
    /** The exact bytes received, for signature checks; set only on webhook routes. */
    rawBody?: Buffer;
  }
}

/** Webhook bodies are capped well above any provider's event size. */
export const WEBHOOK_BODY_LIMIT = 1_048_576;

/**
 * The scope for inbound webhooks (Stripe, Twitch, YouTube WebSub, Resend; plan 3.3): every body,
 * whatever its content type, arrives as the exact bytes received in `request.rawBody`, because
 * the senders sign those bytes and any re-serialization breaks the signature. Routes parse the
 * body themselves after verifying it. Registered without fastify-plugin, so the raw parser stays
 * inside this scope.
 */
export function webhookScope(register: (scope: ApiServer) => void) {
  return async (scope: ApiServer) => {
    scope.removeAllContentTypeParsers();
    scope.addContentTypeParser(
      '*',
      { parseAs: 'buffer', bodyLimit: WEBHOOK_BODY_LIMIT },
      (request, body, done) => {
        request.rawBody = body as Buffer;
        done(null, body);
      },
    );
    register(scope);
  };
}
