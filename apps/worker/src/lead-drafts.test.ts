import { ourHosts } from '@sp/config';
import { migrate } from '@sp/db';
import {
  checkVariant,
  LEAD_DRAFTS,
  LeadNote,
  recipientSlotValues,
  renderEmail,
  SIGN_IN_BUTTON,
  termSlotValues,
} from '@sp/emails';
import { DATABASE_HOOK_TIMEOUT_MS, useTestDatabase } from '@sp/testing';
import { createElement } from 'react';
import { beforeAll, describe, expect, it } from 'vitest';

const ORIGIN = 'https://streamerpay.example';
const company = {
  legalName: 'StreamerPay Games AB',
  postalAddress: 'Storgatan 1, 111 22 Stockholm, Sweden',
};

/**
 * E1, E2 and the answer to a lead who wants in, as the database holds them (migrations 0026 and
 * 0062, plan 11.2, 11.3, P25): the drafts in @sp/emails, in status draft, unsigned until a founder
 * approves them; each passes the draft validator and renders as a Note with exactly one sign-in
 * button.
 */
describe('the lead drafts (M1a.15, M1b.6)', () => {
  const db = useTestDatabase();
  let rows: {
    step: string;
    slot: number;
    status: string;
    subject_template: string;
    preheader_template: string | null;
    body_template: string;
    signature: string | null;
  }[] = [];

  beforeAll(async () => {
    await migrate(db.url);
    rows = await db.sql`
      SELECT step, slot, status, subject_template, preheader_template, body_template, signature
      FROM message_variants WHERE step IN ('e1', 'e2', 'reply_sign_in') ORDER BY step
    `;
  }, DATABASE_HOOK_TIMEOUT_MS);

  it('are seeded as unsigned drafts, word for word as written in @sp/emails', () => {
    expect(rows.map((row) => row.step)).toEqual(['e1', 'e2', 'reply_sign_in']);
    for (const [i, draft] of LEAD_DRAFTS.entries()) {
      expect(rows[i]).toEqual({
        step: draft.step,
        slot: 1,
        status: 'draft',
        subject_template: draft.subject,
        preheader_template: draft.preheader,
        body_template: draft.body,
        signature: null,
      });
    }
  });

  it('pass the draft validator and the Note shape', () => {
    for (const row of rows) {
      const variant = {
        step: row.step,
        subject: row.subject_template,
        preheader: row.preheader_template ?? '',
        body: row.body_template,
      };
      expect({
        step: row.step,
        problems: checkVariant(variant, { ourHosts: ourHosts({ PUBLIC_ORIGIN: ORIGIN }) }),
      }).toEqual({ step: row.step, problems: [] });
    }
  });

  it('render from the rows with the figures filled and one sign-in button', async () => {
    const values = {
      ...termSlotValues(),
      ...recipientSlotValues({
        formDate: new Date('2026-11-12T00:00:00Z'),
        now: new Date('2026-12-08T12:00:00Z'),
      }),
    };
    for (const row of rows) {
      const { html, text } = await renderEmail(
        createElement(LeadNote, {
          variant: {
            step: row.step,
            subject: row.subject_template,
            preheader: row.preheader_template ?? '',
            body: row.body_template,
            signature: 'Alex',
          },
          values,
          company,
          origin: ORIGIN,
          joinUrl: `${ORIGIN}/join?t=lead-token`,
          unsubscribeUrl: `${ORIGIN}/unsubscribe?t=unsubscribe-token`,
        }),
      );
      const buttons = [...html.matchAll(/<a\b[^>]*href="([^"]*)"[^>]*>([\s\S]*?)<\/a>/g)].filter(
        (link) => link[2]?.includes(SIGN_IN_BUTTON),
      );
      expect({ step: row.step, buttons: buttons.map((b) => b[1]) }).toEqual({
        step: row.step,
        buttons: [`${ORIGIN}/join?t=lead-token`],
      });
      expect(text).not.toMatch(/\{\{|\}\}/);
      expect(text).toContain('30% of each sale after sales tax and card fees');
      if (row.step === 'e1') {
        expect(text).toContain('On Nov 12 you filled in our form');
        expect(text).toContain(
          '“We will reach out to you with a prospect of revenue from your streams.”',
        );
        expect(text).toContain('about $7.62 a copy');
        expect(text).toContain('free to join');
      }
      if (row.step === 'e2') {
        expect(text).toContain('credited to you');
        expect(text).toContain('launch');
      }
    }
  });
});
