import type { Page } from '@playwright/test';

/**
 * The accessibility checklist (design 11), as far as a machine can go through it, on a page as it
 * stands. Every function answers with what is wrong, in words, and with nothing when all is well.
 */

/** Put on `window` by `prepare`: what every check asks of an element. */
interface Tools {
  /** The element as a person would name it. */
  name(el: Element): string;
  /** On the page for people who see, not only for screen readers. */
  seen(el: Element): boolean;
}

/**
 * Gives the page the helpers the checks share, and hides the Next.js development overlay, which is
 * no part of it and opens over a page that fails. Once per page.
 */
export function prepare(page: Page): Promise<void> {
  return page.evaluate(() => {
    const overlay = new CSSStyleSheet();
    overlay.replaceSync('nextjs-portal { display: none }');
    document.adoptedStyleSheets.push(overlay);
    const tools: Tools = {
      name(el) {
        const words = (el.getAttribute('aria-label') ?? el.textContent)
          .trim()
          .replaceAll(/\s+/g, ' ');
        const at = el.id ? `#${el.id}` : (el.getAttribute('name') ?? '');
        return `${el.tagName.toLowerCase()} ${words ? `"${words.slice(0, 50)}"` : at || el.className.toString()}`;
      },
      seen(el) {
        if (!el.checkVisibility({ visibilityProperty: true })) return false;
        const box = el.getBoundingClientRect();
        return box.width > 1 && box.height > 1;
      },
    };
    Object.assign(window, { checklist: tools });
  });
}

/** `lang`, one `main`, one `h1`, headings in order, a visible label per field, no forced tab order. */
export function structure(page: Page): Promise<string[]> {
  return page.evaluate(() => {
    const { name, seen } = (window as unknown as { checklist: Tools }).checklist;
    const wrong: string[] = [];
    if (document.documentElement.lang !== 'en')
      wrong.push(`The page's language is "${document.documentElement.lang}"`);
    const mains = document.querySelectorAll('main').length;
    if (mains !== 1) wrong.push(`${mains} main elements`);
    const levels = [...document.querySelectorAll('h1, h2, h3, h4, h5, h6, [role="heading"]')]
      .filter((el) => el.checkVisibility({ visibilityProperty: true }))
      .map((el) => ({ el, level: Number(el.getAttribute('aria-level') ?? el.tagName.slice(1)) }));
    const tops = levels.filter(({ level }) => level === 1);
    if (tops.length !== 1)
      wrong.push(`${tops.length} h1: ${tops.map(({ el }) => name(el)).join(', ')}`);
    let before = 0;
    for (const { el, level } of levels) {
      if (level > before + 1) wrong.push(`${name(el)} follows a heading of level ${before}`);
      before = level;
    }
    for (const field of document.querySelectorAll<HTMLInputElement>(
      'input:not([type="hidden"]), select, textarea',
    )) {
      if (!field.checkVisibility({ visibilityProperty: true })) continue;
      // What a switch sends with its form, hidden from everyone.
      if (field.closest('[aria-hidden="true"]')) continue;
      const by = (field.getAttribute('aria-labelledby') ?? '').split(/\s+/).filter(Boolean);
      const labels = [
        ...(field.labels ?? []),
        ...by.map((id) => document.getElementById(id)).filter((el) => el !== null),
      ];
      if (!labels.some((label) => seen(label) && label.textContent.trim() !== ''))
        wrong.push(`No visible label: ${name(field)}`);
    }
    for (const el of document.querySelectorAll('[tabindex]')) {
      if (Number(el.getAttribute('tabindex')) > 0) wrong.push(`A forced tab order: ${name(el)}`);
    }
    // Links in a text are underlined, not only another colour.
    for (const link of document.querySelectorAll('a[href]')) {
      const inText =
        getComputedStyle(link).display === 'inline' &&
        [...(link.parentElement?.childNodes ?? [])].some(
          (node) => node.nodeType === Node.TEXT_NODE && /\w/.test(node.textContent ?? ''),
        );
      if (inText && !getComputedStyle(link).textDecorationLine.includes('underline'))
        wrong.push(`A link in a text without its line: ${name(link)}`);
    }
    return wrong;
  });
}

/**
 * Goes through the page with Tab alone: the skip link comes first, everything that has focus shows
 * the ring (and the outline that forced colours need), and nothing that stays in place covers it.
 */
