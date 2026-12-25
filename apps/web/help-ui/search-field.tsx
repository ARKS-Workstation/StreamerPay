'use client';

import { Button, TextField } from '@sp/ui/components';
import { Search } from 'lucide-react';

import styles from './help.module.css';

/** The help index's search (design 7.3): a plain form, so it works before any script has loaded. */
export function HelpSearchField({
  path,
  query,
  maxLength,
}: {
  path: string;
  query: string;
  maxLength: number;
}) {
  return (
    <form action={path} method="get" role="search" className={styles.search}>
      <TextField
        label="Search the help pages"
        name="q"
        type="search"
        defaultValue={query}
        maxLength={maxLength}
        placeholder="For example: refund, code, devices"
        autoComplete="off"
        enterKeyHint="search"
        prefixIcon={Search}
        action={
          <Button type="submit" variant="secondary">
            Search
          </Button>
        }
      />
    </form>
  );
}
