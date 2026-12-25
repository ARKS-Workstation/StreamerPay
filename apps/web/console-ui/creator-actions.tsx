'use client';

import { letterText } from '@sp/domain/answers';
import { Button, Checkbox, SelectField, TextArea, TextField } from '@sp/ui/components';
import { useId, useState, type ReactNode } from 'react';

import { filledNotice, WORDS_MAX, WORDS_MISSING, type NoticeView } from '../chrome/notice-words';
import type { ActionView, PageActionView, SignInNotices } from '../lib/creator-actions';
import { reportedHandle } from '../lib/reported-handle';
import styles from './console.module.css';
import own from './creators.module.css';
import { FormDialog } from './form-dialog';
import queue from './queue.module.css';
import { Said } from './said';

/**
 * What a founder changes about a creator's account (plan 14.2): a button for each change that can
 * be made now, and the dialog behind it, which says what happens, asks what it needs, and shows
 * what the creator will read, word for word, before anything is sent.
 */

const pathOf = (creatorId: string, change: string) =>
  `/console/api/creators/${creatorId}/${change}`;

/** A notice before it goes out. */
export function TheyRead({
  notice,
  words = '',
  missing = null,
  title = 'What they read',
}: {
  notice: NoticeView;
  /** What the founder has typed so far. */
  words?: string;
  /** What stands in its place while it is needed and not there. */
  missing?: string | null;
  title?: string;
}) {
  const id = useId();
  return (
    <div className={own.notice}>
      <h3 id={id} className="t-label">
        {title}
      </h3>
      <div
        className={`t-body-sm ${queue.outgoing}`}
        role="region"
        aria-labelledby={id}
        tabIndex={0}
        dir="auto"
        data-notice=""
      >
        <p className={own.subject}>{filledNotice(notice.subject, words, missing)}</p>
        {filledNotice(notice.body, words, missing)}
      </div>
    </div>
  );
}

interface DialogProps {
  creatorId: string;
  onClose: () => void;
  /** With what was done, in words; the page is read again meanwhile. */
  onDone: (done: string) => void;
}

/** The dialog of any change that `accountActions` describes. */
function ActionDialog({
  creatorId,
  action,
  onClose,
  onDone,
}: DialogProps & { action: ActionView }) {
  const { choice, words, reason } = action;
  const [picked, setPicked] = useState('');
  const [typed, setTyped] = useState('');
  const [kept, setKept] = useState(false);
  const option = choice?.options.find(({ value }) => value === picked);
  const notice = choice ? option?.notice : action.notice;
  const written = letterText(typed);
  const keptBack = kept && words?.withheld ? words.withheld : null;
  return (
    <FormDialog
      title={action.title}
      description={action.says}
      submitLabel={action.label}
      destructive={action.destructive}
      fields={['choice', 'words']}
      read={() => {
        const errors = {
          ...(choice && !option ? { choice: 'Pick one.' } : {}),
          ...(words && !words.optional && !written ? { words: 'Write it down first.' } : {}),
        };
        if (Object.keys(errors).length > 0) return { errors };
        return {
          path: pathOf(creatorId, action.change),
          body: {
            ...action.body,
            ...(choice ? { [choice.field]: picked } : {}),
            ...(words ? { [words.field]: written || null } : {}),
            ...(words?.withheld ? { withheld: kept } : {}),
          },
        };
      }}
      about={{}}
      reason={reason}
      preview={
        notice ? (
          <TheyRead
            notice={notice}
            words={keptBack ?? written}
            missing={words?.optional ? null : WORDS_MISSING}
          />
        ) : null
      }
      onClose={onClose}
      onDone={() => onDone(action.done)}
    >
      {(errors) => (
        <>
          {choice ? (
            <SelectField
              label={choice.label}
              name="choice"
              value={picked}
              options={[{ value: '', label: 'Pick one' }, ...choice.options]}
              onChange={(event) => setPicked(event.target.value)}
              {...(option?.says ? { help: option.says } : {})}
              {...errors.choice}
            />
          ) : null}
          {words ? (
            <TextArea
              label={words.label}
              name="words"
              value={typed}
              rows={4}
              maxLength={WORDS_MAX}
              help={keptBack ? 'It stays on the case. Only founders read it.' : words.help}
              onChange={(event) => setTyped(event.target.value)}
              {...errors.words}
            />
          ) : null}
          {words?.withheld ? (
            <Checkbox
              label="Keep the details back"
              note="Only if the law forbids us to tell them, or if it would help somebody get around our checks (Creator Terms 27.8)."
              checked={kept}
              onChange={(event) => setKept(event.target.checked)}
            />
          ) : null}
        </>
      )}
    </FormDialog>
  );
}

const PROOF =
  'How you know that it is them. It goes in the audit log for good, so leave out names and addresses.';

