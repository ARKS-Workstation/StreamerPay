'use client';

import {
  accountNumberIn,
  accountNumberOf,
  BANK_KINDS,
  bicOf,
  ibanOf,
  isWholeIban,
  payeeNameOf,
  routingNumberOf,
  usAccountNumberOf,
  type BankKind,
} from '@sp/domain/bank-fields';
import { PAYOUT_DETAILS_PATH } from '@sp/domain/links';
import {
  Button,
  ButtonLink,
  focusFirstInvalid,
  SelectField,
  TextField,
  useStreamerSafe,
} from '@sp/ui/components';
import { useRouter } from 'next/navigation';
import {
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useRef,
  useState,
  type FormEvent,
} from 'react';

import styles from './new-address.module.css';
import { givePayoutDetails, type GivenDetailsOutcome } from './save-setting';

/** A country as the form offers it: `payoutCountries` on the server. */
interface Country {
  code: string;
  name: string;
  kind: BankKind;
  also: BankKind | null;
  blocked: boolean;
}

type AccountField = 'iban' | 'routingNumber' | 'usNumber' | 'bic' | 'number';
type Field = 'name' | 'country' | AccountField;

const BLOCKED = 'We can’t send payouts to this country yet.';
const BLOCKED_BANK = 'We can’t send payouts to a bank in that country yet.';

/** The fields of each kind of account (design 7.3), and what is said of one that cannot be right. */
const ACCOUNT_FIELDS: Record<
  BankKind,
  readonly {
    field: AccountField;
    /** What the server calls it. */
    sentAs: string;
    label: string;
    help: string;
    read: (typed: string) => string | null;
    wrong: string;
  }[]
> = {
  iban: [
    {
      ...{ field: 'iban', sentAs: 'iban', label: 'IBAN', read: ibanOf },
      help: 'In your bank’s app or on a statement.',
      wrong: 'That isn’t an IBAN. Check it against your bank’s app.',
    },
  ],
  us: [
    {
      ...{ field: 'routingNumber', sentAs: 'routingNumber', read: routingNumberOf },
      label: 'Routing number',
      help: '9 digits.',
      wrong: 'That isn’t a US routing number. It has 9 digits.',
    },
    {
      ...{ field: 'usNumber', sentAs: 'accountNumber', read: usAccountNumberOf },
      label: 'Account number',
      help: '4 to 17 digits.',
      wrong: 'That isn’t a US account number. It has 4 to 17 digits.',
    },
  ],
  swift: [
    {
      ...{ field: 'bic', sentAs: 'bic', label: 'SWIFT code (BIC)', read: bicOf },
      help: '8 or 11 characters. Your bank’s website has it.',
      wrong: 'That isn’t a SWIFT code. It has 8 or 11 characters.',
    },
    {
      ...{ field: 'number', sentAs: 'accountNumber', read: accountNumberOf },
      label: 'Account number',
      help: 'With the bank or branch number in front, if your bank asks for it.',
      wrong: 'That isn’t an account number.',
    },
  ],
};

const KIND_NAMES: Record<BankKind, string> = {
  iban: 'An IBAN',
  us: 'A US routing and account number',
  swift: 'A SWIFT code and an account number',
};

/** What the page itself answers, once it is asked for again. */
const PAGE_KNOWS = new Set(['signed_out', 'nothing_earned', 'email_stopped']);
/** Which field a refusal by the server is about. */
const ABOUT: Readonly<Record<string, Field | 'account'>> = {
  bad_name: 'name',
  bad_country: 'country',
  blocked_country: 'country',
  bad_account: 'account',
  blocked_account: 'account',
};

/**
 * Takes the bank account that a creator is paid to (plan 7.4, design 7.3): their legal name, their
 * country, and the account in the form that is used there, which they can change for one elsewhere.
 * Each field is checked as they leave it. Once it is sent, what happens now takes the form's place and
 * the focus. Streamer-safe mode takes all of it off the page.
 */
