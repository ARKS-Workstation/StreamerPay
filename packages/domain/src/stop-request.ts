import { POLITE_ELSEWHERE, STOP_ELSEWHERE } from './stop-request-languages';

/**
 * The keyword pre-filter (plan 11.3 step 2, AT-43): whether a reply asks us to stop writing. It
 * runs as the reply is stored, before and independent of any model call, so whoever writes "stop"
 * is never emailed again, whatever else is down.
 *
 * It looks for the request, not for the word: "unsubscribe", "stop" and "remove me" in the ways
 * people write them, and what else asks the same ("don't email me again", "no more emails"). "I
 * can't stop watching", "please don't remove me" and the footer of somebody's newsletter ask
 * nothing. In doubt it says yes: a wrong yes costs an email we do not send, a wrong no is one that
 * nobody may send. A reply that says more than the request is read on (`only`), so a wrong yes
 * comes before a founder.
 */
export interface StopReading {
  subject: string;
  /** Their own words, without the history (`ownWords`). */
  text: string;
  /** The text is the whole message, so our own email is in it. */
  whole: boolean;
  /** A program sent it, by its headers. */
  automatic: boolean;
}

export interface StopRequest {
  /** They say nothing else, so there is nothing more to read. */
  only: boolean;
}

// ---------------------------------------------------------------------------------------------
// The text as short clauses of plain words
// ---------------------------------------------------------------------------------------------

/** Stands for the link of the words before it, as in a newsletter's footer. */
const FOOTER_LINK = '§';
/** Stands for an email address. */
const ADDRESS = '¤';

/** Letters drawn like a Latin one, and those people type without their stroke. */
// prettier-ignore
const PLAIN_LETTERS: Readonly<Record<string, string>> = {
  а: 'a', в: 'b', е: 'e', к: 'k', м: 'm', н: 'h', о: 'o', р: 'p', с: 'c', т: 't', у: 'y', х: 'x',
  і: 'i', ј: 'j', ѕ: 's', α: 'a', ε: 'e', ι: 'i', κ: 'k', ν: 'v', ο: 'o', ρ: 'p', τ: 't', υ: 'u',
  χ: 'x', ı: 'i', ł: 'l', ø: 'o', đ: 'd', ß: 'ss', æ: 'ae', œ: 'oe',
};
const FOLDABLE = new RegExp(`[${Object.keys(PLAIN_LETTERS).join('')}]`, 'gu');

