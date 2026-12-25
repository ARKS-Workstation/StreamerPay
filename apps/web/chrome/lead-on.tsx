/**
 * Moves the browser on to `to` as soon as this is read, and puts that page in the place of this one,
 * so that Back leads to where the person was before. A form of ours may end nowhere but with us (CSP
 * form-action 'self'), so a press that leads off the site goes by a page of ours with this on it.
 * The script carries the request's nonce; without JavaScript the meta refresh does the same, at the
 * page's load, and the page has a link as well.
 */
export function LeadOn({ to, nonce }: { to: string; nonce: string | null }) {
  // `<` cannot end the script, whatever the address holds.
  const replace = `location.replace(${JSON.stringify(to).replace(/</g, '\\u003c')})`;
  return (
    <>
      <script nonce={nonce ?? undefined} dangerouslySetInnerHTML={{ __html: replace }} />
      <meta httpEquiv="refresh" content={`0;url=${to}`} />
    </>
  );
}
