import { agreeToTerms, saveCreatorMailChoice, type SessionStore } from '@sp/db';
import type postgres from 'postgres';

import { currentCreator, streamerSignIn } from './creator';
import { webSessionStore, webSql } from './db';
import { readFormBody } from './http';
import { CHANNEL_CHECK_PATH, DASHBOARD_PATH, TERMS_PATH } from './join';
import { legalText } from './legal';
import { requestLogger } from './log';
import { giveTheirGames } from './their-games';

/** The version of the Creator Terms a creator is asked to agree to (`content/legal/creator.md`). */
export const creatorTermsVersion = (): string => legalText('creator').version;

/**
 * Where a creator goes after signing in (plan 9.1, design 7.3): to prove a channel while they
 * have no code, to the terms until they agree to the version in force, then to the dashboard.
 */
export function nextStep(
  creator: { code: string | null; agreedTerms: readonly string[] },
  version: string = creatorTermsVersion(),
): string {
  if (creator.code === null) return CHANNEL_CHECK_PATH;
  return creator.agreedTerms.includes(version) ? DASHBOARD_PATH : TERMS_PATH;
}

export interface CreatorTermsDeps {
  sql: postgres.Sql;
  sessions: SessionStore;
  version: () => string;
  clock?: () => Date;
}

const webDeps = (): CreatorTermsDeps => ({
  sql: webSql(),
  sessions: webSessionStore(),
  version: creatorTermsVersion,
});

const to = (path: string) =>
  new Response(null, { status: 303, headers: { Location: path, 'Cache-Control': 'no-store' } });

export function creatorTermsRoutes(getDeps: () => CreatorTermsDeps = webDeps) {
  return {
    /**
     * POST `version`: the creator pressed "I agree" under that version. If another one has come
     * out since the page was opened, nothing is recorded and they are shown the new one: nobody
     * agrees to a text that was not on their screen. `tips` is there when the page asked whether
     * we may send them tips, and holds "on" when they left that ticked (Creator Terms 26.3). The
     * proxy has already refused a post from another origin (CSRF).
     */
    agree: async (request: Request): Promise<Response> => {
      const form = await readFormBody(request, 1024);
      if (!form.ok) return form.response;
      const deps = getDeps();
      const creator = await currentCreator(request.headers, deps);
      if (!creator) return to(await streamerSignIn(request.headers, deps));
      if (creator.code === null) return to(CHANNEL_CHECK_PATH);
      const version = deps.version();
      if (form.value.get('version') !== version) return to(TERMS_PATH);
      const now = (deps.clock ?? (() => new Date()))();
      const tips = form.value.getAll('tips');
      if (tips.length > 0) {
        await saveCreatorMailChoice(
          deps.sql,
          creator.creatorId,
          'nudges',
          tips.includes('on'),
          now,
        );
      }
      const added = await agreeToTerms(deps.sql, {
        userId: creator.userId,
        document: 'creator',
        version,
        now,
      });
      requestLogger(request.headers).info(
        { event: 'terms.agreed', version, added, again: creator.agreedTerms.length > 0 },
        'creator terms agreed to',
      );
      await giveTheirGames(deps.sql, request.headers, creator.userId, deps.clock?.());
      return to(DASHBOARD_PATH);
    },
  };
}