export async function keyboard(page: Page): Promise<string[]> {
  const wrong: string[] = [];
  const inDialog = await page.evaluate(() => {
    Object.assign(window, { visited: new Set<Element>() });
    if (document.querySelector('[role="dialog"]')) return true;
    // From the top, also where the page itself moved the focus: Tab goes on from the last place.
    const start = document.createElement('span');
    start.tabIndex = -1;
    document.body.prepend(start);
    start.focus();
    start.remove();
    window.scrollTo(0, 0);
    return false;
  });
  for (let stop = 0; stop < 400; stop += 1) {
    await page.keyboard.press('Tab');
    const found = await page.evaluate(() => {
      const { name } = (window as unknown as { checklist: Tools }).checklist;
      const { visited } = window as unknown as { visited: Set<Element> };
      const el = document.activeElement;
      if (!el || el === document.body || visited.has(el)) return null;
      visited.add(el);
      const wrong: string[] = [];
      if (el.tagName === 'IFRAME') return { name: name(el), wrong };
      // The ring is on the element, on what stands for it (a switch's track), or round its card.
      const around: Element[] = [el, ...el.querySelectorAll('*')];
      for (let up = el.parentElement, i = 0; up && i < 5; up = up.parentElement, i += 1)
        around.push(up);
      if (el.nextElementSibling) around.push(el.nextElementSibling);
      // Two rings outside it, or one inside where a scrolling list would cut those off.
      const ringed = around.find((at) =>
        /0px 0px 0px 2px, .*0px 0px 0px 4px|0px 0px 0px 2px inset/.test(
          getComputedStyle(at).boxShadow,
        ),
      );
      if (!ringed) wrong.push(`No focus ring: ${name(el)}`);
      else {
        const { outlineStyle, outlineWidth } = getComputedStyle(ringed);
        if (outlineStyle === 'none' || Number.parseFloat(outlineWidth) < 2)
          wrong.push(`No outline for forced colours: ${name(el)}`);
      }
      const box = el.getBoundingClientRect();
      // Taller than what the bars leave free (a text that scrolls): part of it is always under one.
      if (box.height > window.innerHeight / 2) return { name: name(el), wrong };
      const inset = 3;
      const points = [
        [box.left + box.width / 2, box.top + box.height / 2],
        [box.left + inset, box.top + inset],
        [box.right - inset, box.top + inset],
        [box.left + inset, box.bottom - inset],
        [box.right - inset, box.bottom - inset],
      ] as const;
      for (const [x, y] of points) {
        const over = document.elementFromPoint(x, y);
        // Outside the window.
        if (!over || el.contains(over) || over.contains(el)) continue;
        if (over.closest('label')?.control === el) continue;
        // The last stop's tooltip, on its way out.
        if (over.closest('[data-radix-popper-content-wrapper]')) continue;
        let layer: Element | null = over;
        while (layer && !['fixed', 'sticky'].includes(getComputedStyle(layer).position))
          layer = layer.parentElement;
        if (layer && !layer.contains(el)) {
          wrong.push(`${name(el)} is under ${name(layer).slice(0, 40)}`);
          break;
        }
      }
      return { name: name(el), wrong };
    });
    if (!found) break;
    if (stop === 0 && !inDialog && found.name !== 'a "Skip to content"')
      wrong.push(`Tab starts at ${found.name}`);
    wrong.push(...found.wrong);
  }
  return wrong;
}

/** Nothing makes the page itself scroll sideways, at 320px and at any width above it. */
export async function reflow(page: Page): Promise<string[]> {
  const wrong: string[] = [];
  for (const width of [320, 480, 640, 768, 1024, 1280]) {
    await page.setViewportSize({ width, height: 800 });
    wrong.push(
      ...(await page.evaluate((at) => {
        const { name } = (window as unknown as { checklist: Tools }).checklist;
        const root = document.documentElement;
        if (root.scrollWidth <= root.clientWidth) return [];
        const past = [...document.querySelectorAll('body *')].filter((el) => {
          if (el.getBoundingClientRect().right <= root.clientWidth + 1) return false;
          for (let up = el.parentElement; up && up !== document.body; up = up.parentElement)
            if (getComputedStyle(up).overflowX !== 'visible') return false;
          return true;
        });
        // The innermost ones: what is really too wide.
        const inner = past.filter(
          (el) => !past.some((other) => other !== el && el.contains(other)),
        );
        return [
          `At ${at}px the page is ${root.scrollWidth}px wide: ${inner.slice(0, 3).map(name).join(', ')}`,
        ];
      }, width)),
    );
  }
  return wrong;
}

