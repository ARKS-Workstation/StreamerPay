/**
 * What a person wrote in a reply (plan 11.3, step 3): their words, without the history their mail
 * program quoted under or over them. Plain text in, plain text out; an HTML reply is turned into
 * text first, its block quotes as `>` lines (`@sp/integrations`). Every step reads each line a
 * bounded number of times, so a hostile message costs no more than a long one.
 */
export interface OwnWords {
  text: string;
  /**
   * Nothing was left once the history was gone, so `text` is the whole message: an answer may stand
   * inside the quote, and nothing here can tell it from ours.
   */
  whole: boolean;
}

/** The most text that is read: far more than anyone writes, history included. */
export const REPLY_READ_LIMIT = 200_000;
/** The most that is kept of a person's own words. */
export const REPLY_KEEP_LIMIT = 20_000;

/** Characters that show nothing, as emails use them to pad a preview; a single one may matter. */
const PADDING =
  /(?:(?:[\u{AD}\u{200B}-\u{200F}\u{2060}-\u{2064}\u{FEFF}]|\u{34F})[ \u{A0}]?){4,}/gu;

/** Line breaks as `\n`, spaces as spaces, and no control characters or broken letters. */
export function readableText(text: string): string {
  return (
    text
      .replace(/\r\n?|[\u{85}\u{2028}\u{2029}]/gu, '\n')
      // Half of a surrogate pair is no character.
      .replace(/\p{Cs}/gu, '\u{FFFD}')
      .replace(PADDING, '')
      .replace(/(?![\n\t])\p{Cc}/gu, '')
      .replace(/[^\S\n\t]/gu, ' ')
  );
}

/** Something a person wrote, be it "?" or an emoji: more than the marks of rules and quotes. */
const HAS_CONTENT = /[^\s\p{Default_Ignorable_Code_Point}>|*_=-]/u;

// ---------------------------------------------------------------------------------------------
// Where history starts

const words = (list: string): string =>
  list
    .trim()
    .split(/\s*\|\s*/)
    .map((word) => word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\s+/g, '\\s+'))
    .join('|');

/** "-----Original Message-----" as mail programs write it, in the languages of our leads. */
const DIVIDER = new RegExp(
  `^[\\s*_]*-{2,}\\s*(?:${words(`
    original message | original appointment | forwarded message | reply message |
    ursprüngliche nachricht | originalnachricht | weitergeleitete nachricht |
    message d'origine | message d’origine | message original | message transféré |
    mensaje original | mensaje reenviado | mensagem original | mensagem encaminhada |
    messaggio originale | messaggio inoltrato | oorspronkelijk bericht | doorgestuurd bericht |
    ursprungligt meddelande | ursprungsmeddelande | originalmeddelande |
    vidarebefordrat meddelande | oprindelig meddelelse | videresendt meddelelse |
    opprinnelig melding | videresendt melding | alkuperäinen viesti | välitetty viesti |
    wiadomość oryginalna | oryginalna wiadomość | wiadomość przekazana | původní zpráva |
    pôvodná správa | eredeti üzenet | mesaj original | исходное сообщение |
    пересылаемое сообщение | перенаправленное сообщение | оригінальне повідомлення |
    orijinal ileti | orijinal mesaj | özgün ileti | 元のメッセージ | 原始邮件 | 原始郵件 |
    원본 메일 | 원본 메시지`)})\\s*-{2,}`,
  'iu',
);

/** The header lines Outlook and phones put over the message they quote, by what they say. */
const header = (list: string): RegExp =>
  new RegExp(`^[\\s*_]*(?:${words(list)})[*_]*\\s?[:：][*_]*\\s*\\S`, 'iu');
const FROM_LINE = header(`
  from | von | de | da | van | från | fra | lähettäjä | od | feladó | de la | от | від | kimden |
  gönderen | từ | dari | 差出人 | 发件人 | 寄件者 | 寄件人 | 보낸 사람 | 보낸사람 | من | מאת`);
