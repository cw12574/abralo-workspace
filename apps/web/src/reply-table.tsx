import React, { useEffect, useRef, useState } from 'react';

function textOf(node: any): string {
  return node?.type === 'text' ? node.value : (node?.children || []).map(textOf).join('');
}

// Labels and numbers this short stay on one line.
const SHORT = 18;
// No ordinary word is this long; links, paths and hashes are.
const LONG_TOKEN = 28;

// How a cell may wrap: short ones never, long unbroken text anywhere, the rest
// between words only.
export function cellWrap(text: string) {
  const value = text.trim();
  if (value.length <= SHORT) return 'short';
  return value.split(/\s+/).some((word) => word.length > LONG_TOKEN) ? 'anywhere' : 'words';
}

// Stable components: defining these inline would remount the table, and lose its
// scroll position, on every streamed update.
function Cell({ node, ...props }: any) {
  return <td {...props} data-wrap={cellWrap(textOf(node))} />;
}

function HeaderCell({ node, ...props }: any) {
  return <th {...props} data-wrap={cellWrap(textOf(node))} />;
}

function Table({ node, ...props }: any) {
  const scroller = useRef<HTMLDivElement>(null);
  const table = useRef<HTMLTableElement>(null);
  const [edges, setEdges] = useState({ overflows: false, start: false, end: false });
  useEffect(() => {
    const el = scroller.current!;
    const measure = () => {
      const room = el.scrollWidth - el.clientWidth;
      const next = {
        overflows: room > 1,
        start: el.scrollLeft > 1,
        end: room - el.scrollLeft > 1,
      };
      setEdges((old) =>
        old.overflows === next.overflows && old.start === next.start && old.end === next.end
          ? old
          : next,
      );
    };
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    observer.observe(table.current!);
    el.addEventListener('scroll', measure, { passive: true });
    measure();
    return () => {
      observer.disconnect();
      el.removeEventListener('scroll', measure);
    };
  }, []);
  return (
    <div
      ref={scroller}
      className={
        'table-scroll' +
        (edges.overflows ? ' overflows' : '') +
        (edges.start ? ' more-start' : '') +
        (edges.end ? ' more-end' : '')
      }
      {...(edges.overflows
        ? { tabIndex: 0, role: 'region', 'aria-label': 'Table, scrolls sideways' }
        : {})}
    >
      <table ref={table} {...props} />
    </div>
  );
}

export const tableComponents = { table: Table, td: Cell, th: HeaderCell };