/**
 * With the spacing a reader may set (WCAG 1.4.12), no text is cut off that was not before. A text
 * that shows it was cut (…) stands somewhere in full: a link to copy, a founder's address.
 */
export async function textSpacing(page: Page): Promise<string[]> {
  const cutOff = () =>
    page.evaluate(() => {
      const { name, seen } = (window as unknown as { checklist: Tools }).checklist;
      const found: string[] = [];
      // The box round a text's words: a space at the end of a line may hang out of its box.
      const wordsBox = (node: Node) => {
        const range = document.createRange();
        const words = [...(node.textContent ?? '').matchAll(/\S+/g)].map((word) => {
          range.setStart(node, word.index);
          range.setEnd(node, word.index + word[0].length);
          return range.getBoundingClientRect();
        });
        return {
          left: Math.min(...words.map((box) => box.left)),
          right: Math.max(...words.map((box) => box.right)),
          top: Math.min(...words.map((box) => box.top)),
          bottom: Math.max(...words.map((box) => box.bottom)),
        };
      };
      const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
      for (let node = walker.nextNode(); node; node = walker.nextNode()) {
        const el = node.parentElement;
        if (!el || !/\S/.test(node.textContent ?? '') || !seen(el)) continue;
        const text = wordsBox(node);
        for (let up: Element | null = el; up && up !== document.body; up = up.parentElement) {
          const style = getComputedStyle(up);
          const box = up.getBoundingClientRect();
          // Off the page on purpose, for screen readers.
          if (box.width <= 1 || box.height <= 1) break;
          if (['auto', 'scroll'].includes(style.overflowX)) break;
          // Shortened on purpose, on its line or after a few: the whole text stands elsewhere.
          if (style.textOverflow === 'ellipsis' && style.overflowX !== 'visible') break;
          if (style.webkitLineClamp !== 'none') break;
          // Whatever is below its edge, somebody scrolls to: only its sides cut a line off.
          const scrolls = ['auto', 'scroll'].includes(style.overflowY);
          const hidesX = style.overflowX !== 'visible';
          const hidesY = !scrolls && style.overflowY !== 'visible';
          const drawn =
            style.borderTopWidth !== '0px' || style.backgroundColor !== 'rgba(0, 0, 0, 0)';
          if (
            (hidesX && (text.right > box.right + 1 || text.left < box.left - 1)) ||
            (hidesY && (text.bottom > box.bottom + 1 || text.top < box.top - 1)) ||
            // Out of the box it is drawn in: a button, a chip, a field.
            (drawn && (text.right > box.right + 1 || (!scrolls && text.bottom > box.bottom + 1)))
          ) {
            found.push(`${name(el)} is cut off by ${name(up).slice(0, 60)}`);
            break;
          }
          if (scrolls) break;
        }
      }
      return found;
    });
  const wrong: string[] = [];
  for (const width of [320, 1280]) {
    await page.setViewportSize({ width, height: 800 });
    const before = new Set(await cutOff());
    await page.evaluate(() => {
      const sheet = new CSSStyleSheet();
      sheet.replaceSync(`
        * { line-height: 1.5 !important; letter-spacing: 0.12em !important;
            word-spacing: 0.16em !important; }
        p { margin-block-end: 2em !important; }
      `);
      document.adoptedStyleSheets = [...document.adoptedStyleSheets, sheet];
    });
    for (const line of await cutOff()) if (!before.has(line)) wrong.push(`At ${width}px ${line}`);
    await page.evaluate(() => {
      document.adoptedStyleSheets = document.adoptedStyleSheets.slice(0, -1);
    });
  }
  return wrong;
}