const DATE_LINE = header(`
  sent | date | gesendet | gesendet am | datum | envoyé | envoyé le | date d'envoi | enviado |
  enviado el | enviada em | enviado em | fecha | data | inviato | verzonden | verzonden op |
  skickat | sendt | dato | lähetetty | päivämäärä | wysłano | wysłane | odesláno | odoslané |
  elküldve | dátum | trimis | отправлено | дата | відправлено | надіслано | gönderildi |
  gönderilme tarihi | tarih | đã gửi | ngày | dikirim | tanggal | 送信日時 | 日付 | 发送时间 |
  日期 | 傳送日期 | 寄件日期 | 보낸 날짜 | 날짜 | تاريخ | تم الإرسال | נשלח | תאריך`);
const TO_LINE = header(`
  to | an | à | para | a | aan | till | til | vastaanottaja | do | komu | címzett | către | кому |
  kime | alıcı | đến | tới | kepada | 宛先 | 收件人 | 받는 사람 | 받는사람 | إلى | אל`);
const SUBJECT_LINE = header(`
  subject | betreff | objet | asunto | assunto | oggetto | onderwerp | ämne | emne | aihe | temat |
  předmět | predmet | tárgy | subiect | тема | konu | chủ đề | tiêu đề | subjek | perihal |
  件名 | 主题 | 主題 | 主旨 | 제목 | الموضوع | נושא`);

/** The lines a quoted message's headers take at most, wrapped addresses included. */
const HEADER_REACH = 8;

/** Whether the headers of a quoted message start at `lines[at]`: From, then a date, To or Subject. */
function isHeaderBlock(lines: readonly string[], at: number): boolean {
  if (!FROM_LINE.test(lines[at] ?? '')) return false;
  const next = lines.slice(at + 1, at + 1 + HEADER_REACH);
  const dated = next.some((line) => DATE_LINE.test(line));
  const titled = next.some((line) => SUBJECT_LINE.test(line));
  return (dated && titled) || ((dated || titled) && next.some((line) => TO_LINE.test(line)));
}

/** "wrote", as the line over a quoted message says it. */
const WROTE = new RegExp(
  `(?:^|[^\\p{L}])(?:${words(`
    wrote | schrieb | a écrit | escribió | escreveu | ha scritto | scritto | schreef | skrev |
    kirjoitti | napisał | napisała | napisał(a) | pisze | napsal | napsala | napsal(a) | napísal |
    napísal(a) | írta | a scris | пишет | написал | написала | написал(а) | пише | написав |
    написала(в) | yazdı | şunu yazdı | έγραψε | đã viết | menulis`)})(?![\\p{L}])|写道|寫道|書きました|작성|كتب|כתב`,
  'iu',
);
/** Not the sender's program but the sender: "On Monday you wrote:" is their own sentence. */
const YOU_WROTE = /(?:^|\P{L})you\s+(?:\p{L}+\s+)?wrote\W*$/iu;
const ADDRESS_IN_BRACKETS = /<[^\s<>@]{1,100}@[^\s<>@]{1,200}>/u;
/** A year, or a time of day. */
const DATED = /(?:^|\D)(?:(?:19|20)\d{2}|\d{1,2}[:.h]\d{2})(?!\d)/u;
/** How a wrapped line over a quote starts, so that all of it is found. */
const OPENS_ATTRIBUTION =
  /^(?:On|Am|Le|El|Il|Em|No dia|Op|Den|På|W dniu|Dnia|Dne|Vào|Pada|Пн|Вт|Ср|Чт|Пт|Сб|Вс)(?!\p{L})/u;
const ATTRIBUTION_LINES = 4;
const ATTRIBUTION_LENGTH = 400;
/** Marks that turn the writing direction, which programs wrap around names and addresses. */
const DIRECTION_MARKS = /[\u{200E}\u{200F}\u{202A}-\u{202E}\u{2066}-\u{2069}]/gu;

const isBlank = (line: string | undefined): boolean => (line ?? '').trim() === '';

/**
 * The first line of the "On Monday, Alex <alex@…> wrote:" that ends at `lines[end]`, or null when
 * none does: a line, wrapped over up to four, that ends in a colon and names an address or says
 * "wrote", with a year or a time. Languages it has no words for still name the address.
 */
