'use client';

import { letterText } from '@sp/domain/answers';
import { Button, Checkbox, SelectField, TextArea, TextField } from '@sp/ui/components';
import { useState } from 'react';

import { WORDS_MAX, WORDS_MISSING } from '../chrome/notice-words';
import type { LicenceAction } from '../lib/licences';
import styles from './console.module.css';
import { TheyRead } from './creator-actions';
import { FormDialog } from './form-dialog';
import { Said } from './said';

/**
 * The dialog of any decision about somebody's copy (Game Licence 14): what happens, what it needs, and
 * what they will read, word for word, before anything is sent.
 */
function LicenceDialog({
  licenceId,
  action,
  signature,
  onClose,
  onDone,
}: {
  licenceId: string;
  action: LicenceAction;
  /** The first name that this founder signed with last. */
  signature: string;
  onClose: () => void;
  onDone: () => void;
}) {
  const { choice, words } = action;
  const [picked, setPicked] = useState('');
  const [typed, setTyped] = useState('');
  const [pause, setPause] = useState(false);
  const [name, setName] = useState(signature);
  const option = choice?.options.find(({ value }) => value === picked);
  const paused = pause && option?.paused ? option.paused : null;
  const notice = paused ?? (choice ? option?.notice : action.notice);
  const written = letterText(typed);
  return (
    <FormDialog
      title={action.title}
      description={action.says}
      submitLabel={action.submit}
      destructive={action.destructive ?? false}
      fields={['choice', 'words', 'signature']}
      read={() => {
        const signed = name.trim();
        const errors = {
          ...(choice && !option ? { choice: 'Pick one.' } : {}),
          ...(words && !words.optional && !written ? { words: 'Write it down first.' } : {}),
          ...(/^\p{L}[\p{L} .'-]{0,39}$/u.test(signed)
            ? {}
            : { signature: 'Type your first name.' }),
        };
        if (Object.keys(errors).length > 0) return { errors };
        return {
          path: `/console/api/licences/${licenceId}/${action.change}`,
          body: {
            ...action.body,
            signature: signed,
            ...(choice ? { [choice.field]: picked } : {}),
            ...(choice?.field === 'breach' ? { pause: paused !== null } : {}),
            ...(words ? { words: written || null } : {}),
          },
        };
      }}
      about={{ bad_words: 'words', reasons_needed: 'words' }}
      preview={
        notice ? (
          <TheyRead
            notice={{ ...notice, body: `${notice.body}\n\n${name.trim() || WORDS_MISSING}` }}
            words={written}
            missing={words?.optional ? null : WORDS_MISSING}
          />
        ) : null
      }
      onClose={onClose}
      onDone={onDone}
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
              help={words.help}
              onChange={(event) => setTyped(event.target.value)}
              {...errors.words}
            />
          ) : null}
          {option?.paused ? (
            <Checkbox
              label="Pause the copy at once"
              note="Only if waiting would do serious harm (Game Licence 14.4)."
              checked={pause}
              onChange={(event) => setPause(event.target.checked)}
            />
          ) : null}
          <TextField
            label="Signed by"
            name="signature"
            help="Your first name, as they’ll see it."
            value={name}
            maxLength={40}
            autoComplete="given-name"
            onChange={(event) => setName(event.target.value)}
            {...errors.signature}
          />
        </>
      )}
    </FormDialog>
  );
}

/** A button for everything that can be decided about a copy now, and what was done last. */
export function LicenceActions({
  licenceId,
  about,
  actions,
  signature,
}: {
  licenceId: string;
  /** The copy, for whoever hears its buttons apart from the page. */
  about: string;
  actions: readonly LicenceAction[];
  signature: string;
}) {
  const [open, setOpen] = useState<LicenceAction | null>(null);
  const [done, setDone] = useState('');
  return (
    <>
      {actions.length > 0 ? (
        <div className={styles.buttonRow} role="group" aria-label={about}>
          {actions.map((action) => (
            <Button
              key={action.change}
              onClick={() => {
                setDone('');
                setOpen(action);
              }}
            >
              {action.label}
            </Button>
          ))}
        </div>
      ) : null}
      <Said text={done} after={actions} />
      {open ? (
        <LicenceDialog
          licenceId={licenceId}
          action={open}
          signature={signature}
          onClose={() => setOpen(null)}
          onDone={() => setDone(open.done)}
        />
      ) : null}
    </>
  );
}
