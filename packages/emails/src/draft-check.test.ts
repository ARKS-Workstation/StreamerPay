import { terms } from '@sp/config';
import { describe, expect, it } from 'vitest';

import { checkDraft, type DraftProblemKind } from './draft-check';

const OURS = ['streamerpay.com'];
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
      expect(found('Earn seven-eleven-free Europe.')).toEqual(['seven-eleven']);
      expectRejected('number_word', [
        'Your share almost doubles during the boost. A double-digit share.',
        'Your share quintuples.',
        'Hit fiftyK views. Hit fivek views. Earn tenx more. Earn onefifth.',
        'A fiftyfifty split. A thirtysomething cut. Earn the thirtys. Earn sevenfolds.',
        'Earn fourty bucks. Earn ninty bucks. Your twelveth sale. Your cut is in the high teens.',
        'You keep a third -- party on!',
      ]);
      expectRejected('money_word', [
        'Earn a one-dollar tip on every copy.',
        'Earn one crisp, clean dollar per copy.',
        'Earn a few more extra bucks per copy.',
        'Earn a handful of bucks per copy. Earn a bunch of pounds.',
        "Earn a few 'bucks' per copy.",
        'Earn XXX dollars a copy.',
        'Earn per-cent more, per‑cent more, per_cent more. Basis-points. Percentage-points. Per-mille.',
        'Earn a Cnote. Earn a hunnid.',
        'Earn one                                        dollar per copy.',
      ]);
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
      // Latin-script lookalikes: dotless i, open e, alpha, small capitals, digit-like letters.
      expectRejected('lookalike', [
        'Earn thırty pɛrcent of each sale.',
        'Earn thırty dollɑrs a copy. Earn thirtʏ bucks. Earn fiʋe bucks.',
        'Earn ꝪO dollars a copy. Earn ȢO bucks. Earn ꞫO bucks. Earn ƖO bucks.',
        'Your first ꜭ sales are boosted.',
        'Earn S\u20d2 {{boost_sales}} a copy. Earn {{boost_sales}} c\u20d2 per copy.',
        'You keep ᴛʜɪʀᴛʏ ᴘᴇʀᴄᴇɴᴛ.',
      ]);
      expectRejected('number_word', ['Earn thırty pɛrcent of each sale.']);
      expectRejected('digit', ['Your first ⚄ sales are boosted.']);
    });
  });

  it('passes the product’s own copy that round two of the review found rejected', () => {
    expectPassing([
      'Wondering what the game dot is? It shows which game sold.',
      'Here’s where the LIVE dot is. Where should the LIVE dot be? Is the LIVE dot live?',
      'Pending right now: {{pending_total}}—it clears once the refund window closes.',
      'Tonight’s stream—{{sales_count}} sales, {{pending_total}} pending.',
      'Pending…{{pending_total}}. Not bad. 🎉{{sales_count}} sales tonight.',
      'Only {{first_payout_min_age_days}}-day-old sales count toward your first payout.',
      'Your {{boost_sales}}-sale launch boost starts with your first cleared sale.',
      'That’s the {{first_payout_min_buyers}}-buyer rule.',
      'Our horror game is a slow, third-person walk through an empty hotel.',
      'Payouts land in a euro account if your bank is in the EU. Not to a bitcoin wallet.',
      'Payouts go to a USD or EUR bank account in your name. Need a SEK account?',
      'Streaming from Scotland 🏴󠁧󠁢󠁳󠁣󠁴󠁿? Your link works there too.',
      '{{pending_total}}’s still in the refund window.',
      'Join at https://streamerpay.com, it is free. Join at https://streamerpay.com; it is free.',
      'Join at https://streamerpay.com! Questions? mailto:help@streamerpay.com, we answer fast.',
      'Write mailto:help@streamerpay.com? Write mailto:help@streamerpay.com: we reply.',
      'Join now 👉streamerpay.com/join',
    ]);
  });

  describe('round three of the review', () => {
    it('does not let a disguised dot join a foreign link to ours', () => {
      expectRejected('link', [
        'Join https://evil.com. shop.streamerpay.com has the merch.',
        'Watch https://evil.com · tv.streamerpay.com today.',
        'Write to bob@evil.com. news.streamerpay.com has more.',
        'Links:\n• https://evil.com\n• tv.streamerpay.com/join',
        'Join https://evil.com•streamerpay.com today.',
        'Sign up at https://streamerpay.com/join. shop.evil.com has the merch.',
        'Your link: https://streamerpay.com/join · tv.evil.com',
        'Your link: https://streamerpay.com/join•evil.com',
        'Links: https://streamerpay.com/join (dot) evil (dot) com',
        'Links: https://streamerpay.com/evil dot com',
        'Open javascript:https://streamerpay.com/join',
        'Call sip:help@streamerpay.com today. Open http:help@streamerpay.com',
        'Visit evil\u{2E31}com, evil\u{16EB}com, evil\u{25E6}com and evil\u{02D9}com today.',
      ]);
    });

    it('reads lists, separators and sentence starts as prose, and our links in brackets as ours', () => {
      expectPassing([
        'Perks for you\n• VIP badge\n• Early access',
        'Here is what changed\n• UK and EU payouts are live\n• Faster pages',
        'Quick links: Help · Privacy · Blog. Post on Twitch · YouTube.',
        'New patch is out. AI enemies are smarter. Big news. UK streamers can join now.',
        'Payouts are live. EU streamers are paid. Sale cleared. SE players love it.',
        'Nice. lol GG. co-op is next.',
        'Questions? Write to us <help@streamerpay.com>.',
        'Join at streamerpay.com🔥 and check streamerpay.com’s help pages.',
        'Your chat tenses up when the lights go out. Hi Sixten. It runs great on FiveM servers.',
        'Double-check your link. Double tap the overlay.',
        '“{{pending_total}}”—that’s what’s pending.',
      ]);
    });

    it('rejects money and signs put around a slot', () => {
      expectRejected('joined_slot', [
        'Earn USD {{boost_sales}} on every copy.',
        'Earn kr {{boost_sales}} on every copy. Earn Rs. {{boost_sales}} on every copy.',
        'Earn \u{2716}\u{FE0F}{{boost_sales}} during the boost. Balance: \u{2796}{{pending_total}}',
        'Earn x {{boost_sales}} during the boost.',
        'Balance: -“{{pending_total}}”. Balance: -[{{pending_total}}]. Balance (- {{pending_total}}).',
        'Balance: -- {{pending_total}}. Balance: \u{2012} {{pending_total}}. Balance: minus {{pending_total}}.',
        'Balance: —{{pending_total}}',
        'Earn a {{boost_sales}} digit income. Earn {{boost_sales}} p.c. more.',
        'Earn {{boost_sales}} cool grand a month. Earn {{boost_sales}} racks a month.',
        'Earn {{boost_sales}} zł a copy. Earn {{boost_sales}} nzd a copy.',
      ]);
      expectRejected('money_word', [
        'Earn {{boost_sales}} dollar payouts on every sale.',
        'Earn a one-dollar payout per copy. Hold a {{boost_sales}} euro balance.',
        'Earn a few more extra shiny bucks per copy.',
        'Earn tenpence a copy, or a toonie.',
      ]);
      expectRejected('number_word', [
        'You get a double share of every sale.',
        'Your billionth view.',
      ]);
      expectRejected('digit', [
        'Your first \u{1F0A5} sales. Rated \u{1F51E}. Shoot the \u{1F3B1}.',
      ]);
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
        'You lose - {{per_sale.horror}} a copy.',
        'Your balance is ({{pending_total}}).',
        'Streamers earn {{boost_sales}} grand a month.',
        'You could earn {{per_sale.horror}} K a month.',
        'Earn {{boost_sales}} usd a copy. Earn {{boost_sales}} pc more.',
        'Your boost pays {{boost_sales}} times more. Your boost pays {{boost_sales}} × more.',
        'Earn a {{boost_sales}} figure income. Earn {{boost_sales}} mil.',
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
    });

    it('allows links to every host of ours, once there is more than one', () => {
      const link = 'See https://play.example/horror and https://www.streamerpay.com/join.';
      const ourHosts = ['streamerpay.com', 'play.example'];
      expect(checkDraft(link, { ourHosts })).toEqual([]);
      expect(checkDraft(link, { ourHosts: OURS }).map(({ kind }) => kind)).toContain('link');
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
        // A foreign link glued to the path of ours.
        'Join https://streamerpay.com/join,https://evil.com today.',
        'Join https://streamerpay.com/join|https://evil.com today.',
        'Join https://streamerpay.com/join(https://evil.com) today.',
        'Join https://streamerpay.com/join;mailto:bob@evil.com today.',
        'Join https://streamerpay.com/join,www.evil.com today.',
        'Join https://streamerpay.com/join…evil.com today.',
        // A host that starts with a foreign domain.
        'Visit https://evil.com,x.streamerpay.com today.',
        'Visit https://evil.com!x.streamerpay.com and https://evil.com_.streamerpay.com/join.',
        // Disguised dots and endings.
        'Visit evil . shop. Visit evil . shop/join. Visit evil dot photography/join.',
        'Visit evil dot shop, it is great. Try "evil dot shop" today. (evil dot shop)',
        'Visit evil\u2800.\u2800com today.',
        'Visit evil. ru today. Visit evil. COM today. Visit evil. Com today.',
        'Visit ★.ws today. Visit evil★.ws today. Visit →.ws today.',
        'Click:javascript:alert(document)',
        'Go:about:blank. Open whatsapp:send?text=hi',
        'See //evil?.streamerpay.com and Share:\\\\evil\\share',
        'Visit evil·com and evil・com today.',
        "Visit evil *dot* com, evil 'dot' com, evil |.| com and evil-dot-com.",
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
