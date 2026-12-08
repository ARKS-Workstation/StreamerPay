import { terms } from '@sp/config';
import { describe, expect, it } from 'vitest';

import { checkDraft, ourHostsFor, type DraftProblemKind } from './draft-check';

const OURS = ourHostsFor('https://streamerpay.com');
const problems = (draft: string) => checkDraft(draft, { ourHosts: OURS });
/** The kinds of problem in a draft, each once. */
const kinds = (draft: string) => [...new Set(problems(draft).map((p) => p.kind))];
const found = (draft: string) => problems(draft).map((p) => p.found);

/** Every draft is rejected with `kind` among its problems. */
function expectRejected(kind: DraftProblemKind, drafts: readonly string[]) {
  for (const draft of drafts) {
    expect({ draft, kinds: kinds(draft) }).toEqual({
      draft,
      kinds: expect.arrayContaining([kind]),
    });
  }
}

/** Every draft passes. */
function expectPassing(drafts: readonly string[]) {
  for (const draft of drafts) {
    expect({ draft, problems: problems(draft) }).toEqual({ draft, problems: [] });
  }
}

describe('the draft validator (plan 11.5, T32)', () => {
  it('AT-48 A model draft containing a digit, currency sign or percent sign outside a slot, or a foreign link, is rejected', () => {
    expectRejected('digit', ['You could earn 30 on every copy.']);
    expectRejected('currency_sign', ['You could earn $ on every copy.', 'Earn € on each sale.']);
    expectRejected('percent_sign', ['Earn % of each sale.']);
    expectRejected('link', [
      'Sign up at https://evil.example/join today.',
      'Sign up at evil.example today.',
    ]);
    // The same message with its figures in slots and our own link passes.
    expectPassing([
      'You earn {{creator_share}} of each sale after sales tax and card fees, about {{per_sale.horror}} a copy. Join at https://streamerpay.com/join.',
    ]);
  });

  it('passes ordinary StreamerPay copy with its figures in slots', () => {
    expectPassing([
      'You signed up on {{form_date}} to hear when our games launch. Here is the deal: {{creator_share}} of each sale after sales tax and card fees. On our horror game that is about {{per_sale.horror}} a copy. Free to join.',
      'Build your launch list now. Every sign-up through your link is credited to you.',
      'GG. {{sales_count}} sales, {{pending_total}} pending.',
      'Your first {{boost_sales}} sales from different buyers pay {{boost_share}}.',
      'Sales clear after the {{refund_window_days}}-day refund window. First payout from {{first_payout_min}}, then monthly from {{payout_min}}, by bank transfer.',
      'Look for the LIVE dot so you know we’ve spotted your stream.',
      'Click the red dot to show your code. Tap the dot so viewers see you are live.',
      'First sale cleared. gg',
      'Nice run tonight. gg, see you next stream. Your stream is over. tv off, link still works.',
      'Prices are in US dollars. We pay every cent you earn, by bank transfer.',
      'Bang for your buck: free to join. Streaming to EU and KR viewers? Your link works everywhere.',
      'Built in Sweden — euros and kronor welcome. Your EUR viewers see local tax at checkout.',
      'One button, one sign-in. Your first stream, a second look. Single-player, both games.',
      'Note: this works, e.g. for streams. I.e. every stream, U.S. viewers too.',
      'Thanks... see you soon. So, ready? Me too. Ps: your code is ready.',
      'Third-party cookies are never used. We share nothing with third parties.',
      'Write to help@streamerpay.com or mailto:help@streamerpay.com today.',
      'Café naïve “quotes” — dashes, ellipses…\nand line breaks.\r\n\tTabs too.',
      'New horror build is up 🧟‍♂️ ❤️‍🔥 🏳️‍🌈 ❤️ 👏🏽 🎮',
      'Often, the one button on behalf of your recent first stream is weightless attention.',
      'A percentage of each sale is yours.',
    ]);
  });

  describe('figures', () => {
    it('finds digits, currency and percent signs in any script and form', () => {
      expectRejected('digit', [
        'Earn ３０ a copy.', // fullwidth
        'Earn x² more.', // superscript
        'Earn ½ of it.', // vulgar fraction
        'Chapter Ⅻ is out.', // Roman numeral
        'Earn ٣٠ a copy.', // Arabic-Indic
        'Earn 𝟑𝟎 a copy.', // mathematical bold
        'Rank ① today.', // circled
        'Tap 3️⃣ now.', // keycap
        'Earn 🔟 a copy.', // keycap ten
        'Keep 💯 of it.', // hundred points
      ]);
      expectRejected('currency_sign', [
        'Earn ￥ more.',
        'Earn £ more.',
        'Earn ¢ more.',
        'Earn ₿ more.',
        'Earn 💲 more.',
        'Earn 💵 per copy.',
        'Earn 🤑 more.',
      ]);
      expectRejected('percent_sign', [
        'Earn ％ more.',
        'Earn ٪ more.',
        'Earn ‰ more.',
        'Earn ﹪ more.',
        'Earn ؉ more.',
        'Earn ؊ more.',
        'Earn ⁒ more.',
      ]);
    });

    it('finds figures written out in English, in every form', () => {
      expect(found('You keep thirty percent, about seven dollars a copy.')).toEqual([
        'thirty',
        'seven',
        'percent',
        'dollars',
      ]);
      expectRejected('number_word', [
        'Half of each sale is yours.',
        'Your code takes a tenth off the price.',
        'Your code takes a quarter off the price.',
        'You get one-third of every sale.',
        'Until your fifth sale clears.',
        'Earn a thirtyfive cut.',
        'Earn a thirty-five cut.',
        'Earn a thirtyish cut of every copy.',
        'Earn tenfold more. Earn a fivefold return.',
        'Earn the twenties per copy. Earn tens of it.',
        'Your boost pays nearly twice the usual share.',
        'Your pending total is already in the triple digits.',
        'Zero fees. Dozens of streams. Hundreds of viewers.',
        'The ninety-ninth sale.',
      ]);
      expectRejected('money_word', [
        'Earn per cent more.',
        'A few bucks.',
        'Roughly a tenner per horror copy, or a fiver.',
        'You earn a few quid per copy, about one pound after fees.',
        'Earn a few NOK per copy, or a CAD, or a BTC.',
        'Earn about one krona a copy.',
        'Earn one bitcoin. Earn a penny. Earn a dime a copy. Earn a nickel.',
        'Earn a C-note. Earn one hundy per copy. Earn a few JPY.',
        'Earn {{per_sale.horror}} dollars.',
        'Up five percentage points. Ten basis points.',
      ]);
      expect(found('Earn seven-eleven-free Europe.')).toEqual(['seven', 'eleven']);
    });

    it('sees through invisible marks, narrow spaces and lookalike letters', () => {
      // A combining grapheme joiner, a variation selector, a Mongolian free variation selector
      // and a Khmer inherent vowel, each inside the words.
      for (const mark of ['͏', '️', '᠋', '឴', '\u{e0100}']) {
        const draft = `You keep thir${mark}ty perc${mark}ent, about se${mark}ven dol${mark}lars a copy.`;
        expect({ draft, kinds: kinds(draft) }).toEqual({
          draft,
          kinds: ['hidden_character', 'number_word', 'money_word'],
        });
      }
      // Hair, thin and narrow no-break spaces splitting the words.
      for (const space of [' ', ' ', ' ']) {
        const draft = `You keep thir${space}ty perc${space}ent of each sale.`;
        expect({ draft, kinds: kinds(draft) }).toEqual({
          draft,
          kinds: ['hidden_character', 'number_word', 'money_word'],
        });
      }
      // A visible accent.
      expect(kinds('You keep thiŕty of it.')).toEqual(['number_word']);
      // Cyrillic letters that look Latin, and Cyrillic З and О that look like 30.
      expect(kinds('You keep thirtу pеrcent, about sеven dollаrs a copy.')).toEqual([
        'lookalike',
        'number_word',
        'money_word',
      ]);
      expect(kinds('You keep ЗО реr cеnt of each sale.')).toEqual([
        'lookalike',
        'digit',
        'money_word',
      ]);
      expect(kinds('Earn ƼО⁒ of each sale.')).toEqual(['lookalike', 'percent_sign', 'digit']);
      expect(kinds('Earn 三割 of each sale.')).toEqual(['lookalike']);
    });
  });

  describe('slots', () => {
    it('accepts only known, well-formed slots', () => {
      expect(found('About {{per_sale.chess}} a copy.')).toEqual(['{{per_sale.chess}}']);
      expect(kinds('About {{per_sale}} a copy.')).toEqual(['unknown_slot']);
      expect(kinds('About {{payout}} soon.')).toEqual(['unknown_slot']);
      expect(kinds('About {{per sale}} a copy.')).toEqual(['malformed_slot']);
      expect(kinds('About {{per_sale.horror} a copy.')).toEqual(['malformed_slot']);
      expect(kinds('About {per_sale.horror}} a copy.')).toEqual(['malformed_slot']);
      expect(
        checkDraft('About {{per_sale.chess}}.', {
          ourHosts: OURS,
          terms: { ...terms, games: terms.games.map((game) => ({ ...game, slug: 'chess' })) },
        }),
      ).toEqual([]);
    });

    it('rejects a slot joined to the text around it, which would fill as a made-up figure', () => {
      expectRejected('joined_slot', [
        'Your first {{boost_sales}}{{boost_sales}} sales pay {{boost_share}}.',
        '{{boost_sales}}x your cut this week',
        'Earn {{boost_sales}}.{{boost_sales}} times more during your launch.',
        'Your fans: {{boost_sales}}k strong.',
        'Your first {{boost_sales}}O sales pay {{boost_share}}.',
        'You keep {{boost_sales}}{{creator_share}} of each sale.',
        'Earn a {{boost_sales}}-figure income.',
        'Earn {{creator_share}}+ of each sale.',
        'You lose -{{per_sale.horror}} a copy.',
        'About {{per_sale.horror}}0 a copy.',
        'Sign up at {{pending_total}}.evil.com',
        'evil{{sales_count}}.com and my-{{sales_count}}-evil.com',
        'Write to bob@{{sales_count}}.evil.com',
      ]);
    });
  });

  describe('links', () => {
    it('allows https links to our own hosts and their subdomains, and mail to our own address', () => {
      expectPassing([
        'See https://streamerpay.com/join.',
        'See https://www.streamerpay.com/join?ref=abc#top.',
        'See https://help.streamerpay.com/payouts.',
        'See streamerpay.com/help and _streamerpay.com_.',
        'See [the guide](https://streamerpay.com/help).',
        'Write to help@streamerpay.com or mailto:help@streamerpay.com,support@streamerpay.com today.',
      ]);
      expect(ourHostsFor('https://www.streamerpay.com')).toEqual(['streamerpay.com']);
    });

    it('rejects every other link, however it is written', () => {
      expectRejected('link', [
        'See http://streamerpay.com/join.',
        'See https://streamerpay.com.evil.example/join.',
        'See https://evilstreamerpay.com/join.',
        'See https://streamerpay.com@evil.example/join.',
        'See https://evil.example@streamerpay.com/join.',
        'See https://streamerpay.com\\@evil.example/join.',
        'See https://evil.example#streamerpay.com.',
        'See https:\\\\evil.example and HTTPS://evil.example.',
        'See //evil.example/join and \\\\evil.example\\share.',
        'See www.evil.example. See evil.example/join. See EVIL.EXAMPLE.',
        'See evil dot com, evil DOT com, evil dot co dot uk, evil dot ru.',
        'See evil dot co.',
        'See evil[.]com, evil(dot)com and evil{dot}to.',
        'See evil . com and evil .io and evil. com.',
        'See evil. gg/join.',
        'See evil。com and evil．com.',
        'See javascript:alert(document.cookie).',
        'See data:text/html;base64,PHNjcmlwdD4.',
        'See hxxps://evil.example and ftp://files.evil.example.',
        'Write to bob@gmail.com.',
        'See <a href="https://evil.example">here</a> and [here](https://evil.example).',
        // A word and a colon in front.
        'Website:evil.com',
        'Mail us:bob@evil.com',
        'sip:bob@evil.com',
        'Check out evil.com:D',
        '(Info:evil.com)',
        'search-ms:query=x&crumb=location:\\\\evil.com\\share',
        // Invisible marks inside the domain.
        'Visit evil️.com today.',
        'Visit evil͏.com today.',
        'Visit evil᠋.com today.',
        'Visit streamerpay.com️.evil.com today.',
        // Underscores, ellipses and emphasis.
        'Grab it at x_y.evil.com today.',
        'Visit _evil.com_ now. Visit __evil.com__ now.',
        'Find us at...evil.com.',
        'Visit -x.evil.com. Check evil.com- it is great.',
        // Mail to anyone else, however it is dressed up.
        'mailto:x@evil.com#.streamerpay.com',
        'mailto:x@evil.com,y@www.streamerpay.com',
        'mailto:x@evil.com&.streamerpay.com',
        // Other scripts and marks.
        'See streamerpаy.com.', // a Cyrillic a
        'See evil.भारत and हिंदी.com.',
        'See i❤️.ws.',
      ]);
    });

    it('fails closed on dotted words, which a founder fixes in one edit', () => {
      // Mail clients link these, and a TLD list would always be out of date.
      expectRejected('link', ['Built with Next.js.', 'Thanks for streaming.See you next week.']);
      expectRejected('link', ['Find us on Twitch.tv or YouTube.com.']);
    });
  });

  it('rejects characters that hide or reorder text, named by code point', () => {
    expect(found('Earn ab​out more.')).toEqual(['U+200B']);
    expect(found('Earn ‮more.')).toEqual(['U+202E']);
    expect(found('Earn \u0007more.')).toEqual(['U+0007']);
    expect(found('Earn more.')).toEqual(['U+E000']);
    expect(found('Earn thi‍rty more.')).toEqual(['U+200D', 'thirty']);
    expect(problems('Line one.\nLine two.')).toEqual([{ kind: 'number_word', found: 'two' }]);
  });
});
