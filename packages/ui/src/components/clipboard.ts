/**
 * Copies text: the Clipboard API where the page may use it, else a hidden textarea and the old
 * copy command (an http dev origin, an embedded browser). True when it worked.
 *
 * The text may still be on its way from the server. Safari lets a page write only while it handles the
 * press, so the clipboard is told at once and gets the text when it is there; null stands for none.
 */
export async function copyText(text: string | Promise<string | null>): Promise<boolean> {
  try {
    if (navigator.clipboard && window.isSecureContext) {
      if (typeof text === 'string') {
        await navigator.clipboard.writeText(text);
        return true;
      }
      if (typeof ClipboardItem === 'function') {
        const blob = text.then((found) => {
          if (found === null) throw new Error('nothing to copy');
          return new Blob([found], { type: 'text/plain' });
        });
        await navigator.clipboard.write([new ClipboardItem({ 'text/plain': blob })]);
        return true;
      }
    }
  } catch {
    // Fall through to the textarea.
  }
  const found = await Promise.resolve(text).catch(() => null);
  if (found === null) return false;
  const area = document.createElement('textarea');
  area.value = found;
  area.setAttribute('readonly', '');
  area.className = 'sp-visually-hidden';
  document.body.append(area);
  area.select();
  try {
    return document.execCommand('copy');
  } catch {
    return false;
  } finally {
    area.remove();
  }
}
