'use client';

import { useEffect, useRef } from 'react';

/**
 * An email as a lead sees it, in a frame of a mail app's width (design 7.2) and as tall as the
 * email. The frame runs no scripts, so this side measures it, again whenever its width changes. Until
 * then, and without JavaScript, it has the height of the stylesheet and scrolls.
 */
export function EmailFrame({ src, width, title }: { src: string; width: number; title: string }) {
  const frame = useRef<HTMLIFrameElement>(null);

  useEffect(() => {
    const el = frame.current;
    if (!el) return undefined;
    let measuredAt = 0;
    const fit = () => {
      const email = el.contentDocument;
      if (!email?.body?.firstElementChild || el.clientWidth === 0) return;
      measuredAt = el.clientWidth;
      // A page is never shorter than its window: measured in a window without any height.
      el.style.height = '0';
      el.style.height = `${email.documentElement.scrollHeight}px`;
    };
    const resized = new ResizeObserver(() => {
      if (el.clientWidth !== measuredAt) fit();
    });
    // It may have loaded before this ran.
    fit();
    el.addEventListener('load', fit);
    resized.observe(el);
    return () => {
      el.removeEventListener('load', fit);
      resized.disconnect();
    };
  }, []);

  return <iframe ref={frame} src={src} width={width} title={title} sandbox="allow-same-origin" />;
}
