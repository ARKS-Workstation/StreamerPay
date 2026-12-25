/**
 * Copies text: the Clipboard API where the page may use it, else a hidden textarea and the old
 * copy command (an http dev origin, an embedded browser). True when it worked.
 *
 * The text may still be on its way from the server; null stands for none. Safari lets a page write
 * only while it handles the press, so where the clipboard takes a promise, it gets that at once.
 */
export async function copyText(text: string | Promise<string | null>): Promise<boolean> {
  // An http page has no clipboard, whatever its types say.
  const clipboard = window.isSecureContext
    ? (navigator.clipboard as Clipboard | undefined)
    : undefined;
  if (clipboard && typeof text !== 'string' && typeof ClipboardItem === 'function') {
    const blob = text.then((found) => {
      if (found === null) throw new Error('nothing to copy');
      return new Blob([found], { type: 'text/plain' });
    });
    try {
      await clipboard.write([new ClipboardItem({ 'text/plain': blob })]);
      return true;
    } catch {
      // There is no text, or this browser wants it whole: see below.
    }
  }
  const found = await Promise.resolve(text).catch(() => null);
  if (found === null) return false;
  try {
    if (clipboard) {
      await clipboard.writeText(found);
      return true;
    }
  } catch {
    // Fall through to the textarea.
  }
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
