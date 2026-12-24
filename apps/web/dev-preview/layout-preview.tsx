import styles from './layout-preview.module.css';

/**
 * The content of the layout previews (`/dev/public`, `/dashboard/dev`, `/console/dev`): one
 * heading, a line and a link, enough to check each layout around it by keyboard (design 12.7).
 * With `?fail` the page throws, to show the layout's 500 state. Development only: the files that
 * render it end in `.dev.tsx`, which production builds leave out.
 */
export async function LayoutPreview({
  name,
  searchParams,
}: {
  name: string;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  if ((await searchParams).fail !== undefined) {
    throw new Error(`The ${name} layout preview failed on purpose (?fail).`);
  }
  return (
    <div className={styles.preview} data-layout-preview={name}>
      <h1 className="t-h2">{name} layout</h1>
      <p className="t-body">
        A preview of the {name.toLowerCase()} layout around a page. Not part of production builds.
      </p>
      <p className="t-body">
        For the keyboard:{' '}
        <a href="#preview-end" id="preview-link">
          A link in the page
        </a>
      </p>
      <span id="preview-end" />
    </div>
  );
}
