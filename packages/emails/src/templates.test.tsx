import { CONFIRM_LINK_SECONDS, SIGN_IN_CODE_SECONDS } from '@sp/config';
import { emailColors } from '@sp/ui/tokens.email';
import { describe, expect, it } from 'vitest';

import {
  AnswerEmail,
  CodeEmail,
  ConfirmEmail,
  NoteEmail,
  ReceiptEmail,
  RefundEmail,
  RefundFailedEmail,
  renderEmail,
  type ReceiptOrder,
  type RefundedOrder,
} from './index';
import { emailSamples, SAMPLE_COMPANY, SAMPLE_ORIGIN } from './samples';

/** Every colour the tokens allow in email, either theme (design 10.1, 12.1). */
const TOKEN_COLOURS = new Set(
  [...Object.values(emailColors.light), ...Object.values(emailColors.dark)].map((c) =>
    c.toLowerCase(),
  ),
);

/** The samples that show a picture, and how large it is. */
const PICTURES: Readonly<Record<string, readonly [number, number]>> = {
  receipt: [96, 128],
  refund: [96, 128],
  'playtest-moved': [598, 336],
};

const rendered = Promise.all(
  emailSamples().map(async (sample) => ({ ...sample, ...(await renderEmail(sample.element)) })),
);

describe('email templates (design 10)', () => {
  it('matches the reviewed HTML and plain-text snapshots', async () => {
    for (const email of await rendered) {
      await expect(email.html).toMatchFileSnapshot(`./__snapshots__/${email.name}.html`);
      await expect(email.text).toMatchFileSnapshot(`./__snapshots__/${email.name}.txt`);
      // The founders' previews stay current with the drafts (docs/emails).
      if (email.draft) {
        await expect(email.html).toMatchFileSnapshot(`../../../docs/emails/${email.name}.html`);
        await expect(email.text).toMatchFileSnapshot(`../../../docs/emails/${email.name}.txt`);
      }
    }
  });

  it('follows the build rules: 600px, presentation tables, lang, both themes', async () => {
    for (const { name, html } of await rendered) {
      const check = (what: string, ok: boolean) =>
        expect({ name, what, ok }).toEqual({ name, what, ok: true });
      check('lang', /<html[^>]*\blang="en"/.test(html));
      check('600px container', html.includes('max-width:600px'));
      check('color-scheme meta', html.includes('<meta name="color-scheme" content="light dark"/>'));
      check('supported-color-schemes', html.includes('name="supported-color-schemes"'));
      check('dark block', html.includes('@media (prefers-color-scheme: dark)'));
      check('light outer background', html.includes(`background-color:${emailColors.light.bg}`));
      const tables = html.match(/<table[^>]*>/g) ?? [];
      check('tables', tables.length > 0);
      for (const table of tables)
        check(`presentation: ${table}`, table.includes('role="presentation"'));
    }
  });

  it('uses only token colours (UI check 1)', async () => {
    for (const { name, html } of await rendered) {
      const colours = new Set((html.match(/#[0-9a-f]{6}\b/gi) ?? []).map((c) => c.toLowerCase()));
      const strays = [...colours].filter((c) => !TOKEN_COLOURS.has(c));
      expect({ name, strays }).toEqual({ name, strays: [] });
    }
  });

  it('sets no text smaller than 14px (design 10.1)', async () => {
    for (const { name, html } of await rendered) {
      const sizes = [...html.matchAll(/font-size:(\d+)px/g)].map((m) => Number(m[1]));
      // The 1px is the brand pixel's table cell, which holds no text.
      const small = sizes.filter((size) => size < 14 && size !== 1);
      expect({ name, small }).toEqual({ name, small: [] });
    }
  });

  it('needs no image and carries no tracking pixel, script or outside resource', async () => {
    for (const { name, html, text } of await rendered) {
      // A game's picture, over its order or above news about it, is the only one: ours, large
      // enough to see, and said in words.
      const size = PICTURES[name];
      const pictures = html.match(/<img\b[^>]*>/gi) ?? [];
      expect({ name, pictures: pictures.length }).toEqual({ name, pictures: size ? 1 : 0 });
      for (const picture of pictures) {
        expect(picture).toMatch(new RegExp(`src="${SAMPLE_ORIGIN}/`));
        expect(picture).toMatch(/alt="[^"]+"/);
        expect(picture).toContain(`width="${size?.[0]}"`);
        expect(picture).toContain(`height="${size?.[1]}"`);
      }
      expect({ name, script: /<script\b/i.test(html) }).toEqual({ name, script: false });
      // The only things a client fetches are our own font files.
      const fetched = [...html.matchAll(/url\(([^)]+)\)/g)].map((m) => m[1] ?? '');
      for (const url of fetched) {
        expect({ name, url, ours: url.startsWith(`${SAMPLE_ORIGIN}/email-fonts/`) }).toEqual({
          name,
          url,
          ours: true,
        });
      }
      expect(/background(-image)?:\s*url/i.test(html)).toBe(false);
      // Everything the email says reaches a reader with images and styles off: the plain text.
      expect(text).toContain(SAMPLE_COMPANY.legalName);
      expect(text).toContain(SAMPLE_COMPANY.postalAddress);
    }
  });

  it('draws the one primary button as design 10.1 says', async () => {
    const { html } = (await rendered).find((e) => e.name === 'note-lead') ?? { html: '' };
    const buttons = html.match(/<a[^>]*class="sp-button"[^>]*>/g) ?? [];
    expect(buttons).toHaveLength(1);
    const style = buttons[0] ?? '';
    for (const rule of [
      'background-color:#FFD23F',
      'border:1px solid #6E5300',
      'color:#15181C',
      'font-size:16px',
      'font-weight:600',
      'border-radius:8px',
    ]) {
      expect({ rule, present: style.includes(rule) }).toEqual({ rule, present: true });
    }
    // 13.4 + 19.2 (the label line) + 13.4 + the 1px border twice: 48px.
    expect(style).toMatch(/padding:13.4px 24px/);
  });

  it('serves the fonts from our own origin, and only names them without one', async () => {
    const { html } = await renderEmail(
      <CodeEmail company={SAMPLE_COMPANY} origin={SAMPLE_ORIGIN} context="x." code="123456" />,
    );
    expect(html).toContain(`url(${SAMPLE_ORIGIN}/email-fonts/FamiljenGrotesk-400.ttf)`);
    expect(html).toContain(`url(${SAMPLE_ORIGIN}/email-fonts/JetBrainsMono-500.ttf)`);
    const bare = await renderEmail(
      <CodeEmail company={SAMPLE_COMPANY} context="x." code="123456" />,
    );
    expect(bare.html).not.toContain('url(');
    expect(bare.html).toContain("font-family: 'Familjen Grotesk'");
  });
});

describe('Note (design 10.2)', () => {
  const note = (paragraphs: string[]) => (
    <NoteEmail
      company={SAMPLE_COMPANY}
      subject="s"
      preheader="p"
      paragraphs={paragraphs}
      button={{ label: 'Open your dashboard', href: `${SAMPLE_ORIGIN}/dashboard` }}
      signature="Alex"
      unsubscribeUrl={`${SAMPLE_ORIGIN}/unsubscribe?t=x`}
    />
  );

  it('has two to five paragraphs, one button, the signature and an unsubscribe link', async () => {
    await expect(renderEmail(note(['One.']))).rejects.toThrow(/2 to 5 paragraphs/);
    await expect(renderEmail(note(['1', '2', '3', '4', '5', '6']))).rejects.toThrow(/2 to 5/);
    const { html, text } = await renderEmail(note(['One.', 'Two.']));
    expect(html.match(/class="sp-button"/g)).toHaveLength(1);
    expect(text).toContain('Open your dashboard');
    expect(text).toContain(`${SAMPLE_ORIGIN}/dashboard`);
    expect(text).toContain('Alex');
    expect(text).toContain(`${SAMPLE_ORIGIN}/unsubscribe?t=x`);
  });

  it('sets the text to paste apart in mono, its line break kept', async () => {
    const video = (await rendered).find((e) => e.name === 'link-fix-video');
    const link = `${SAMPLE_ORIGIN}/games/horror?code=MAYA&s=sample-video`;
    expect(video?.html).toMatch(/JetBrains Mono[^"]*">Get Horror for less with code MAYA\. /);
    expect(video?.html).toContain(`with my code.<br/>${link.replace('&', '&amp;')}</p>`);
    expect(video?.text).toContain(`\n\nGet Horror for less with code MAYA. `);
    expect(video?.text).toContain(`with my code.\n${link}\n\n`);
  });
});

describe('A founder’s answer (plan 11.3, P22)', () => {
  const answer = (text: string) =>
    renderEmail(
      <AnswerEmail
        company={SAMPLE_COMPANY}
        origin={SAMPLE_ORIGIN}
        subject="Re: Payouts"
        text={text}
        signature="Alex"
        ourHosts={['streamerpay.example']}
        unsubscribeUrl={`${SAMPLE_ORIGIN}/unsubscribe?t=x`}
      />,
    );
  /** The message's own part of the HTML, without the frame around it. */
  const card = (html: string) =>
    /class="sp-card"[\s\S]*?(?=<p class="sp-footer")/.exec(html)?.[0] ?? '';

  it('is what they typed, paragraph by paragraph, signed, with a way out in the footer', async () => {
    const { html, text } = await answer('Hi Maya,\n\nIt goes out:\n- by bank\n- in dollars');
    expect(card(html).match(/<p\b/g)).toHaveLength(3);
    expect(card(html)).toContain('It goes out:<br/>- by bank<br/>- in dollars</p>');
    expect(text).toContain('\nHi Maya,\n\nIt goes out:\n- by bank\n- in dollars\n\nAlex\n');
    expect(text).toContain(`${SAMPLE_ORIGIN}/unsubscribe?t=x`);
    expect(html).not.toContain('class="sp-button"');
  });

  it('makes a link of ours one to click on, and of nothing else', async () => {
    const { html } = await answer(
      `Start at ${SAMPLE_ORIGIN}/join, or read ${SAMPLE_ORIGIN}/legal/creator?v=2. Not https://evil.example/join.`,
    );
    const links = [...card(html).matchAll(/<a\b[^>]*href="([^"]*)"[^>]*>([^<]*)</g)];
    expect(links.map(([, href, label]) => [href, label])).toEqual([
      [`${SAMPLE_ORIGIN}/join`, `${SAMPLE_ORIGIN}/join`],
      [`${SAMPLE_ORIGIN}/legal/creator?v=2`, `${SAMPLE_ORIGIN}/legal/creator?v=2`],
    ]);
    expect(card(html)).toContain('</a>, or read ');
    expect(card(html)).toContain('</a>. Not https://evil.example/join.</p>');
  });

  it('is text, whatever is typed', async () => {
    const { html, text } = await answer('<img src=x onerror=alert(1)> & "more"');
    expect(html).not.toMatch(/<img/i);
    expect(html).toContain('&lt;img src=x onerror=alert(1)&gt; &amp; &quot;more&quot;');
    expect(text).toContain('<img src=x onerror=alert(1)> & "more"');
  });

  it('starts the inbox preview with its own first words, cut at a word', async () => {
    const { html } = await answer(`${'Your first payout goes out soon. '.repeat(20)}`);
    const preview = /data-skip-in-text="true"[^>]*>([^<]*)</.exec(html)?.[1] ?? '';
    expect(preview).toMatch(/^Your first payout goes out soon\. .*\w…$/);
    expect(preview.length).toBeLessThanOrEqual(121);
  });
});

describe('Code (design 10.2)', () => {
  it('shows the six digits in mono at 32px with 0.3em tracking, the expiry from config, no button', async () => {
    const { html, text } = await renderEmail(
      <CodeEmail company={SAMPLE_COMPANY} context="Here's your code." code="482913" />,
    );
    expect(html).toMatch(/font-size:32px[^"]*letter-spacing:0.3em[^"]*">482913</);
    expect(html).toContain(`background-color:${emailColors.light['surface-2']}`);
    expect(text).toContain('482913');
    expect(text).toContain(
      `It expires in ${SIGN_IN_CODE_SECONDS / 60} minutes. If you didn't ask for it, ignore this email.`,
    );
    expect(html).not.toContain('class="sp-button"');
    expect(text).not.toMatch(/unsubscribe/i);
  });

  it('refuses anything but six digits', async () => {
    await expect(
      renderEmail(<CodeEmail company={SAMPLE_COMPANY} context="x" code="12345" />),
    ).rejects.toThrow(/six digits/);
  });
});

describe('Confirm (design 10.2)', () => {
  it('says how long the link works, from config, only when there is an action', async () => {
    const withAction = (await rendered).find((e) => e.name === 'confirm-opt-in');
    expect(withAction?.text).toContain(`The link works for ${CONFIRM_LINK_SECONDS / 3600} hours.`);
    expect(withAction?.text).toContain("If this wasn't you, ignore this email.");
    const untilThen = (await rendered).find((e) => e.name === 'confirm-bank-details');
    expect(untilThen?.text).toContain('The link works until then.');
    const notice = (await rendered).find((e) => e.name === 'confirm-came-back');
    expect(notice?.text).not.toContain('The link works');
    expect(notice?.html).not.toContain('class="sp-button"');
    expect(notice?.text).toContain("If this wasn't you, reply to this email right away.");
  });

  it('asks a notify-me sign-up to confirm, or says the address is on the list (plan 9.5)', async () => {
    const find = async (name: string) => (await rendered).find((e) => e.name === name);
    const asks = await find('confirm-opt-in');
    const listed = await find('confirm-on-the-list');
    expect(asks?.html).toContain(`href="${SAMPLE_ORIGIN}/notify/confirm?t=sample-token"`);
    expect(asks?.text).toContain(
      'You asked to hear when Horror launches, from viewer@example.com.',
    );
    expect(listed?.html).not.toContain('class="sp-button"');
    expect(listed?.text).toContain("You're on the list already");
    expect(listed?.text).not.toContain('The link works');
    // Every email about a list can end it (plan 9.5).
    for (const email of [asks, listed]) {
      expect(email?.text).toContain(`${SAMPLE_ORIGIN}/unsubscribe?t=sample-unsubscribe-token`);
    }
  });

  it('shows masked numbers in mono', async () => {
    const { html, text } = await renderEmail(
      <ConfirmEmail
        company={SAMPLE_COMPANY}
        kind="security"
        subject="s"
        preheader="p"
        request="Your bank details changed."
        details={[{ label: 'New account', value: '•••• 4821' }]}
      />,
    );
    expect(html).toMatch(/JetBrains Mono[^"]*">•••• 4821</);
    expect(text).toContain('New account: •••• 4821');
  });
});

describe('Receipt (design 10.2, Buyer Terms 7.5)', () => {
  const order: ReceiptOrder = {
    id: '0193f1c2-7a41-7c3e-9d52-4b8e6f0a1c35',
    game: 'Horror',
    capsuleUrl: null,
    paidAt: new Date('2027-12-31T23:59:30Z'),
    listPriceCents: 2999n,
    code: { code: 'MAYA', discountCents: 300n },
    taxCents: 0n,
    taxIncluded: false,
    totalCents: 2699n,
  };
  const receipt = (over: Partial<ReceiptOrder> = {}) =>
    renderEmail(
      <ReceiptEmail
        company={SAMPLE_COMPANY}
        order={{ ...order, ...over }}
        libraryUrl={`${SAMPLE_ORIGIN}/library`}
        withdrawal={null}
      />,
    );

  it('says what was bought, what it cost line by line, when, and the order it is about', async () => {
    const { html, text } = await receipt();
    expect(text).toContain(
      [
        'Game         Horror',
        'List price   $29.99',
        'Code MAYA    −$3.00',
        'Tax          $0.00',
        'Total        $26.99',
      ].join('\n'),
    );
    expect(text).toContain('Paid on Dec 31, 2027, 23:59 UTC');
    expect(text).toContain(`Order ID\n${order.id}\n`);
    expect(text).toContain(`Go to your library ${SAMPLE_ORIGIN}/library`);
    expect(text).not.toMatch(/unsubscribe|withdraw/i);
    expect(html.match(/class="sp-button"/g)).toHaveLength(1);
    // Each figure in mono, on the right.
    for (const figure of ['Horror', '$29.99', '−$3.00', '$0.00', '$26.99']) {
      const cells = html.match(/<td[^>]*>[^<]*<\/td>/g) ?? [];
      const cell = cells.find((one) => one.endsWith(`>${figure}</td>`)) ?? '';
      expect({ figure, mono: cell.includes('JetBrains Mono') }).toEqual({ figure, mono: true });
      expect({ figure, right: cell.includes('text-align:right') }).toEqual({ figure, right: true });
    }
  });

  it('shows tax that is in the price below the total, so that the lines above still add up', async () => {
    const { text } = await receipt({
      code: null,
      taxIncluded: true,
      taxCents: 600n,
      totalCents: 2999n,
    });
    expect(text).toContain(
      [
        'Game            Horror',
        'List price      $29.99',
        'Total           $29.99',
        'Tax, included   $6.00',
      ].join('\n'),
    );
  });

  it('prints what the law wants a buyer who may withdraw to have, number by number', async () => {
    const { html, text } = (await rendered).find((e) => e.name === 'receipt-withdrawal') ?? {
      html: '',
      text: '',
    };
    expect(text).toContain('4.1 When you placed this Order, you ticked a box at checkout.');
    expect(text).toMatch(/5\. INFORMATION ABOUT YOUR RIGHT TO WITHDRAW\s+5\.3 You can/);
    expect(text).toContain('(a) open your library, find the Game and press "Request refund";');
    expect(text).toContain(
      `version 1.0 of our Withdrawal Wording ${SAMPLE_ORIGIN}/terms/withdrawal`,
    );
    // After the button: a receipt is about the purchase first.
    expect(html.indexOf('ticked a box')).toBeGreaterThan(html.indexOf('class="sp-button"'));
  });
});

describe('Refund confirmation (design 10.2, Refund Policy 9.7, 11 and 13)', () => {
  const whole: RefundedOrder = {
    id: '0193f1c2-7a41-7c3e-9d52-4b8e6f0a1c35',
    game: 'Horror',
    capsuleUrl: null,
    paidCents: 2915n,
    refundedCents: 2915n,
    taxCents: 216n,
    cause: 'asked',
    to: 'card',
    at: new Date('2027-12-31T23:59:30Z'),
    keepsGame: false,
  };
  /** The email's own words, one paragraph on each line. */
  const refund = async (over: Partial<RefundedOrder> = {}) => {
    const { html, text } = await renderEmail(
      <RefundEmail
        company={SAMPLE_COMPANY}
        refund={{ ...whole, ...over }}
        libraryUrl={`${SAMPLE_ORIGIN}/library`}
      />,
    );
    const plain = text.replace(/\n(?!\n)/g, ' ').replace(/ +/g, ' ');
    return { html, text, plain };
  };

  it('says how much went back, of what, and when the buyer asked for it', async () => {
    const { html, text, plain } = await refund();
    expect(text).toContain(
      [
        'Game            Horror',
        'Paid            $29.15',
        'Refunded        $29.15',
        'Tax, included   $2.16',
      ].join('\n'),
    );
    expect(plain).toContain('We refunded your order for Horror in full.');
    expect(plain).toContain('goes back to the card it came from. Banks usually take 5 to 10 days');
    expect(plain).toContain('The game has left your library.');
    // The words of the law want the time as well (Withdrawal Wording 6.3).
    expect(text).toContain('You asked for it on Dec 31, 2027, 23:59 UTC');
    expect(text).toContain(`Order ID\n${whole.id}\n`);
    expect(text).toContain(`Go to your library ${SAMPLE_ORIGIN}/library`);
    expect(text).not.toMatch(/unsubscribe/i);
    expect(html.match(/class="sp-button"/g)).toHaveLength(1);
  });

  it('says so when only a part went back, and leaves out tax that was none', async () => {
    const { text, plain } = await refund({
      ...{ cause: 'other', refundedCents: 1000n, taxCents: 0n, keepsGame: true },
    });
    expect(plain).toContain('We refunded $10.00 of the $29.15 that you paid for Horror.');
    expect(plain).toContain('You keep the game. It’s in your library.');
    expect(plain).not.toMatch(/in full|has left/);
    expect(text).toContain('Refunded   $10.00');
    expect(text).not.toContain('Tax');
    // Nobody asked for it, so it does not say so.
    expect(text).toContain('Refunded on Dec 31, 2027, 23:59 UTC');
  });

  it('says nothing of the card when a founder paid it back some other way (9.6)', async () => {
    const { html, text, plain } = await refund({ cause: 'other', to: 'another_way' });
    expect(html).toContain('We paid you back another way.');
    expect(text).not.toContain('5 to 10 days');
    expect(plain).toContain(
      'We refunded your order for Horror in full. Your card’s bank could not accept the money, so we sent it the way we agreed on with you.',
    );
    expect(plain).toContain('The game has left your library.');
    expect(`${html} ${plain}`).not.toMatch(/on its way|to the card|5 to 10 days/);
    // The day is the one on which it was paid, whoever had asked for it before.
    const asked = await refund({ cause: 'asked', to: 'another_way' });
    expect(asked.text).toContain('Refunded on Dec 31, 2027, 23:59 UTC');
    // Their payment for a game that they had already: the game stays, and so do the words for it.
    const second = await refund({ cause: 'paid_twice', to: 'another_way', keepsGame: true });
    expect(second.plain).toContain('so we refunded the later payment in full. Your card’s bank');
    expect(second.plain).toContain('You keep the game.');
  });

  it('says which payment went back when there were two, and that the game stays', async () => {
    const { plain } = await refund({ cause: 'paid_twice', keepsGame: true });
    expect(plain).toContain(
      'You had already paid for Horror, so we refunded the later payment in full.',
    );
    expect(plain).toContain('You keep the game.');
    const part = await refund({ cause: 'paid_twice', keepsGame: true, refundedCents: 100n });
    expect(part.plain).toContain('so we refunded $1.00 of the later payment.');
    // Both went back: this payment is not why the game is gone.
    const both = await refund({ cause: 'paid_twice' });
    expect(both.plain).not.toMatch(/library\. |You keep/);
  });

  it('says that a payment came after they had deleted their account, and leads to no library', async () => {
    const { plain, html } = await refund({ cause: 'account_deleted' });
    expect(plain).toContain(
      'Your payment for Horror came after you had deleted your account, so we refunded it in full.',
    );
    expect(plain).not.toMatch(/library|keep the game/i);
    expect(html).not.toContain('/library');
  });

  it('tells somebody whose card looked stolen what to do if it was theirs', async () => {
    const gone = await refund({ cause: 'fraud_warning' });
    expect(gone.plain).toContain('was probably made with a stolen card, so we refunded it.');
    expect(gone.plain).toContain('The game has left your library.');
    expect(gone.plain).toContain(
      'If it was your own payment, reply to this email. You can also buy the game again.',
    );
    // They have it from another payment, so there is nothing to buy.
    const stays = await refund({ cause: 'fraud_warning', keepsGame: true });
    expect(stays.plain).toContain('You keep the game.');
    expect(stays.plain).toContain('If it was your own payment, reply to this email.');
    expect(stays.plain).not.toContain('buy the game again');
  });
});

describe('Refund that the bank sent back (Refund Policy 9.6)', () => {
  const refund = async (over: Partial<RefundedOrder> = {}) => {
    const { html, text } = await renderEmail(
      <RefundFailedEmail
        company={SAMPLE_COMPANY}
        refund={{
          ...{ id: '0193f1c2-7a41-7c3e-9d52-4b8e6f0a1c35', game: 'Horror', capsuleUrl: null },
          ...{ paidCents: 2915n, refundedCents: 2915n, cause: 'asked', keepsGame: true },
          ...over,
        }}
        libraryUrl={`${SAMPLE_ORIGIN}/library`}
      />,
    );
    return { html, text, plain: text.replace(/\n(?!\n)/g, ' ').replace(/ +/g, ' ') };
  };

  it('says where the money is, and what the buyer can do now', async () => {
    const { text, plain } = await refund();
    expect(plain).toContain('We refunded $29.15 for Horror, and your bank could not accept it.');
    expect(plain).toContain('The money is with us again.');
    expect(plain).toContain(
      'Reply to this email, and we will agree with you on another way to pay you back.',
    );
    expect(plain).toContain('Until then you have the game. It’s in your library.');
    expect(text).toContain(
      ['Game               Horror', 'Paid               $29.15', 'Refund sent back   $29.15'].join(
        '\n',
      ),
    );
    expect(text).not.toMatch(/unsubscribe/i);
  });

  it('promises the game only to somebody who has it, and not until then if they paid twice', async () => {
    const gone = await refund({ keepsGame: false });
    expect(gone.plain).not.toContain('in your library.');
    const twice = await refund({ cause: 'paid_twice', refundedCents: 1000n });
    expect(twice.plain).toContain('We refunded $10.00 for Horror');
    expect(twice.plain).toContain('You keep the game. It’s in your library.');
  });
});