/** Another address for their account, or no more sign-in with the accounts they had (4.8). */
function SignInDialog({
  creatorId,
  hasAccounts,
  notices,
  onClose,
  onDone,
}: DialogProps & { hasAccounts: boolean; notices: SignInNotices }) {
  const [address, setAddress] = useState('');
  const [forget, setForget] = useState(false);
  const typed = address.trim() !== '';
  return (
    <FormDialog
      title="Change how they sign in"
      description="Only once they have proved that the account is theirs (Creator Terms 4.8). They are signed out everywhere. Then they sign in with a Twitch or Google account that has the account’s address."
      submitLabel="Change it"
      destructive
      fields={['email']}
      read={() =>
        typed || forget
          ? {
              path: pathOf(creatorId, 'change-sign-in'),
              body: { email: typed ? address.trim() : null, forget },
            }
          : {
              errors: {
                email: hasAccounts
                  ? 'Type the new address, or tick the box below.'
                  : 'Type the new address.',
              },
            }
      }
      about={{ bad_email: 'email', address_taken: 'email', no_change: 'email' }}
      reason={PROOF}
      preview={
        typed || forget ? (
          <TheyRead notice={notices[typed ? (forget ? 'both' : 'address') : 'accounts']} />
        ) : null
      }
      onClose={onClose}
      onDone={() => onDone('It is changed, and they are signed out on every device.')}
    >
      {({ email }) => (
        <>
          <TextField
            label="New email address"
            name="email"
            type="email"
            autoComplete="off"
            maxLength={320}
            value={address}
            onChange={(event) => setAddress(event.target.value)}
            help={
              hasAccounts
                ? 'Leave it empty to keep the one on the account.'
                : 'Our notice goes to this address.'
            }
            {...email}
          />
          {hasAccounts ? (
            <Checkbox
              label="Take their Twitch and Google accounts off"
              note="For somebody who lost these accounts, or had them stolen."
              checked={forget}
              onChange={(event) => setForget(event.target.checked)}
            />
          ) : null}
        </>
      )}
    </FormDialog>
  );
}

/** The dialog of a change that names another creator: it says the change again with their page. */
function PageDialog({
  creatorId,
  action,
  onClose,
  onDone,
}: DialogProps & { action: PageActionView }) {
  const [typed, setTyped] = useState('');
  const handle = reportedHandle(typed);
  return (
    <FormDialog
      title={action.title}
      description={action.says}
      submitLabel={action.label}
      destructive
      fields={['page']}
      read={() =>
        handle
          ? { path: pathOf(creatorId, action.change), body: { ...action.body, page: handle } }
          : { errors: { page: 'Type the address of their page, or the name at its end.' } }
      }
      about={Object.fromEntries(action.about.map((code) => [code, 'page' as const]))}
      reason={action.reason}
      preview={
        handle ? (
          <>
            <p className="t-body" data-restates="">
              {filledNotice(action.restates, handle, null)}
            </p>
            {action.notices.map(({ title, notice }) => (
              <TheyRead key={title} title={title} notice={notice} words={handle} />
            ))}
          </>
        ) : null
      }
      onClose={onClose}
      onDone={() => onDone(action.done)}
    >
      {({ page }) => (
        <TextField
          label={action.asks}
          name="page"
          autoComplete="off"
          maxLength={200}
          value={typed}
          onChange={(event) => setTyped(event.target.value)}
          help="Its address, or the name at its end."
          {...page}
        />
      )}
    </FormDialog>
  );
}

/** A button, and the dialog behind it. */
interface Offer {
  key: string;
  label: string;
  show: (props: DialogProps) => ReactNode;
}

/** The buttons, one dialog at a time, and what was done last. It says that when none is left, too. */
function Offers({ creatorId, offers }: { creatorId: string; offers: readonly Offer[] }) {
  const [open, setOpen] = useState<Offer | null>(null);
  const [done, setDone] = useState('');
  return (
    <>
      {offers.length > 0 ? (
        <div className={styles.buttonRow}>
          {offers.map((offer) => (
            <Button
              key={offer.key}
              onClick={() => {
                setDone('');
                setOpen(offer);
              }}
            >
              {offer.label}
            </Button>
          ))}
        </div>
      ) : null}
      <Said text={done} after={offers} />
      {open?.show({ creatorId, onClose: () => setOpen(null), onDone: setDone })}
    </>
  );
}

const offerOf = (action: ActionView): Offer => ({
  key: [action.change, ...Object.values(action.body)].join(' '),
  label: action.label,
  show: (props) => <ActionDialog {...props} action={action} />,
});

const pageOffer = (action: PageActionView): Offer => ({
  key: [action.change, ...Object.values(action.body)].join(' '),
  label: action.label,
  show: (props) => <PageDialog {...props} action={action} />,
});

/** A button for each of these changes. */
export function ActionButtons({
  creatorId,
  actions,
}: {
  creatorId: string;
  actions: readonly ActionView[];
}) {
  return <Offers creatorId={creatorId} offers={actions.map(offerOf)} />;
}

/** Help for somebody who cannot get at their account, or has two (Creator Terms 3.8, 4.8, 4.10). */
export function SignInActions({
  creatorId,
  actions,
  hasAccounts,
  notices,
  second,
}: {
  creatorId: string;
  actions: readonly ActionView[];
  /** They have signed in with Twitch or Google, so these can be taken off. */
  hasAccounts: boolean;
  notices: SignInNotices;
  /** Closes a second account of theirs. */
  second: PageActionView;
}) {
  return (
    <Offers
      creatorId={creatorId}
      offers={[
        ...actions.map(offerOf),
        {
          key: 'change',
          label: 'Change how they sign in',
          show: (props) => <SignInDialog {...props} hasAccounts={hasAccounts} notices={notices} />,
        },
        pageOffer(second),
      ]}
    />
  );
}

/** Puts right who invited them, and whose their codes are (Creator Terms 6.7, 36.10, 36.24). */
export function CorrectionActions({
  creatorId,
  inviter,
  onePerson,
  codes,
}: {
  creatorId: string;
  inviter: PageActionView | null;
  onePerson: ActionView | null;
  codes: readonly PageActionView[];
}) {
  return (
    <Offers
      creatorId={creatorId}
      offers={[
        ...(inviter ? [pageOffer(inviter)] : []),
        ...(onePerson ? [offerOf(onePerson)] : []),
        ...codes.map(pageOffer),
      ]}
    />
  );
}
