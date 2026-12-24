import styles from './legal.module.css';

export interface PageSection {
  id: string;
  number: string | null;
  title: string;
}

/** The links to a text's sections, with `current` marked as where the reader is. */
export function SectionLinks({
  sections,
  current,
}: {
  sections: readonly PageSection[];
  current?: string;
}) {
  return (
    <ol className={styles.contents}>
      {sections.map((section) => (
        <li key={section.id}>
          <a
            href={`#${section.id}`}
            className="t-body-sm"
            {...(section.id === current ? { 'aria-current': 'location' as const } : {})}
          >
            {section.number ? (
              <span className={styles.contentsNumber}>{section.number}</span>
            ) : null}
            <span>{section.title}</span>
          </a>
        </li>
      ))}
    </ol>
  );
}
