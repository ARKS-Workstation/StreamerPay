import {
  approveVariant,
  getVariant,
  LAUNCH_STEPS,
  retireVariant,
  saveVariantDraft,
  VariantStateError,
  type Variant,
} from '@sp/db';
import { gamePath, LIBRARY_PATH, offerText } from '@sp/domain';
import {
  checkVariant,
  isLaunchStep,
  launchValues,
  launchWords,
  newsSlots,
  LaunchEmail,
  launchEmail,
  LeadNote,
  linkFixPlatform,
  linkFixValues,
  linkFixWords,
  NO_SALE_STEP,
  noSaleValues,
  noSaleWords,
  NoteEmail,
  nudgeNote,
  paragraphsOf,
  playtestInviteWords,
  playtestValues,
  recipientSlotValues,
  renderEmail,
  slotKeys,
  slotsIn,
  STALL_NEXT_DRAFT,
  STALL_SOLD_DRAFT,
  stallValues,
  stallWords,
  termSlotValues,
  type LaunchNews,
  type NudgeWords,
  type SlotValues,
  type StallFacts,
  type VariantProblem,
} from '@sp/emails';
import { createElement, type ReactElement } from 'react';
import { z } from 'zod';

import { parse, plainText, webConsoleDeps, withConsole, type ConsoleDeps } from './console';
import { webCompany, webOurHosts } from './env';
import { errorResponse } from './http';

/**
 * The console's variant review (plan 11.6, design 7.2): previews, the draft validator, and a
 * founder approving, retiring or rewriting a variant. Every change is audited (`@sp/db`).
 */

/** The text of a variant as the validator and the preview read it. */
export const variantText = (v: Variant) => ({
  step: v.step,
  subject: v.subject,
  preheader: v.preheader ?? '',
  body: v.body,
});

/**
 * What the validator finds in a variant. Only links to our own hosts may be in it, and only slots
 * that its step can fill: with another one it would be approved and never sent.
 */
export function variantProblems(v: Variant): VariantProblem[] {
  const text = variantText(v);
  const problems = checkVariant(text, { ourHosts: webOurHosts() });
  if (!v.preheader)
    problems.push({ field: 'preheader', kind: 'paragraphs', found: 'no preheader' });
  const [every, filled] = [slotKeys(), previewValues(v.step)];
  for (const field of ['subject', 'preheader', 'body'] as const) {
    for (const slot of slotsIn(text[field])) {
      // One that no message has is found above.
      if (Object.hasOwn(filled, slot) || !every.includes(slot)) continue;
      problems.push({ field, kind: 'unknown_slot', found: `{{${slot}}}` });
    }
  }
  return problems;
}

/** The example of a form date in a preview. Its year is over, so the preview says the year. */
export const PREVIEW_FORM_DATE = new Date('2025-11-12T00:00:00Z');
/** The example of a stream's or a video's title. */
export const PREVIEW_TITLE = 'Horror, part 1: the first night';
/** The example of a game. */
const PREVIEW_GAME = { slug: 'horror', title: 'Horror' };
/** The example of a playtest: its year is one that shows, like the form date's. */
const PREVIEW_PLAYTEST = { game: PREVIEW_GAME.title, endsAt: new Date('2035-03-19T18:00:00Z') };

/** The example of a launch, to somebody whom a streamer brought or to somebody else. */
const previewLaunch = (step: string): LaunchNews => ({
  game: PREVIEW_GAME.title,
  code: step === LAUNCH_STEPS.withCode ? 'MAYA' : null,
});
const isLaunchEmail = (step: string): boolean =>
  (Object.values(LAUNCH_STEPS) as string[]).includes(step);

/** The example of a series that stopped, with sales or without. */
const previewStall = (step: string): StallFacts | null => {
  const games = { game: PREVIEW_GAME.title, nextGame: 'Cozy' };
  if (step === STALL_SOLD_DRAFT.step) return { ...games, sales: 3, cents: 2286n };
  return step === STALL_NEXT_DRAFT.step ? { ...games, sales: 0, cents: 0n } : null;
};
/** The example of a look at somebody's links. */
const PREVIEW_LINKS = { checked: 3, working: 2 };

/** What a preview fills the slots of a step with: the terms in force, and an example of the rest. */
export function previewValues(step: string, now: Date = new Date()): SlotValues {
  const platform = linkFixPlatform(step);
  if (platform) return linkFixValues({ platform, title: PREVIEW_TITLE }, webOurHosts());
  if (isLaunchEmail(step)) return launchValues(previewLaunch(step));
  if (isLaunchStep(step)) return playtestValues(PREVIEW_PLAYTEST, now);
  const stall = previewStall(step);
  if (stall) return stallValues(stall);
  if (step === NO_SALE_STEP) return noSaleValues(PREVIEW_LINKS);
  return {
    ...(newsSlots(step).includes('game') ? { game: PREVIEW_GAME.title } : {}),
    ...termSlotValues(),
    ...recipientSlotValues({ formDate: PREVIEW_FORM_DATE, now }),
  };
}

