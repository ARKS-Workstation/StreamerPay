'use client';

import { Upload } from 'lucide-react';
import { useId, useState, type RefObject } from 'react';

import styles from './console.module.css';
import imports from './lead-import.module.css';

/**
 * Where a file is dropped or chosen (design 7.2 CSV import). The real input lies over the zone,
 * so keyboards and screen readers use it as any other; it is cleared at once, so choosing the same
 * file again, once fixed, reads it again.
 */
export function FileDrop({
  label,
  prompt,
  hint,
  chosen,
  accept,
  disabled,
  onFile,
  inputRef,
}: {
  /** One name, whatever file is chosen; the file and the hint describe it. */
  label: string;
  /** Shown until a file is chosen. */
  prompt: string;
  hint: string;
  chosen: string | null;
  accept: string;
  disabled: boolean;
  onFile: (file: File) => void;
  inputRef?: RefObject<HTMLInputElement | null>;
}) {
  const id = useId();
  const chosenId = useId();
  const hintId = useId();
  const [dragging, setDragging] = useState(false);
  const take = (file: File | undefined) => {
    if (file && !disabled) onFile(file);
  };
  return (
    <label
      htmlFor={id}
      className={imports.dropzone}
      data-dragging={dragging || undefined}
      data-disabled={disabled || undefined}
      onDragOver={(event) => {
        event.preventDefault();
        if (!disabled) setDragging(true);
      }}
      onDragLeave={() => setDragging(false)}
      onDrop={(event) => {
        event.preventDefault();
        setDragging(false);
        take(event.dataTransfer.files[0]);
      }}
    >
      <Upload size={20} aria-hidden="true" />
      <span className="t-body" id={chosenId}>
        {chosen ?? prompt}
      </span>
      <span className={`t-body-sm ${styles.muted}`} id={hintId}>
        {hint}
      </span>
      <input
        ref={inputRef}
        id={id}
        type="file"
        accept={accept}
        className={imports.fileInput}
        aria-label={label}
        aria-describedby={`${chosenId} ${hintId}`}
        disabled={disabled}
        onChange={(event) => {
          const file = event.target.files?.[0];
          event.target.value = '';
          take(file);
        }}
      />
    </label>
  );
}
