'use client';

import { useEffect, useRef, useState } from 'react';

import styles from './legal.module.css';
import { SectionLinks, type PageSection } from './section-links';

/**
 * The text's sections beside it (design 7.3 Help pages, legal pages), sticky, with the section
 * being read marked. Shown from `xl`; below that `LegalText` folds them under the text's head.
 */
export function OnThisPage({ sections }: { sections: readonly PageSection[] }) {
  const [current, setCurrent] = useState<string>();
  const list = useRef<HTMLElement>(null);

  useEffect(() => {
    const headings = sections.flatMap((s) => document.getElementById(s.id) ?? []);
    // The section being read is the last whose heading has passed the top quarter of the window.
    const read = () => {
      const line = window.innerHeight / 4;
      const passed = headings.filter((h) => h.getBoundingClientRect().top <= line);
      setCurrent((passed.at(-1) ?? headings[0])?.id);
    };
    const watch = new IntersectionObserver(read, { rootMargin: '0px 0px -75% 0px' });
    for (const heading of headings) watch.observe(heading);
    return () => watch.disconnect();
  }, [sections]);

  // A list longer than the window follows the reader, without moving the page.
  useEffect(() => {
    const nav = list.current;
    const link = nav?.querySelector<HTMLElement>('[aria-current]');
    if (!nav || !link) return;
    const box = nav.getBoundingClientRect();
    const at = link.getBoundingClientRect();
    if (at.top < box.top || at.bottom > box.bottom) {
      nav.scrollTop += at.top - box.top - box.height / 2;
    }
  }, [current]);

  return (
    <nav aria-label="On this page" className={styles.beside} ref={list}>
      <p className="t-label">On this page</p>
      <SectionLinks sections={sections} {...(current ? { current } : {})} />
    </nav>
  );
}