/** On a touch screen a finger can hit everything: 44 by 44px, links inside a text aside. */
export async function touchTargets(page: Page): Promise<string[]> {
  await page.setViewportSize({ width: 375, height: 812 });
  return page.evaluate(() => {
    const { name, seen } = (window as unknown as { checklist: Tools }).checklist;
    if (!matchMedia('(pointer: coarse)').matches) return ['The check has no touch screen'];
    const wrong: string[] = [];
    const targets = document.querySelectorAll<HTMLElement>(
      'a[href], button, input:not([type="hidden"]), select, textarea, summary, [role="button"], [role="switch"], [role="tab"], [role="checkbox"], [role="radio"], [role="menuitem"], [role="combobox"]',
    );
    // It lies over the page for some seconds, and a tap closes it: what is under it is measured as
    // if it had gone, and with it the place that it stands in, which is as large.
    const card = document
      .querySelector('[data-milestone-card]')
      ?.closest<HTMLElement>('[role="status"]');
    for (const el of targets) {
      if (card) card.style.pointerEvents = card.contains(el) ? '' : 'none';
      if (!el.checkVisibility({ visibilityProperty: true })) continue;
      if (el.closest('[aria-hidden="true"], [inert]')) continue;
      const inText =
        el.tagName === 'A' &&
        getComputedStyle(el).display === 'inline' &&
        [...(el.parentElement?.childNodes ?? [])].some(
          (node) => node.nodeType === Node.TEXT_NODE && /\w/.test(node.textContent ?? ''),
        );
      if (inText) continue;
      el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
      const label = el.closest('label') ?? (el as HTMLInputElement).labels?.[0];
      const box = el.getBoundingClientRect();
      const x = box.left + box.width / 2;
      const y = box.top + box.height / 2;
      // Not on the screen until it has focus (the skip link).
      if (x < 0 || y < 0) continue;
      const hits = (px: number, py: number) => {
        const at = document.elementFromPoint(px, py);
        return at !== null && (el.contains(at) || (label?.contains(at) ?? false));
      };
      const reach = (dx: number, dy: number) => {
        let far = 0;
        while (far < 44 && hits(x + dx * (far + 1), y + dy * (far + 1))) far += 1;
        return far;
      };
      if (!hits(x, y)) {
        if (seen(el)) wrong.push(`Something lies over ${name(el)}`);
        continue;
      }
      const width = reach(-1, 0) + reach(1, 0) + 1;
      const height = reach(0, -1) + reach(0, 1) + 1;
      if (width < 43 || height < 43)
        wrong.push(
          `${name(el)} is ${Math.min(width, 44)} by ${Math.min(height, 44)}px to a finger`,
        );
    }
    if (card) card.style.pointerEvents = '';
    return wrong;
  });
}

/**
 * In forced colours (Windows High Contrast) buttons, fields, switches and chips keep an edge.
 * Tabs, a table's sort buttons and "Sign out" among the links of a navigation have none in any
 * colours: they are words with a mark beside them.
 */
export async function forcedColours(page: Page): Promise<string[]> {
  await page.emulateMedia({ forcedColors: 'active' });
  const wrong = await page.evaluate(() => {
    const { name } = (window as unknown as { checklist: Tools }).checklist;
    const found: string[] = [];
    const isChip = (el: Element) => [...el.classList].some((part) => /chip$/i.test(part));
    for (const el of document.querySelectorAll('body *')) {
      const drawn =
        el.matches(
          'button:not([role="tab"], th button, nav button), input:not([type="hidden"], [type="radio"]), select, textarea, kbd',
        ) || isChip(el);
      if (!drawn || !el.checkVisibility({ visibilityProperty: true, opacityProperty: true }))
        continue;
      const style = getComputedStyle(el);
      const sides = ['top', 'right', 'bottom', 'left'].filter(
        (side) =>
          style.getPropertyValue(`border-${side}-style`) !== 'none' &&
          Number.parseFloat(style.getPropertyValue(`border-${side}-width`)) >= 1,
      );
      if (sides.length === 0) found.push(`No edge in forced colours: ${name(el)}`);
    }
    return found;
  });
  await page.emulateMedia({ forcedColors: 'none' });
  return wrong;
}

/** Nothing moves without end, loaders aside. */
export async function stillness(page: Page): Promise<string[]> {
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  const wrong = await page.evaluate(() => {
    const { name } = (window as unknown as { checklist: Tools }).checklist;
    return document
      .getAnimations()
      .filter((animation) => animation.effect?.getComputedTiming().endTime === Infinity)
      .map((animation) => (animation.effect as KeyframeEffect).target)
      .filter((el) => el && !el.closest('.sp-skeleton, .sp-loader'))
      .map((el) => `Never stops moving: ${el ? name(el) : ''}`);
  });
  await page.emulateMedia({ reducedMotion: 'reduce' });
  return wrong;
}
