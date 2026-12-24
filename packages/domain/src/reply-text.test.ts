import { describe, expect, it } from 'vitest';

import { ownWords, REPLY_KEEP_LIMIT, REPLY_READ_LIMIT, readableText } from './reply-text';

const OURS = [
  'Hi,',
  'On Nov 12 you filled in our form.',
  '',
  'Unsubscribe https://streamerpay.example/unsubscribe?t=x from these emails.',
];
const quoted = OURS.map((line) => `> ${line}`.trimEnd());
const reply = (...lines: string[]) => ownWords(lines.join('\n'));

describe('the words of a reply, without its history (plan 11.3, step 3)', () => {
  it('keeps a reply that quotes nothing as it is', () => {
    expect(reply('Hi Alex,', '', 'Count me in.', '', '-- ', 'Maya')).toEqual({
      text: 'Hi Alex,\n\nCount me in.\n\n--\nMaya',
      whole: false,
    });
  });

  // The line over the quote, as mail programs write it: Gmail, Apple Mail, Thunderbird, Yahoo and
  // Proton, in the languages leads reply in.
  it.each([
    'On Mon, Nov 2, 2026 at 3:00 PM StreamerPay <hello@mail.streamerpay.example> wrote:',
    'On 2 Nov 2026, at 15:00, StreamerPay <hello@mail.streamerpay.example> wrote:',
    'On 11/2/26 3:00 PM, StreamerPay wrote:',
    'On 02/11/2026 15:00, StreamerPay wrote:',
    'Am Mo., 2. Nov. 2026 um 15:00 Uhr schrieb StreamerPay <hello@mail.streamerpay.example>:',
    'Am 02.11.26 um 15:00 schrieb StreamerPay:',
    'Le lun. 2 nov. 2026 à 15:00, StreamerPay <hello@mail.streamerpay.example> a écrit :',
    'Le 02/11/2026 à 15:00, StreamerPay a écrit :',
    'El lun, 2 nov 2026 a las 15:00, StreamerPay (<hello@mail.streamerpay.example>) escribió:',
    'Em seg., 2 de nov. de 2026 às 15:00, StreamerPay <hello@mail.streamerpay.example> escreveu:',
    'Il giorno lun 2 nov 2026 alle ore 15:00 StreamerPay <hello@mail.streamerpay.example> ha scritto:',
    'Op ma 2 nov 2026 om 15:00 schreef StreamerPay <hello@mail.streamerpay.example>:',
    'Den mån 2 nov. 2026 kl 15:00 skrev StreamerPay <hello@mail.streamerpay.example>:',
    'Den 2026-11-02 kl. 15:00, skrev StreamerPay:',
    'man. 2. nov. 2026 kl. 15.00 skrev StreamerPay <hello@mail.streamerpay.example>:',
    'ma 2. marrask. 2026 klo 15.00 StreamerPay (hello@mail.streamerpay.example) kirjoitti:',
    'pon., 2 lis 2026 o 15:00 StreamerPay <hello@mail.streamerpay.example> napisał(a):',
    'po 2. 11. 2026 v 15:00 odesílatel StreamerPay <hello@mail.streamerpay.example> napsal:',
    'пн, 2 нояб. 2026 г. в 15:00, StreamerPay <hello@mail.streamerpay.example>:',
    '02.11.2026 15:00, StreamerPay пишет:',
    'StreamerPay <hello@mail.streamerpay.example>, 2 Kas 2026 Pzt, 15:00 tarihinde şunu yazdı:',
    'StreamerPay <hello@mail.streamerpay.example> ezt írta (időpont: 2026. nov. 2., H, 15:00):',
    'În lun., 2 nov. 2026 la 15:00, StreamerPay <hello@mail.streamerpay.example> a scris:',
    '2026年11月2日(月) 15:00 StreamerPay <hello@mail.streamerpay.example>:',
    'StreamerPay <hello@mail.streamerpay.example> 于2026年11月2日周一 15:00写道：',
    '2026년 11월 2일 (월) 오후 3:00, StreamerPay <hello@mail.streamerpay.example>님이 작성:',
    '\u202Bבתאריך יום ב׳, 2 בנוב׳ 2026 ב-15:00 מאת \u202AStreamerPay\u202C\u200F <\u202Ahello@mail.streamerpay.example\u202C\u200F>:\u202C',
  ])('takes away a quoted history under "%s"', (attribution) => {
    expect(reply('Sounds good, where do I sign?', '', attribution, '', ...quoted)).toEqual({
      text: 'Sounds good, where do I sign?',
      whole: false,
    });
    // Without quote marks, as some programs leave it, everything under the line is history.
    expect(reply('Sounds good, where do I sign?', '', attribution, ...OURS)).toEqual({
      text: 'Sounds good, where do I sign?',
      whole: false,
    });
  });

  it('finds the line over the quote when it was wrapped', () => {
    for (const lines of [
      ['On Mon, Nov 2, 2026 at 3:00 PM StreamerPay <hello@mail.streamerpay.example>', 'wrote:'],
      ['On Mon, Nov 2, 2026 at 3:00 PM StreamerPay <', 'hello@mail.streamerpay.example> wrote:'],
      [
        'On Monday, November 2, 2026,',
        '3:00 PM StreamerPay <hello@mail.streamerpay.example> wrote:',
      ],
      [
        'Am Mo., 2. Nov. 2026 um 15:00 Uhr schrieb',
        'StreamerPay',
        '<hello@mail.streamerpay.example>:',
      ],
    ]) {
      expect(reply('Yes please', ...lines, ...quoted).text).toBe('Yes please');
      expect(reply('Yes please', '', ...lines, '', ...OURS).text).toBe('Yes please');
    }
  });

  it('keeps answers under and between the quoted lines', () => {
    expect(
      reply(
        'On Mon, Nov 2, 2026 at 3:00 PM StreamerPay <hello@mail.streamerpay.example> wrote:',
        '',
        '> Do you stream horror?',
        '',
        'Every Friday.',
        '',
        '> On which platform?',
        '>',
        'Twitch: https://twitch.tv/maya',
      ).text,
    ).toBe('Every Friday.\n\nTwitch: https://twitch.tv/maya');
  });

  // Outlook on the desktop, the web and phones: the quoted message's headers, no quote marks.
  it.each([
    [
      'From: StreamerPay <hello@mail.streamerpay.example>',
      'Sent: Monday, November 2, 2026 3:00 PM',
      'To: maya@example.test',
      'Subject: About the revenue from your streams',
    ],
    [
      '*From:* StreamerPay <hello@mail.streamerpay.example>',
      '*Sent:* Monday, November 2, 2026 3:00 PM',
      '*To:* maya@example.test <maya@example.test>',
      '*Subject:* About the revenue',
    ],
    [
      'Von: StreamerPay <hello@mail.streamerpay.example>',
      'Gesendet: Montag, 2. November 2026 15:00',
      'An: maya@example.test',
      'Betreff: About the revenue',
    ],
    [
      'De : StreamerPay <hello@mail.streamerpay.example>',
      'Envoyé : lundi 2 novembre 2026 15:00',
      'À : maya@example.test',
      'Objet : About the revenue',
    ],
    [
      'De: StreamerPay <hello@mail.streamerpay.example>',
      'Enviado el: lunes, 2 de noviembre de 2026 15:00',
      'Para: maya@example.test',
      'Asunto: About the revenue',
    ],
    [
      'De: StreamerPay <hello@mail.streamerpay.example>',
      'Enviada em: segunda-feira, 2 de novembro de 2026 15:00',
      'Para: maya@example.test',
      'Assunto: About the revenue',
    ],
    [
      'Da: StreamerPay <hello@mail.streamerpay.example>',
      'Inviato: lunedì 2 novembre 2026 15:00',
      'A: maya@example.test',
      'Oggetto: About the revenue',
    ],
    [
      'Van: StreamerPay <hello@mail.streamerpay.example>',
      'Verzonden: maandag 2 november 2026 15:00',
      'Aan: maya@example.test',
      'Onderwerp: About the revenue',
    ],
    [
      'Från: StreamerPay <hello@mail.streamerpay.example>',
      'Skickat: den 2 november 2026 15:00',
      'Till: maya@example.test',
      'Ämne: About the revenue',
    ],
    [
      'Od: StreamerPay <hello@mail.streamerpay.example>',
      'Wysłano: poniedziałek, 2 listopada 2026 15:00',
      'Do: maya@example.test',
      'Temat: About the revenue',
    ],
    [
      'От: StreamerPay <hello@mail.streamerpay.example>',
      'Отправлено: 2 ноября 2026 г. 15:00',
      'Кому: maya@example.test',
      'Тема: About the revenue',
    ],
    [
      '发件人: StreamerPay <hello@mail.streamerpay.example>',
      '发送时间: 2026年11月2日 15:00',
      '收件人: maya@example.test',
      '主题: About the revenue',
    ],
  ])('takes away what stands under Outlook’s "%s"', (...headers) => {
    const answer = 'Interested!\n\nMaya';
    expect(reply(...answer.split('\n'), '', ...headers, '', ...OURS)).toEqual({
      text: answer,
      whole: false,
    });
    expect(reply(...answer.split('\n'), '', '_'.repeat(32), ...headers, '', ...OURS).text).toBe(
      answer,
    );
  });

  it.each([
    '-----Original Message-----',
    '-------- Original message --------',
    '---------- Forwarded message ---------',
    '-----Ursprüngliche Nachricht-----',
    "-----Message d'origine-----",
    '-----Mensaje original-----',
    '-----Mensagem original-----',
    '-----Messaggio originale-----',
    '-----Oorspronkelijk bericht-----',
    '-----Ursprungligt meddelande-----',
    '-----Oryginalna wiadomość-----',
    '-----Исходное сообщение-----',
    '------------------ 原始邮件 ------------------',
  ])('takes away everything from "%s"', (divider) => {
    expect(reply('No thanks.', '', divider, 'From: StreamerPay', ...OURS).text).toBe('No thanks.');
  });

  it('keeps what only looks like history', () => {
    const list = ['Here you go:', 'Twitch: maya', 'YouTube: @mayaplays', 'Email: me@example.test'];
    expect(reply(...list).text).toBe(list.join('\n'));
    const bragging = ['I have', '>500 followers', 'and I stream daily.'];
    expect(reply(...bragging).text).toBe(bragging.join('\n'));
    const complaint = [
      'On Nov 2 at 15:00 you wrote:',
      '"You get 30% of each sale."',
      'Is that before tax?',
    ];
    expect(reply(...complaint).text).toBe(complaint.join('\n'));
    const divided = ['--- my channels ---', 'twitch.tv/maya'];
    expect(reply(...divided).text).toBe(divided.join('\n'));
    const travels = ['From: Sweden', 'Plays: horror', 'To: be honest, not much else'];
    expect(reply(...travels).text).toBe(travels.join('\n'));
  });

  it('keeps the whole message when only history is there, and says so', () => {
    const only = reply(
      '',
      'On Mon, Nov 2, 2026 at 3:00 PM StreamerPay <hello@x.example> wrote:',
      ...quoted,
    );
    expect(only.whole).toBe(true);
    expect(only.text).toContain('> Hi,');
    // One emoji, or one question mark, is an answer.
    for (const answer of ['👍', '?', ':)']) {
      expect(reply(answer, '', ...quoted)).toEqual({ text: answer, whole: false });
    }
    expect(reply('', ' ', '\u200B', '-- ')).toEqual({ text: '', whole: false });
  });

  it('reads odd line breaks, spaces and broken characters', () => {
    expect(readableText('a\r\nb\rc\u2028d\u00A0e\u3000f\tg')).toBe('a\nb\nc\nd e f\tg');
    expect(readableText('stop\u0000\u0007 it\uD800')).toBe('stop it\uFFFD');
    // The invisible padding of a preview goes; the joiner inside an emoji stays.
    expect(readableText(`hi${' \u200C\u200B\u200D\u200E\u200F\uFEFF'.repeat(150)}`).trim()).toBe(
      'hi',
    );
    expect(readableText('👩\u200D💻')).toBe('👩\u200D💻');
    expect(reply('Yes', '', '', '', '', 'Maya').text).toBe('Yes\n\nMaya');
  });

  it('reads and keeps no more than its limits, and never half a character', () => {
    const long = ownWords('👾'.repeat(REPLY_READ_LIMIT));
    expect(long.text.length).toBeLessThanOrEqual(REPLY_KEEP_LIMIT);
    expect(long.text).toMatch(/^(?:👾)+$/u);
  });

  it('reads the worst a stranger can send in no time', () => {
    const size = REPLY_READ_LIMIT;
    for (const [name, text] of Object.entries({
      'blank lines': '\n'.repeat(size),
      spaces: ' '.repeat(size),
      'spaces, then a word': `${' '.repeat(size - 10)}stop`,
      'quote marks': '>'.repeat(size),
      'quoted lines': '>\n'.repeat(size / 2),
      dashes: '-'.repeat(size),
      underscores: '_'.repeat(size),
      brackets: '<'.repeat(size),
      addresses: '<a@b 2026 '.repeat(size / 10),
      'lines ending in a colon': `${'<a@'.repeat(100)} 2026:\n`.repeat(size / 307),
      'attributions over quotes': 'On 2026-11-02 a <a@b.example> wrote:\n> x\n'.repeat(size / 41),
      headers: 'From: x\n'.repeat(size / 8),
      padding: '\u200B '.repeat(size / 2),
    })) {
      const started = performance.now();
      ownWords(text);
      expect(performance.now() - started, name).toBeLessThan(1_000);
    }
  });
});
