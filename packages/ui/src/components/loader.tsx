/**
 * The three-pixel loader (design 6.2): three 4px squares that light up in turn, static at 60%
 * under reduced motion, and "Loading" for screen readers. Styles in motion.css.
 */
export function Loader({ label = 'Loading', className }: { label?: string; className?: string }) {
  return (
    <span className={className ? `sp-loader ${className}` : 'sp-loader'} data-loader="">
      <span aria-hidden="true" />
      <span aria-hidden="true" />
      <span aria-hidden="true" />
      <span className="sp-visually-hidden">{label}</span>
    </span>
  );
}