function attributionStart(lines: readonly string[], end: number): number | null {
  const last = (lines[end] ?? '').replace(DIRECTION_MARKS, '').trimEnd();
  if (!/[:：]$/u.test(last) || last.length > ATTRIBUTION_LENGTH) return null;
  let joined = '';
  for (let start = end; start > end - ATTRIBUTION_LINES && start >= 0; start -= 1) {
    if (isBlank(lines[start])) return null;
    joined = `${(lines[start] ?? '').replace(DIRECTION_MARKS, '').trim()} ${joined}`.trim();
    if (joined.length > ATTRIBUTION_LENGTH) return null;
    if (!DATED.test(joined)) continue;
    const names = ADDRESS_IN_BRACKETS.test(joined);
    if (!names && (!WROTE.test(joined) || YOU_WROTE.test(joined))) continue;
    // Its opening may be a line further up: "On Monday, November 2, 2026," above "3:00 PM, …".
    const above = lines[start - 1]?.trim() ?? '';
    return !OPENS_ATTRIBUTION.test(joined) && OPENS_ATTRIBUTION.test(above) && /\d/.test(above)
      ? start - 1
      : start;
  }
  return null;
}

/** A line with nothing but a rule across it, as over Outlook's headers. */
const isRule = (line: string | undefined): boolean => /^\s*[-_=*]{3,}\s*$/.test(line ?? '');
const isQuoted = (line: string | undefined): boolean => /^\s*>/.test(line ?? '');

/** The text's lines, with one blank line where it had several. */
function readLines(text: string): string[] {
  const lines: string[] = [];
  for (const line of text.split('\n')) {
    const trimmed = line.trimEnd();
    if (trimmed !== '' || lines.at(-1) !== '') lines.push(trimmed);
  }
  return lines;
}

/** The next line with something on it, from `at`. Blank lines come one at a time. */
const nextLine = (lines: readonly string[], at: number): string | undefined =>
  isBlank(lines[at]) ? lines[at + 1] : lines[at];

/** The line everything from which is history that carries no quote marks, or the end. */
function historyStart(lines: readonly string[]): number {
  for (let i = 0; i < lines.length; i += 1) {
    if (isQuoted(lines[i])) continue;
    let start: number | null = null;
    if (DIVIDER.test(lines[i] ?? '') || isHeaderBlock(lines, i)) start = i;
    else {
      const attribution = attributionStart(lines, i);
      // Over quoted lines, only those go: what stands below them is an answer.
      if (attribution !== null && !isQuoted(nextLine(lines, i + 1))) start = attribution;
    }
    if (start === null) continue;
    while (start > 0 && (isBlank(lines[start - 1]) || isRule(lines[start - 1]))) start -= 1;
    return start;
  }
  return lines.length;
}

/** The lines that carry no quote mark, without the "… wrote:" over those that do. */
function withoutQuotes(lines: readonly string[]): string[] {
  const kept: string[] = [];
  /** A "… wrote:" stands right over this line. */
  let attributed = false;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] ?? '';
    if (isQuoted(line)) {
      // One line on its own that starts with ">500 followers" is not a quote.
      const lone = !attributed && !isQuoted(lines[i - 1]) && !isQuoted(lines[i + 1]);
      attributed = false;
      // What stood around a quote stays apart.
      kept.push(lone && /^\s*>[^\s>]/.test(line) ? line : '');
      continue;
    }
    if (isBlank(line)) {
      kept.push('');
      continue;
    }
    const start = isQuoted(nextLine(lines, i + 1)) ? attributionStart(lines, i) : null;
    attributed = start !== null;
    // All of a wrapped one goes.
    if (start === null) kept.push(line);
    else kept.length -= i - start;
  }
  return kept;
}

const tidy = (lines: readonly string[]): string => readLines(lines.join('\n')).join('\n').trim();

/** Text cut to `max` characters, never through the middle of one. */
function clipped(text: string, max: number): string {
  return text.length <= max ? text : text.slice(0, max).replace(/[\u{D800}-\u{DBFF}]$/u, '');
}

/** The person's own words in a reply's plain text. */
export function ownWords(message: string): OwnWords {
  const lines = readLines(readableText(clipped(message, REPLY_READ_LIMIT)));
  const own = tidy(withoutQuotes(lines.slice(0, historyStart(lines))));
  if (HAS_CONTENT.test(own)) return { text: clipped(own, REPLY_KEEP_LIMIT), whole: false };
  const all = tidy(lines);
  if (!HAS_CONTENT.test(all)) return { text: '', whole: false };
  return { text: clipped(all, REPLY_KEEP_LIMIT), whole: true };
}
