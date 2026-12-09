import React from 'react';

// Small line drawings in the same hand as the workspace's doorway mark: a 1.4px
// square-capped line, a faint ground line, a faint fill and one solid pixel.
// They take the colour of their text, so they suit both themes without new colours.

type GlyphProps = { size?: number; className?: string };

const FOLDER = 'M2 12.5V3h4.4L8 5h6v7.5H2Z';
const ground = <path d="M3.5 14.5h11" stroke="currentColor" strokeOpacity=".3" />;

function Glyph({ size = 16, className = '', children }: GlyphProps & { children: React.ReactNode }) {
  return (
    <svg
      className={`glyph ${className}`}
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      strokeWidth="1.4"
      strokeLinecap="square"
      aria-hidden="true"
    >
      {children}
    </svg>
  );
}

/**
 * A project: a folder with one pixel inside. The pixel's place comes from the
 * project, so two projects side by side never look identical.
 */
export function ProjectGlyph({ seed = 0, ...props }: GlyphProps & { seed?: number }) {
  const i = Math.abs(seed) % 6;
  return (
    <Glyph {...props}>
      <path d={FOLDER} fill="currentColor" fillOpacity=".09" stroke="currentColor" />
      <rect x={4.3 + (i % 3) * 2.8} y={7.3 + Math.floor(i / 3) * 2.4} width="1.7" height="1.7" fill="currentColor" stroke="none" />
      {ground}
    </Glyph>
  );
}

/** A GitHub repository: a branch drawn as one line, with square pixel ends. */
export function RepoGlyph(props: GlyphProps) {
  return (
    <Glyph {...props}>
      <path d="M5 4.6v5.8" stroke="currentColor" strokeLinecap="butt" />
      <path d="M5 9.6C5 7.4 11 8.4 11 6.2" stroke="currentColor" strokeLinecap="butt" />
      <rect x="3.8" y="1.9" width="2.4" height="2.4" fill="currentColor" stroke="none" />
      <rect x="3.8" y="10.7" width="2.4" height="2.4" fill="currentColor" stroke="none" />
      <rect x="9.8" y="3.6" width="2.4" height="2.4" fill="currentColor" stroke="none" />
      {ground}
    </Glyph>
  );
}

/** Nothing yet: the folder only sketched, waiting for its first pixel. */
export function IdeaGlyph(props: GlyphProps) {
  return (
    <Glyph {...props}>
      <path d={FOLDER} stroke="currentColor" strokeDasharray="1.2 1.6" strokeLinecap="butt" />
      <rect x="7.15" y="7.6" width="1.7" height="1.7" fill="currentColor" stroke="none" opacity=".55" />
      {ground}
    </Glyph>
  );
}
