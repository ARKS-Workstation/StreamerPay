/** Text that may scroll inside its block, which then has to take the keyboard's focus. */
const isLong = (text: string) => text.length > 600 || text.split('\n').length > 12;

/**
 * What somebody wrote, as text and never as markup: whatever it holds, it wraps, and a long one
 * scrolls inside its own block. `role` is `group` where a page has many, so that they do not crowd
 * its landmarks.
 */
export function LongText({
  label,
  className,
  role = 'region',
  children,
}: {
  /** What it is, for whoever cannot see where it stands. */
  label: string;
  className?: string | undefined;
  role?: 'region' | 'group';
  children: string;
}) {
  return (
    <div
      className={['t-body', className].filter(Boolean).join(' ')}
      dir="auto"
      {...(isLong(children) ? { tabIndex: 0, role, 'aria-label': label } : {})}
    >
      {children}
    </div>
  );
}
