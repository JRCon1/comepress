/**
 * The ComePress mark: two brackets closing in on one cell. Its colours are the --brand-*
 * tokens in styles.css, so the mark can follow a theme. public/favicon.svg draws the same
 * shape with fixed colours, since a browser tab can't read the page's styles.
 */
export function BrandMark({ className = "brand-mark" }: { className?: string }) {
  return (
    <svg className={className} viewBox="0 0 40 40" aria-hidden="true" focusable="false">
      <rect className="brand-mark-tile" width="40" height="40" rx="10" />
      <path
        className="brand-mark-brackets"
        d="M9 11h5v18H9M31 11h-5v18h5"
        fill="none"
        strokeWidth="3"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <rect className="brand-mark-cell" x="16.25" y="16.25" width="7.5" height="7.5" rx="1.5" />
    </svg>
  );
}