export function PayoutDetailsForm({
  countries,
  startIn,
  linkHours,
  holdDays,
  settingsPath,
}: {
  countries: readonly Country[];
  /**
   * The country that we have now, to start from. Not the name: whoever got into the Twitch or Google
   * account would read here who the streamer is.
   */
  startIn: string | null;
  /** How long the link works that a change needs. */
  linkHours: number;
  /** After how many days first details count without the link. */
  holdDays: number;
  /** Where they can see what we have now. */
  settingsPath: string;
}) {
  const { refresh } = useRouter();
  const safe = useStreamerSafe();
  const form = useRef<HTMLFormElement>(null);
  const message = useRef<HTMLParagraphElement>(null);
  const [typed, setTyped] = useState<Record<Field, string>>({
    ...{ name: '', country: startIn ?? '' },
    ...{ iban: '', routingNumber: '', usNumber: '', bic: '', number: '' },
  });
  const country = countries.find(({ code }) => code === typed.country);
  const [picked, setPicked] = useState<BankKind | null>(null);
  const kind = picked ?? country?.kind ?? 'iban';
  const [errors, setErrors] = useState<Partial<Record<Field | 'form', string>>>({});
  const [signInAgain, setSignInAgain] = useState(false);
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState<GivenDetailsOutcome | null>(null);
  useEffect(() => {
    if (done) message.current?.focus();
  }, [done]);
  // Typed before the page's scripts ran, as on a slow phone: in the fields, and not ours yet.
  const takeEarly = useEffectEvent(() => {
    if (!form.current) return;
    const there = new FormData(form.current);
    const early = Object.keys(typed).flatMap((name) => {
      const value = there.get(name);
      return typeof value === 'string' ? [[name, value]] : [];
    });
    setTyped({ ...typed, ...(Object.fromEntries(early) as Partial<typeof typed>) });
    const chosen = BANK_KINDS.find((one) => one === there.get('kind'));
    if (chosen && chosen !== kind) setPicked(chosen);
  });
  useLayoutEffect(() => takeEarly(), []);

  /** What is wrong with a field as it stands; undefined for nothing. */
  const problemOf = (field: Field, value: string): string | undefined => {
    if (field === 'name')
      return payeeNameOf(value) ? undefined : 'Enter the name that the account is in.';
    if (field === 'country') {
      const chosen = countries.find(({ code }) => code === value);
      if (!chosen) return 'Choose a country.';
      return chosen.blocked ? BLOCKED : undefined;
    }
    const about = ACCOUNT_FIELDS[kind].find((one) => one.field === field);
    const read = about?.read(value);
    if (!about || read === undefined) return undefined;
    if (read === null) return about.wrong;
    if (field === 'number') {
      const at = bicOf(typed.bic)?.slice(4, 6) ?? '';
      return accountNumberIn(at, read) === null
        ? 'Accounts in Mexico have a CLABE of 18 digits. Your bank’s app shows it.'
        : undefined;
    }
    // The two letters of its country, in an IBAN and in a SWIFT code.
    if (field !== 'iban' && field !== 'bic') return undefined;
    const code = field === 'iban' ? read.slice(0, 2) : read.slice(4, 6);
    const its = countries.find((one) => one.code === code);
    if (its?.blocked) return BLOCKED_BANK;
    if (!its || (field === 'iban' && !isWholeIban(read))) return about.wrong;
    if (its.kind === kind || its.also === kind) return undefined;
    // A few banks give their numbers in the form of an IBAN where the country has none.
    return `Accounts in ${its.name} are given in another way: choose “${KIND_NAMES[its.kind]}”.`;
  };
  const set = (field: Field, value: string) => {
    setTyped((all) => ({ ...all, [field]: value }));
    // Said at once when it is put right, and only as they leave the field when it is wrong.
    if (errors[field]) setErrors((all) => ({ ...all, [field]: problemOf(field, value) }));
  };
  const leave = (field: Field) => {
    if (typed[field].trim() === '') return;
    setErrors((all) => ({ ...all, [field]: problemOf(field, typed[field]) }));
  };
  const show = (found: typeof errors) => {
    setErrors(found);
    requestAnimationFrame(() => form.current && focusFirstInvalid(form.current));
  };

  const send = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (busy) return;
    // The account's fields come once there is a country, and one that is not there is not missing yet.
    const shown = country && !country.blocked ? ACCOUNT_FIELDS[kind] : [];
    const fields: Field[] = ['name', 'country', ...shown.map((one) => one.field)];
    const found = Object.fromEntries(
      fields.flatMap((field) => {
        const problem = problemOf(field, typed[field]);
        return problem ? [[field, problem]] : [];
      }),
    ) as typeof errors;
    if (Object.keys(found).length > 0) return show(found);
    setBusy(true);
    setErrors({});
    setSignInAgain(false);
    const answer = await givePayoutDetails({
      ...{ name: typed.name, country: typed.country },
      bank: {
        kind,
        ...Object.fromEntries(
          ACCOUNT_FIELDS[kind].map(({ field, sentAs }) => [sentAs, typed[field]]),
        ),
      },
    });
    setBusy(false);
    if (answer.ok) return setDone(answer.outcome);
    if (PAGE_KNOWS.has(answer.code)) refresh();
    // The page keeps this form while it is open, so the way to the sign-in is here.
    if (answer.code === 'sign_in_again') return setSignInAgain(true);
    const about = ABOUT[answer.code];
    const field = about === 'account' ? ACCOUNT_FIELDS[kind][0]?.field : about;
    show({ [field ?? 'form']: answer.message });
  };

  if (done) {
    return (
      <div className={styles.form} data-payout-details={done}>
        <p ref={message} tabIndex={-1} className="t-body">
          {done === 'first_link_sent'
            ? `Saved. We sent a link to your email address. Open it in this browser, and we use this account from then on. Without it, we do ${holdDays} days after that email.`
            : `We sent a link to your email address. Open it in this browser within ${linkHours} hours. Until then, nothing changes.`}
        </p>
        <ButtonLink href={settingsPath}>Go to Settings</ButtonLink>
      </div>
    );
  }
  if (safe.on) {
    return (
      <p className={`t-body ${styles.quiet}`} data-payout-details="hidden">
        Streamer-safe mode hides this. Turn it off to go on.
      </p>
    );
  }
  return (
    <form
      ref={form}
      method="post"
      aria-label="Payout details"
      className={styles.fields}
      data-payout-details="form"
      onSubmit={(event) => void send(event)}
      noValidate
    >
      <TextField
        label="Legal name"
        name="name"
        help="As your bank has it: your own, or your business’s."
        value={typed.name}
        autoComplete="name"
        maxLength={140}
        required
        error={errors.name}
        onChange={(event) => set('name', event.target.value)}
        onBlur={() => leave('name')}
      />
      <SelectField
        label="Country"
        name="country"
        help="Where you live, or where your business is."
        value={typed.country}
        options={[
          { value: '', label: 'Choose a country' },
          ...countries.map(({ code, name }) => ({ value: code, label: name })),
        ]}
        required
        error={errors.country ?? (country?.blocked ? BLOCKED : undefined)}
        onChange={(event) => {
          setPicked(null);
          set('country', event.target.value);
        }}
      />
      {country && !country.blocked ? (
        <>
          <SelectField
            label="Your account has"
            name="kind"
            help={
              country.also
                ? 'Change this if your bank gives you no IBAN, or your account is in another country.'
                : 'Change this if your account is in another country.'
            }
            value={kind}
            options={BANK_KINDS.map((value) => ({ value, label: KIND_NAMES[value] }))}
            onChange={(event) => setPicked(event.target.value as BankKind)}
          />
          {ACCOUNT_FIELDS[kind].map(({ field, label, help }) => (
            <TextField
              key={field}
              label={label}
              name={field}
              help={help}
              value={typed[field]}
              autoComplete="off"
              autoCapitalize="characters"
              spellCheck={false}
              maxLength={60}
              required
              error={errors[field]}
              onChange={(event) => set(field, event.target.value)}
              onBlur={() => leave(field)}
            />
          ))}
        </>
      ) : null}
      {errors.form ? (
        <p role="alert" className={`t-body-sm ${styles.problem}`}>
          {errors.form}
        </p>
      ) : null}
      {signInAgain ? (
        <p role="alert" className={`t-body-sm ${styles.problem}`} data-sign-in-again="">
          It’s a while since you signed in, and this decides where your money goes.{' '}
          <a href={PAYOUT_DETAILS_PATH}>Sign in again</a>, then enter your details once more.
        </p>
      ) : null}
      <Button type="submit" variant="primary" loading={busy}>
        Save payout details
      </Button>
    </form>
  );
}