/** A founder's first name: letters (any Latin, accents included), spaces, dots, hyphens, apostrophes. */
export const SIGNATURE = /^[A-Za-zÀ-ÖØ-öø-ž][A-Za-zÀ-ÖØ-öø-ž .'-]{0,39}$/u;

/** The words of a nudge to a streamer, with the examples in them; null when a step has none. */
function previewNudge(
  step: string,
  variant: ReturnType<typeof variantText> & { signature: string },
  origin: string,
): NudgeWords | null {
  const paste = (slug: string, title: string) => {
    const game = { slug, title };
    const kit = { preLaunch: false, cheaper: true, freeCopy: false };
    return offerText({ ...kit, game, code: 'MAYA', origin }, 'preview');
  };
  const site = { origin, ourHosts: webOurHosts() };
  const text = paste(PREVIEW_GAME.slug, PREVIEW_GAME.title);
  const platform = linkFixPlatform(step);
  if (platform) return linkFixWords(variant, { platform, title: PREVIEW_TITLE, text }, site);
  const stall = previewStall(step);
  if (stall) return stallWords(variant, { ...stall, text: paste('cozy', stall.nextGame) }, site);
  return step === NO_SALE_STEP ? noSaleWords(variant, { ...PREVIEW_LINKS, text }, site) : null;
}

/**
 * The email of a variant with the examples in it: to a streamer (11.4), to a lead, or news of a game,
 * without a picture, since that is the game's.
 */
function previewEmail(v: Variant, origin: string): ReactElement {
  const variant = { ...variantText(v), signature: v.signature ?? 'First name' };
  const unsubscribeUrl = `${origin}/unsubscribe?t=preview`;
  const frame = { company: webCompany(), origin, unsubscribeUrl };
  if (isLaunchStep(v.step)) {
    // A draft may have paragraphs too many, which the check says. Its preview shows them as one.
    const wording = { ...variant, body: paragraphsOf(variant.body).join(' ') };
    const moment = { now: new Date(), libraryUrl: `${origin}${LIBRARY_PATH}` };
    const news = previewLaunch(v.step);
    const gameUrl = `${origin}${gamePath(PREVIEW_GAME.slug, news.code ? { code: news.code } : undefined)}`;
    const words = isLaunchEmail(v.step)
      ? launchWords(wording, news, gameUrl)
      : playtestInviteWords(wording, PREVIEW_PLAYTEST, moment);
    const about = { game: PREVIEW_GAME.title, keyArt: null };
    return createElement(LaunchEmail, launchEmail(words, about, frame));
  }
  const nudge = previewNudge(v.step, variant, origin);
  if (nudge) return createElement(NoteEmail, nudgeNote(nudge, frame));
  return createElement(LeadNote, {
    ...{ ...frame, variant },
    values: previewValues(v.step),
    joinUrl: `${origin}/join?t=preview`,
  });
}

/** The email a variant sends, as HTML for the preview frame: light, or dark forced on. */
export async function previewHtml(
  v: Variant,
  scheme: 'light' | 'dark',
  origin: string,
): Promise<string> {
  const { html } = await renderEmail(previewEmail(v, origin));
  // The email's own dark block, applied whatever the viewer's setting (the dark tab).
  return scheme === 'dark'
    ? html.replaceAll('@media (prefers-color-scheme: dark)', '@media all')
    : html;
}

/**
 * The preview frame's own policy: our fonts, inline styles, nothing else; no script runs, and only
 * our own pages may frame it (the site's other pages may not be framed at all).
 */
export const PREVIEW_POLICY = [
  "default-src 'none'",
  "style-src 'unsafe-inline'",
  "font-src 'self'",
  "img-src 'self' data:",
  "frame-ancestors 'self'",
  "base-uri 'none'",
  "form-action 'none'",
  'sandbox allow-same-origin',
].join('; ');

const stateError = (request: Request, error: VariantStateError) =>
  errorResponse(request, error.code === 'not_found' ? 404 : 409, error.code, error.message);

export function variantRoutes(getDeps: () => ConsoleDeps = webConsoleDeps) {
  const now = (deps: ConsoleDeps) => (deps.clock ?? (() => new Date()))();
  const run = async <T>(request: Request, body: () => Promise<T>) => {
    try {
      return { ok: true as const, value: await body() };
    } catch (error) {
      if (error instanceof VariantStateError)
        return { ok: false as const, response: stateError(request, error) };
      throw error;
    }
  };
  const json = (variant: Variant) =>
    Response.json(
      { id: variant.id, status: variant.status, slot: variant.slot },
      { headers: { 'Cache-Control': 'no-store' } },
    );

  return {
    /**
     * POST `{ signature, reason, read }`: approves a draft in the wording that the founder read
     * (`read`), which is what the validator checks too.
     */
    approve: (request: Request, id: string) =>
      withConsole<object>(async (_request, _context, { founder }) => {
        const deps = getDeps();
        const body = await parse(
          request,
          z.object({
            signature: z.string().trim().regex(SIGNATURE),
            reason: plainText(500),
            read: z.strictObject({
              subject: z.string().max(200),
              preheader: z.string().max(300),
              body: z.string().max(5000),
            }),
          }),
        );
        if (!body.ok) return body.response;
        const { signature, reason, read } = body.value;
        const variant = await getVariant(deps.sql, id);
        if (!variant) return errorResponse(request, 404, 'not_found', 'There is no such variant.');
        const problems = variantProblems({ ...variant, ...read });
        if (problems.length > 0) {
          return Response.json(
            {
              error: {
                code: 'draft_refused',
                message: 'Fix what the check found before approving.',
                problems,
              },
            },
            { status: 422, headers: { 'Cache-Control': 'no-store' } },
          );
        }
        const result = await run(request, () =>
          approveVariant(deps.sql, id, read, {
            ...{ founderId: founder.userId, signature, reason, now: now(deps) },
          }),
        );
        return result.ok ? json(result.value) : result.response;
      }, getDeps)(request, {}),

    /** POST `{ reason }`: retires a draft or an approved variant. */
    retire: (request: Request, id: string) =>
      withConsole<object>(async (_request, _context, { founder }) => {
        const deps = getDeps();
        const body = await parse(request, z.object({ reason: plainText(500) }));
        if (!body.ok) return body.response;
        const result = await run(request, () =>
          retireVariant(deps.sql, id, {
            founderId: founder.userId,
            reason: body.value.reason,
            now: now(deps),
          }),
        );
        return result.ok ? json(result.value) : result.response;
      }, getDeps)(request, {}),

    /**
     * POST `{ from?, id?, subject, preheader, body, reason }`: saves a draft's new wording (`id`),
     * or writes a rewrite of the variant `from` as a new draft of its step. Drafts may fail the
     * validator; approval may not.
     */
    saveDraft: (request: Request) =>
      withConsole<object>(async (_request, _context, { founder }) => {
        const deps = getDeps();
        const body = await parse(
          request,
          z
            .object({
              id: z.string().uuid().optional(),
              from: z.string().uuid().optional(),
              subject: z.string().trim().min(1).max(200),
              preheader: z.string().trim().min(1).max(300),
              body: z.string().trim().min(1).max(5000),
              reason: plainText(500),
            })
            .refine((value) => Boolean(value.id) !== Boolean(value.from)),
        );
        if (!body.ok) return body.response;
        const source = await getVariant(deps.sql, body.value.id ?? body.value.from ?? '');
        if (!source) return errorResponse(request, 404, 'not_found', 'There is no such variant.');
        const result = await run(request, () =>
          saveVariantDraft(
            deps.sql,
            {
              ...(body.value.id ? { id: body.value.id } : {}),
              step: source.step,
              subject: body.value.subject,
              preheader: body.value.preheader,
              body: body.value.body.replace(/\r\n/g, '\n'),
            },
            { founderId: founder.userId, reason: body.value.reason, now: now(deps) },
          ),
        );
        return result.ok ? json(result.value) : result.response;
      }, getDeps)(request, {}),

    /** GET `?scheme=light|dark`: the email a variant sends, for the review page's frames. */
    preview: (request: Request, id: string) =>
      withConsole<object>(async () => {
        const deps = getDeps();
        const variant = await getVariant(deps.sql, id);
        if (!variant) return errorResponse(request, 404, 'not_found', 'There is no such variant.');
        const scheme =
          new URL(request.url).searchParams.get('scheme') === 'dark' ? 'dark' : 'light';
        return new Response(await previewHtml(variant, scheme, deps.origin), {
          headers: {
            'Content-Type': 'text/html; charset=utf-8',
            'Content-Security-Policy': PREVIEW_POLICY,
            'X-Frame-Options': 'SAMEORIGIN',
            'Cache-Control': 'no-store',
          },
        });
      }, getDeps)(request, {}),
  };
}