/** Lower case, no accents and no invisible characters, one alphabet, and "don't" as "dont". */
const fold = (text: string): string =>
  text
    .replace(/(?<=\p{L})['`´‘’ʼ′](?=\p{L})/gu, '')
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[\p{M}\p{Default_Ignorable_Code_Point}\u{640}]/gu, '')
    .replace(FOLDABLE, (letter) => PLAIN_LETTERS[letter] ?? letter)
    .normalize('NFC');

/** The text's clauses, each as its words with one space between them. */
function clausesOf(text: string): string[] {
  const marked = text
    .replace(/[§¤]/g, ' ')
    // `Unsubscribe <https://…>` and `Unsubscribe (https://…)`.
    .replace(/[<([]\s*(?:https?:\/\/|www\.)[^\s<>()[\]"]*\s*[>)\]]/gi, ` ${FOOTER_LINK} `)
    // Channels are what people send us, often without the `https://`: one may be called "stop_it".
    .replace(/(?:https?:\/\/|www\.|\b(?:twitch\.tv|youtube\.com)\/)[^\s<>()[\]"]*/gi, (link) =>
      /unsub|opt-?out|preferenc/i.test(link) ? ` ${FOOTER_LINK} ` : ' ',
    )
    .replace(/[^\s<>()[\]"',;:@]{1,64}@[^\s<>()[\]"',;:@]{1,255}/g, ` ${ADDRESS} `);
  return (
    fold(marked)
      // S T O P, s.t.o.p, STOOOP and a stop sign.
      .replace(/(?<![\p{L}\p{N}])\p{L}(?:[ ._-]\p{L}){2,}(?![\p{L}\p{N}])/gu, (letters) =>
        letters.replace(/[ ._-]/g, ''),
      )
      .replace(/(\p{L})\1{2,}/gu, '$1')
      .replace(/\u{1F6D1}/gu, ' stop ')
      .split(/[.!?¿¡;:,()[\]{}<>|\\/\n\t•·。、؟،؛।–—\p{Extended_Pictographic}]|(?<=\s)-+(?=\s)/u)
      .map((clause) => clause.replace(/[^\p{L}\p{N}§¤]+/gu, ' ').trim())
      .filter((clause) => clause !== '')
      .flatMap(inPieces)
  );
}

/** A clause that never ends, in pieces that overlap by more than any request takes up. */
function inPieces(clause: string): string[] {
  const words = clause.split(' ');
  if (words.length <= 90) return [clause];
  const pieces: string[] = [];
  for (let at = 0; at < words.length; at += 60) pieces.push(words.slice(at, at + 90).join(' '));
  return pieces;
}

// prettier-ignore
const SPELLINGS = new Map(Object.entries({
  dont: 'do not', dnt: 'do not', didnt: 'did not', doesnt: 'does not', wont: 'will not',
  cant: 'can not', cannot: 'can not', couldnt: 'could not', wouldnt: 'would not',
  shouldnt: 'should not', isnt: 'is not', arent: 'are not', wasnt: 'was not', havent: 'have not',
  hasnt: 'has not', im: 'i am', ive: 'i have', id: 'i would', ill: 'i will', youre: 'you are',
  u: 'you', ya: 'you', yall: 'you', ur: 'your', gonna: 'going to', wanna: 'want to',
  gotta: 'got to', anymore: 'any more', pls: 'please', plz: 'please', plss: 'please',
  plzz: 'please', pleas: 'please', pleae: 'please', plese: 'please', stopp: 'stop', stpo: 'stop',
  sotp: 'stop', sstop: 'stop', stopall: 'stop all', stopit: 'stop it', remov: 'remove',
  remve: 'remove', rmove: 'remove', reomve: 'remove', remvoe: 'remove', romove: 'remove',
  remowe: 'remove', removeme: 'remove me', mail: 'email', mails: 'email', emails: 'email', emial: 'email',
  emials: 'email', eamil: 'email', eamils: 'email', messages: 'message', msg: 'message',
  msgs: 'message', newsletters: 'newsletter', optout: 'opt out', unsub: 'unsubscribe',
  unsubs: 'unsubscribe', unsubscribeme: 'unsubscribe me', desubscribe: 'unsubscribe',
  dessubscribe: 'unsubscribe', disubscribe: 'unsubscribe',
}));

/** How many letters to add, drop or change to make one word the other. */
function edits(a: string, b: string): number {
  let above = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i += 1) {
    const row = [i];
    for (let j = 1; j <= b.length; j += 1) {
      const changed = (above[j - 1] ?? 0) + (a[i - 1] === b[j - 1] ? 0 : 1);
      row.push(Math.min(changed, (above[j] ?? 0) + 1, (row[j - 1] ?? 0) + 1));
    }
    above = row;
  }
  return above[b.length] ?? 0;
}

/** "Unsuscribe", "unsubcribe", "unsubscribed": few people spell it right in anger. */
function isUnsubscribe(word: string): boolean {
  if (word.startsWith('unsubscri')) return true;
  if (word.length < 8 || word.length > 14 || word.startsWith('re')) return false;
  const away = edits(word, 'unsubscribe');
  return away <= 2 && away < edits(word, 'subscribe');
}

/** A clause in the one spelling the English patterns are written in. */
const plainEnglish = (clause: string): string =>
  clause
    .replace(/\bun (?=s\w{0,3}cri)/g, 'un')
    .replace(/\be mail/g, 'email')
    .replace(/\bat once\b/g, 'immediately')
    .replace(/\bany time\b/g, 'anytime')
    .split(' ')
    .map((word) => SPELLINGS.get(word) ?? (isUnsubscribe(word) ? 'unsubscribe' : word))
    .join(' ');

// ---------------------------------------------------------------------------------------------
// The request in English
// ---------------------------------------------------------------------------------------------

/** What we send, and what sending it is called. */
const MAIL =
  '(?:email|message|spam|newsletter|communications?|notifications?|mailings?|letters?|ads|adverts?|advertising|marketing|promotions?|offers|solicitations?|correspondence)';
const WRITING =
  '(?:emailing|mailing|sending|contacting|messaging|writing|spamming|bothering|harassing|pestering|annoying|disturbing|bugging|soliciting|pinging|reaching out)';
const WRITE = '(?:email|contact|message|write|bother|disturb|spam|harass|pester|solicit)';

const MY_ADDRESS =
  '(?:my|our|this|that)(?: (?:email|personal|contact|work|whole)){0,3} (?:email|address|addresses|inbox|name|contacts?|details|info|information|numbers?|data|records?|entry|profile|registration|sign ?up|submission)';
const ME = `(?:me|us|myself|${ADDRESS}|${MY_ADDRESS})`;
/** "Us" before a noun is the country: "exclude US streamers", "withdraw US dollars". */
const US = 'us(?= (?:from|off|please|now|immediately|and|asap|completely|entirely)(?![^ ])|$)';
const LIST =
  '(?:(?:your|the|this|that|any|all|every|email|emailing|mailing|contact|marketing|distribution) ){1,4}(?:lists?|database|newsletter|mailings?|records)';
/** Small words between a request and what it is about: "all of these", "me any more". */
const SMALL =
  '(?:(?:all|any|the|these|this|those|that|them|it|your|such|a|more|any more|further|future|other|another|of|with|to|from|me|us|out|and|please|sending) ){0,5}';

/** "Stop" in another sense: stop by, stop motion, stop at five, stop and say hi, stop playing. */
const NOT_ANOTHER_STOP =
  '(?! (?:by|over|off|around|round|motion|sign|light|lights|button|loss|watch|gap|frames?|short|at|in|anytime|playing|playin|joking|kidding|for (?:a|an|some|one|lunch|dinner|coffee)|me (?:if|when|before|any)|and (?:say|look|think|chat|watch|stare|play|talk|listen|ask|wonder|consider|read|smell|check|start))(?![^ ]))';

interface Request {
  says: RegExp;
  /** It names them or their address, so it counts among words that are not theirs too. */
  direct?: boolean;
  /** A "not" before it is part of it or a complaint about us, and never turns it around. */
  stands?: boolean;
  /** What stands before it, when it is no request. */
  notAfter?: RegExp;
  /** What stands after it, when it is no request. */
  notBefore?: RegExp;
}

/** Any of these, as whole words. */
const says = (...sources: string[]): RegExp =>
  new RegExp(`(?<![^ ])(?:${sources.join('|')})(?![^ ])`, 'u');
/** The words up to here end in any of these. */
const endsIn = (...sources: string[]): RegExp =>
  new RegExp(`(?<![^ ])(?:${sources.join('|')}) $`, 'u');
/** The words from here on start with any of these. */
const goesOn = (...sources: string[]): RegExp =>
  new RegExp(`^ (?:${sources.join('|')})(?![^ ])`, 'u');

/** Somebody else does it, or they do: "you never contacted me", "why don't you email me". */
const SOMEBODY =
  '(?:(?<!(?:told|asked|telling|asking|tell|ask|beg|begging|warned|warn) )you|i|we|they|he|she|it|who|which|people|why|when|if|because|since)(?: (?:just|really|still|usually|also|often|always|guys|people|did|do|have|will|would)){0,3}';
/** Other people's subscribers, viewers and chats. */
const THEIR_PEOPLE =
  '(?<!your )(?:people|viewers|they|subs|subscribers|followers|fans|friends|audience|chat|mods|half|many|some|everyone)(?: (?:will|would|might|may|could|just|then|always|often|to|that|who|even|started|start|of|them|him|her|never|can|not)){0,4}';
/** For a while or somewhere else only: "don't email me until Monday", "… on Twitch". */
const NOT_FOR_GOOD = goesOn(
  '(?:\\S+ ){0,3}(?:yet|until|till|before|unless|while|during|by (?:phone|text|sms))',
  '(?:\\S+ ){0,2}on (?:twitch|discord|twitter|x|instagram|insta|youtube|whatsapp|telegram|facebook|steam|linkedin|(?:my )?phone)',
  'off',
);
/** How free they would be: "can I opt out any time?" */
const SOME_DAY =
  '(?:\\S+ ){0,4}(?:anytime|at any (?:time|point|moment)|later|whenever|afterwards|if i)';

const REQUESTS: readonly Request[] = [
  // "unsubscribe me", "please unsubscribe my email", "unsubscribe maya@example.com"
  { says: says(`unsubscribe (?:please )?${ME}`), direct: true },
  // "unsubscribe", "how do I unsubscribe?", "your unsubscribe link is broken"
  {
    says: says('unsubscribe'),
    notAfter: new RegExp(
      `(?<![^ ])(?:${THEIR_PEOPLE}|accidentally|mistakenly|by accident|by mistake|you (?:can|may)(?: also| always| easily)?) $|^(?:please )?(?:click|tap|press|follow|visit|use|go) `,
      'u',
    ),
    notBefore: goesOn(
      `(?:\\S+ ){0,4}${FOOTER_LINK}`,
      '(?:from )?(?:my|our|his|her|their|a|the) (?:channel|stream|twitch|youtube|patreon|discord|kick)',
      '(?:\\S+ ){0,2}by (?:accident|mistake|error)',
      SOME_DAY,
    ),
  },
  // "opt out", "opt me out", "I'd like to opt out of these emails"
  {
    says: says('opt(?:ed|ing)? (?:me |us |my email )?out'),
    notAfter: endsIn('you (?:can|may)(?: also| always)?'),
    notBefore: goesOn(
      'of (?!(?:this|these|those|your|all|any|everything|future|further|receiving|getting|it|email|mailing|marketing|message)(?![^ ])).*',
      SOME_DAY,
    ),
  },
  // "remove me", "please delete my email address", "erase all my data", "take me off"
  {
    says: says(
      `(?:remove|delete|erase|purge|wipe|deregister|unregister|unlist|blacklist) (?:all (?:of )?|any )?(?:me|${US}|myself|${ADDRESS}|${MY_ADDRESS}|my account)`,
      'exclude me',
      `(?:take|get|keep|leave|pull|drop|cross|scratch|strike) ${ME} (?:off|of ${LIST})`,
      `(?:drop|cross|scratch|strike) ${ME} from`,
      '(?:cancel|close) my (?:account|subscription|registration|sign ?up|membership)',
      `get rid of ${MY_ADDRESS}`,
      '(?:do not|never) (?:add|include|subscribe) me',
    ),
    direct: true,
    notAfter: endsIn('(?:why|how come) (?:did|do|would|are|will|have) you(?: just)?'),
  },
  // "remove our company from your list", "I want off this list", "how do I get out of this list"
  {
    says: says(
      `(?:remove|delete|erase|removed|deleted|removal|get|take|taken) (?:\\S+ ){0,6}(?:from|off|out of) ${LIST}`,
      `(?:remove|delete) ${LIST.replace('{1,4}', '{0,4}')}`,
      `(?:remove|delete) from ${LIST.replace('{1,4}', '{0,4}')}`,
      `off (?:of )?${LIST}`,
      '(?:request|requesting|want|demand|demanding) (?:my |the |a |immediate ){0,2}removal',
      '(?:i|we) want out',
      'cancel (?:this|the|your|all) (?:subscriptions?|newsletter|email|mailings?)',
    ),
    notAfter: endsIn(
      '(?:was|were|got|been|am|are|is|have|has|had|why did you)(?: (?:just|already|not|never)){0,2}',
    ),
  },
  // "wrong address, please remove"
  {
    says: says(
      '(?<![^])(?:please|kindly|and|so) (?:remove|delete)(?: (?:asap|immediately|now|thanks|thank you))*$',
    ),
  },
  // "I want to be removed", "can I be taken off", "I want my address deleted"
  {
    says: says(
      `(?:(?:want|like|wish|need|ask|asking|asked|request|requesting|requested|prefer|demand) to|(?:can|could|may|please) (?:i|we)|please|(?:want|like|need|have|get) ${ME}|${MY_ADDRESS} (?:should|must|needs to|has to)) (?:please )?(?:be |get )?(?:permanently |completely |immediately )?(?:removed|deleted|erased|unregistered|taken off)`,
    ),
  },
  // "stop emailing me", "stop sending these to maya@example.com", "quit spamming us"
  {
    says: says(`(?:stop|quit|cease|discontinue) ${SMALL}${WRITING}(?: to)? ${SMALL}${ME}`),
    direct: true,
    notAfter: endsIn(THEIR_PEOPLE),
  },
  // "stop with the emails", "stop sending these", "discontinue all marketing", "stop spamming"
  {
    says: says(
      `(?:stop|quit|cease|discontinue|halt) ${SMALL}(?:${MAIL}|contact)`,
      `(?:stop|quit|cease|discontinue) ${SMALL}(?:${WRITING}|receiving|getting)(?: to)?(?: ${SMALL}(?:${MAIL}|these|this|those|them|it|here|stuff|things|anything|everything|people|any more|immediately|now|please)(?![^ ])|$)`,
      `refrain from ${SMALL}(?:${WRITING}|${MAIL}|contact)`,
    ),
    // "I can't stop sending this to people" says how much they like it.
    notAfter: endsIn(
      THEIR_PEOPLE,
      '(?:i|we)(?: (?:just|really|still|simply))? (?:can|could) not(?: ever)?',
    ),
  },
  // "I can't stop these emails", "unable to stop receiving your messages"
  {
    says: says(
      `(?:(?:can|could) not|unable to|not able to|impossible to) stop ${SMALL}(?:(?:receiving|getting) ${SMALL})?(?:${MAIL}|(?:receiving|getting) (?:these|this|them|those|it))`,
    ),
    stands: true,
  },
  // "I want this to stop", "I have told you three times to stop", "when will these emails stop"
  {
    says: says(
      `(?:want|need|like|wish|request|requesting|demand|demanding|expect) (?:(?:you|it|this|that|these|those|them|all|the|your|email|message|spam|really|immediately|now|for|everything) ){1,5}to (?:please |just |really |immediately )?stop${NOT_ANOTHER_STOP}`,
      `(?:ask|asked|asking|told|tell|telling|beg|begging|urge|order|ordered) (?:you|them|your \\S+)(?: \\S+){0,4} to (?:please |just |really |immediately )?stop${NOT_ANOTHER_STOP}`,
      'when will (?:you|these|this|the)(?: email| message| spam)? (?:ever |finally )?stop$',
    ),
  },
  // "this has to stop", "these emails must stop now", "make it stop"
  {
    says: says(
      `(?:you|this|it|these|they|email|message|spam) (?:really |seriously |just |all )?(?:must|should|better|(?:need|needs|have|has|got) to) (?:please |just |really |all )?stop(?: (?:now|immediately|please|it|this|asap|today|already|right))*$`,
      'make (?:it|this|these|them|that|you|the (?:email|spam|message)) stop',
    ),
  },
  // "I said stop", "replying STOP"
  {
    says: says(
      `(?:said|saying|reply|replying|replied|type|typing|typed|texted|wrote|sent|sending|answering|answered) (?:the word |the )?(?:stop|unsubscribe)${NOT_ANOTHER_STOP}`,
    ),
  },
  // "why can't you stop", "won't you just stop"
  {
    says: says(
      `(?:can|will|could|would|do|did) not you (?:just |please |ever )?stop${NOT_ANOTHER_STOP}`,
    ),
    stands: true,
  },
  // "please don't contact me", "never email me again", "I asked you not to write to us"
  {
    says: says(
      `(?:do not|never|not to) (?:(?:ever|you|please|dare|again|even) ){0,3}(?:${WRITE}(?: to)?|reach out to|send ${SMALL}(?:email|message) to)(?: (?:${ME}|again|any more|here)(?![^ ])|$)`,
    ),
    direct: true,
    stands: true,
    notAfter: endsIn(SOMEBODY),
    notBefore: NOT_FOR_GOOD,
  },
  // "don't send me any more emails", "do not send this again"
  {
    says: says(
      `(?:do not|never|not to|no longer) (?:(?:ever|you|please|again) ){0,3}send ${SMALL}(?:${MAIL}|stuff|anything|again|any more|more)`,
      '(?:do not|never) (?:(?:ever|you|please|again) ){0,3}send (?:me |us )?(?:this|these|it)(?: to (?:me|us))?$',
    ),
    direct: true,
    stands: true,
    notAfter: endsIn(SOMEBODY),
    notBefore: NOT_FOR_GOOD,
  },
  // "no more emails", "enough with the spam", "no emails please"
  {
    says: says(
      `no more (?:of )?(?:(?:these|this|those|your|such|any|further|marketing) ){0,3}${MAIL}`,
      'enough (?:with|of) (?:(?:the|these|your|this) ){0,2}(?:email|spam|message)',
      '(?<![^])(?:please )?no (?:email|message)(?: please| thanks| thank you)?$',
    ),
    stands: true,
    notAfter: endsIn(
      '(?:got|get|gets|getting|received|receive|had|have|was|were|is|are|been|see|seen|why|sad|sorry)',
    ),
  },
  // "I don't want these emails", "no longer wish to receive mail", "rather not hear from you"
  {
    says: says(
      `(?:do not|did not|no longer|never|not) (?:(?:really|ever|also|even|actually|currently|again) ){0,2}(?:want|wish|need|consent|agree|like to|care for|interested in)(?: to| for)?(?: (?:receive|receiving|get|getting|have|having|hear|hearing|see|seeing|read|reading|be))? (?:(?:on|by|marketing|promotional|unsolicited|commercial|unwanted) |${SMALL}){1,3}(?:${MAIL}|contacted|emailed|messaged|contact|from you|(?:your|this|the|any)(?: \\S+){0,2} lists?)`,
      `(?:rather not|prefer not to) (?:receive|get|hear|be) ${SMALL}(?:${MAIL}|contacted|emailed|messaged|from you|on ${LIST})`,
      '(?:do not|no longer|never) (?:want|need|wish)(?: to)?(?: (?:receive|get|see|read))? (?:these|this|them)(?: any more)?$',
      '(?:do not|no longer|never) (?:want|wish)(?: to)? (?:hear|receive anything|get anything)(?: from (?:you|your \\S+))?(?: again| any more)?$',
    ),
    stands: true,
    notAfter: endsIn('(?:not that i|not because i|if you|why)'),
    notBefore: NOT_FOR_GOOD,
  },
  // "leave me alone", "lose my number"
  {
    says: says(
      '(?:leave (?:me|us) (?:alone|be|in peace)|lose my (?:email|number|address|contact))',
    ),
  },
  // as lawyers and the GDPR say it
  {
    says: says(
      'cease (?:all|any|contact|this|these|immediately)',
      'desist',
      '(?:withdraw|withdrawing|revoke|revoking) (?:my|our|any|all)(?: \\S+){0,2} consent',
      'object to (?:(?:the|any|your|further|all) ){0,2}(?:processing|direct marketing|marketing|use of my)',
      'right to (?:be forgotten|erasure|object)',
    ),
  },
];

/** "Please", "ok so", "Hi Maya": what may stand before a "stop" that is an order. */
const OPENING =
  '(?:(?:hi|hey|hello|hej|yo|dear) \\S+ )?(?:(?:please|just|now|ok|okay|so|and|then|but|also|again|seriously|kindly|guys|dude|bro|man|hey|hi|hello|yo|omg|no|nope|yes|lol|well|really|immediately|thanks|thank you|for the love of god|i said|i say|i repeat|once more|last time|can you|could you|would you|will you|you|need to|must|should|have to|has to|got to|have got to|had better|better|i want you to|i need you to|i would like you to|i ask you to|i am asking you to|i beg you to|i told you to|i asked you to|i have asked you to) ){0,8}';
const ORDER = new RegExp(`^${OPENING}stop(?![^ ])${NOT_ANOTHER_STOP}`, 'u');

/** "Please don't remove me", "I never meant to unsubscribe", but not "I can't unsubscribe". */
const TURNED = endsIn(
  '(?:(?<!(?:can|could) )not|never|no need|no reason|without|hate|hated|afraid|scared|worried|sad|instead of)(?: (?:want|wanted|wish|mean|meant|like|ask|asked|asking|need|needed|going|have|had|trying|try|plan|planning|intend|you|me|to|be|ever|please|yet|of|by|being|think|say|saying|said|that|i|should|would|just|really|actually|even|let|them|get|getting|accidentally|about|for|us|it|is|necessary)){0,6}',
);
/** "You still didn't remove me", "if you won't stop": a "not" about us asks all the more. */
const ABOUT_US = endsIn(
  '(?:why|you|they|it|link|button|page|site|still|nobody|no one)(?: (?:still|just|really|ever|also|even|guys|people))?(?: (?:do|did|does|will|would|can|could|have|has))? (?:not|never)(?: (?:you|just|even|ever|actually|really|please|already)){0,3}',
  '(?:can|could|will|would|do|did) not you(?: (?:just|even|ever|actually|really|please|already)){0,3}',
);
/** "I hope you won't remove me", "make sure you don't stop". */
const HOPED =
  /(?<![^ ])(?:hope|hopefully|hoping|promise|sure|beg|glad|happy|thanks|thank)(?![^ ])/u;
/** A footer speaks to its reader: "if you no longer wish to receive", "if you want to opt out". */
const TO_A_READER = endsIn(
  '(?:if|should) you(?: (?:no longer|ever|would|do not|also))* (?:prefer|wish|want|like|need)(?: (?:not|to|be|receive|receiving))*',
);

function turnedAround(before: string): boolean {
  return TURNED.test(before) && (!ABOUT_US.test(before) || HOPED.test(before));
}

/** What the clause says besides `request`, or null when it does not make it. */
function besides(request: Request, clause: string): string | null {
  for (let from = 0; ;) {
    const match = request.says.exec(clause.slice(from));
    if (!match) return null;
    const before = clause.slice(0, from + match.index);
    from += match.index + match[0].length;
    const after = clause.slice(from);
    if (
      !request.notAfter?.test(before) &&
      !request.notBefore?.test(after) &&
      !TO_A_READER.test(before) &&
      (request.stands || !turnedAround(before))
    ) {
      return before + after;
    }
  }
}

/** Words that add nothing to a request: "please", "hi", "from your list", "thanks", "asap". */
// prettier-ignore
const FILLER = new Set(`
  a again all already am an and any anything are as asap be been best bro but can cheers could day
  dear do dude email emailing everyone everything folks for forever from further future get good
  greetings guys
  hallo have hello here hej hey hi hola how i immediately in is it just kind kindly last like link
  list lists lol madam mailing mailings man many may me message more mr mrs ms my myself name need newsletter
  nice no nope now of off ok okay omg on once or our page permanently please regards right said say
  sender seriously sincerely sir so sorry spam subject team thank thanks that the them then there
  these they thing this those time to too try ty thx u us very want warm was we well were what where
  will with would yes you your button completely entirely today address account contact
  re aw sv antw ${ADDRESS}
`.trim().split(/\s+/));
/** What a phone or a mail app signs with. */
const SIGNED = /(?<![^ ])(?:sent (?:from|via|with) my \S+(?: \S+)?|get outlook for \S+)(?![^ ])/u;
const beyondFiller = (words: string): number =>
  words
    .replace(SIGNED, '')
    .split(' ')
    .filter((word) => word !== '' && !FILLER.has(word)).length;

const isKeyword = (word: string): boolean => word === 'stop' || word === 'unsubscribe';
/** Nothing but the word itself and filler: "ok stop", "please, just stop it now". */
function isBare(clause: string): boolean {
  const words = clause.split(' ');
  return words.some(isKeyword) && words.every((word) => isKeyword(word) || FILLER.has(word));
}
/** Ask it only as the whole message: "cancel", "remove". */
const ALONE =
  /^(?:remove|delete|cancel|quit|end|enough|exit|leave|cease|discontinue|no more|go away)$/;

// ---------------------------------------------------------------------------------------------
// The request in other languages
// ---------------------------------------------------------------------------------------------

const pattern = (source: string): string => fold(source).replace(/\((?!\?)/g, '(?:');
const LANGUAGES = Object.values(STOP_ELSEWHERE).map((language) => {
  const edge = language.unspaced ? ['', ''] : ['(?<![^ ])', '(?![^ ])'];
  return {
    says: new RegExp(`${edge[0]}(?:${language.phrases.map(pattern).join('|')})${edge[1]}`, 'u'),
    alone: new Set(language.alone?.map(fold)),
    notAfter: language.not ? new RegExp(`${edge[0]}(?:${pattern(language.not)})$`, 'u') : null,
    notBefore: language.notBefore ? new RegExp(`^(?:${pattern(language.notBefore)})`, 'u') : null,
  };
});
const POLITE = new RegExp(`(?<![^ ])(?:${POLITE_ELSEWHERE.map(fold).join('|')})(?![^ ])`, 'gu');

/** What the clause says besides a request in another language, or null when it makes none. */
function besidesElsewhere(clause: string): string | null {
  for (const language of LANGUAGES) {
    const match = language.says.exec(clause);
    if (!match) continue;
    const before = clause.slice(0, match.index);
    const after = clause.slice(match.index + match[0].length);
    if (language.notAfter?.test(before) || language.notBefore?.test(after)) continue;
    if (after.startsWith(` ${FOOTER_LINK}`)) continue;
    return `${before} ${after}`.replace(POLITE, ' ').trim();
  }
  return null;
}

// ---------------------------------------------------------------------------------------------
// The whole reply
// ---------------------------------------------------------------------------------------------

/** What asks for a person's eyes even in a short request: their data, the law, a broken link. */
const READ_ON =
  /(?<![^ ])(?:data|information|details|records?|account|gdpr|privacy|consent|erasure|forgotten|law|legal|illegal|lawyer|attorney|solicitor|court|sue|police|desist|report|reported|authority|money|pay|paid|owe|refund|press|journalist|reporter|broken|error|works?|working)(?![^ ])/u;

/** "To unsubscribe from this list, click here": instructions, in this clause and the next. */
const isInstruction = (clause: string, next: string): boolean =>
  /^(?:to|if you(?: (?:no longer|ever|would|do not|also))* (?:prefer|wish|want|like|need)) .*(?:unsubscribe|opt out|stop|removed?)(?![^ ])/u.test(
    clause,
  ) &&
  !/(?<![^ ])(?:i|my)(?![^ ])/u.test(clause) &&
  /(?<![^ ])(?:click|tap|send|reply|visit|follow|use|go to|press|log in|§|¤)(?![^ ])/u.test(
    `${clause} ${next}`,
  );
/** The end of our own emails, when the link was lost on the way. */
const OUR_FOOTER = 'unsubscribe from these email';

/**
 * What counts depends on whose words they are: any request among a person's own, the word itself
 * or one that names them in a subject line, and only one that names them where others speak too.
 */
type Counts = 'any' | 'the word' | 'by name';

const GREETING =
  /^(?:hi|hey|hello|hallo|hej|hola|dear|good|thanks|thank|thx|cheers|best|kind|warm|regards|sincerely|sorry)(?![^ ])/u;

interface Reading {
  asks: boolean;
  /** What else the clause holds: at most a word, what may be a name, or more. */
  besides: 'nothing' | 'a name' | 'more';
}

function readClause(clause: string, next: string, counts: Counts): Reading {
  const english = plainEnglish(clause);
  const asksWith = (rest: string): Reading => ({
    asks: true,
    besides: beyondFiller(rest) > 1 ? 'more' : 'nothing',
  });
  if (!isInstruction(english, plainEnglish(next))) {
    if (counts !== 'by name' && isBare(english)) return asksWith('');
    const order = counts === 'any' ? ORDER.exec(english) : null;
    if (order) return asksWith(english.slice(order[0].length));
    for (const request of REQUESTS) {
      if (counts !== 'any' && !request.direct) continue;
      const rest = besides(request, english);
      if (rest !== null) return asksWith(rest);
    }
    const rest = counts === 'by name' ? null : besidesElsewhere(clause);
    if (rest !== null) return asksWith(rest);
  }
  const beyond = beyondFiller(english);
  if (beyond === 0) return { asks: false, besides: 'nothing' };
  const isName = beyond <= 2 && (beyond === english.split(' ').length || GREETING.test(english));
  return { asks: false, besides: isName ? 'a name' : 'more' };
}

const readAll = (clauses: readonly string[], counts: Counts): Reading[] =>
  clauses.map((clause, i) => readClause(clause, clauses[i + 1] ?? '', counts));

/** Whether every word of the message is the request: "cancel", "sluta, tack", "退订". */
function asksAlone(clauses: readonly string[]): boolean {
  const words = clauses.join(' ');
  if (words.length > 60) return false;
  const english = plainEnglish(words)
    .split(' ')
    .filter((word) => word === 'no' || word === 'more' || !FILLER.has(word))
    .join(' ');
  if (ALONE.test(english)) return true;
  const elsewhere = words.replace(POLITE, ' ').replace(/ {2,}/g, ' ').trim();
  return LANGUAGES.some((language) => language.alone.has(elsewhere));
}

/** "Re:", in the words mail programs have for it. */
const REPLY_PREFIX = /^(?:(?:re|r|aw|sv|vs|antw|odp|ynt|res|rif|ref|fwd?|wg|vb|tr|enc)(?: \d+)?)$/;

/** Whether a reply asks us to stop writing, and says nothing else; null when it does not ask. */
export function stopRequest(reply: StopReading): StopRequest | null {
  // Below the "-- " of a signature stands what every mail of theirs says.
  const [above = '', ...below] = reply.text.split(/^[ \t>]*-- ?$/m);
  const signature = below.join('\n');
  const body = above.trim() === '' ? signature : above;
  if (reply.automatic) {
    const asks = readAll(clausesOf(reply.text), 'by name').some((reading) => reading.asks);
    return asks ? { only: false } : null;
  }

  // After "Re:" stands the subject line of our own email, unless all of it is the request.
  const line = clausesOf(reply.subject);
  const start = line.findIndex((clause) => !REPLY_PREFIX.test(clause));
  const subject = readAll(line.slice(Math.max(start, 0)), 'the word');
  const isTheirs = start === 0 || subject.every((part) => part.asks || part.besides === 'nothing');
  const theirs = isTheirs ? subject : [];

  if (reply.whole) {
    // A link on the next line still belongs to our footer's "Unsubscribe".
    const joined = reply.text.replace(/\n[ \t>]*(?=[<([]?https?:\/\/)/g, ' ');
    const asks = joined.split('\n').some((text) => {
      const clauses = clausesOf(text);
      if (clauses.length === 1 && plainEnglish(clauses[0] ?? '') === OUR_FOOTER) return false;
      const counts = clauses.length === 1 ? 'the word' : 'by name';
      return readAll(clauses, counts).some((reading) => reading.asks);
    });
    return asks || theirs.some((part) => part.asks) ? { only: false } : null;
  }

  const clauses = clausesOf(body);
  const readings = [...theirs, ...readAll(clauses, 'any')];
  const asks =
    readings.some((reading) => reading.asks) ||
    asksAlone(clauses) ||
    readAll(clausesOf(signature), 'by name').some((reading) => reading.asks);
  if (!asks) return null;
  const own = plainEnglish([...(start === 0 ? line : []), ...clauses].join(' '));
  return {
    only:
      !READ_ON.test(own) &&
      readings.every((reading) => reading.besides !== 'more') &&
      readings.filter((reading) => reading.besides === 'a name').length <= 2,
  };
}
