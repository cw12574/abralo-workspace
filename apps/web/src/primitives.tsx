import React, { useEffect, useRef } from 'react';
import { X } from 'lucide-react';

// Small pieces shared by the workspace screens.

export function Avatar({
  id,
  name,
  human = false,
  size = 30,
}: {
  id: string;
  name: string;
  human?: boolean;
  size?: number;
}) {
  let seed = 0;
  for (const char of id) seed = (seed * 31 + char.charCodeAt(0)) >>> 0;
  return human ? (
    <span className="avatar human" style={{ width: size, height: size }}>
      {name.slice(0, 1)}
    </span>
  ) : (
    <svg
      className="avatar agent"
      width={size}
      height={size}
      viewBox="0 0 7 7"
      aria-label={`${name}, agent`}
    >
      <rect width="7" height="7" rx="1" fill="var(--tint)" />
      {Array.from({ length: 25 }, (_, i) =>
        (seed >> (Math.floor(i / 5) * 3 + Math.min(i % 5, 4 - (i % 5))) % 24) & 1 || i === 12 ? (
          <rect
            key={i}
            x={1 + (i % 5)}
            y={1 + Math.floor(i / 5)}
            width=".8"
            height=".8"
            rx=".1"
            fill="var(--accent)"
          />
        ) : null,
      )}
    </svg>
  );
}
export function Modal({
  title,
  onClose,
  children,
  className,
  busy = false,
}: {
  className?: string;
  title: string;
  onClose: () => void;
  children: React.ReactNode;
  busy?: boolean;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const backdropPress = useRef(false);
  const outside = (
    e: React.MouseEvent<HTMLDialogElement> | React.PointerEvent<HTMLDialogElement>,
  ) => {
    const r = e.currentTarget.getBoundingClientRect();
    return e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom;
  };
  useEffect(() => {
    ref.current?.showModal();
  }, []);
  return (
    <dialog
      ref={ref}
      className={className}
      onCancel={(e) => {
        e.preventDefault();
        if (!busy) onClose();
      }}
      onPointerDown={(e) => {
        backdropPress.current = outside(e);
      }}
      onClick={(e) => {
        if (!busy && backdropPress.current && outside(e)) onClose();
        backdropPress.current = false;
      }}
    >
      <header>
        <h2>{title}</h2>
        <button className="icon" aria-label="Close" disabled={busy} onClick={onClose}>
          <X size={18} />
        </button>
      </header>
      {children}
    </dialog>
  );
}
