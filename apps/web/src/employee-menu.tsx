import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { Employee } from '../../../packages/contracts/src/index';
import './employee-menu.css';

export type EmployeeMenuTarget = { id: string; row: HTMLElement; x: number; y: number };

export function EmployeeMenu({
  target,
  employee,
  onMark,
  onClose,
  projects = [],
  onMove,
}: {
  target: EmployeeMenuTarget;
  employee: Employee;
  onMark: (unread: boolean) => void;
  onClose: () => void;
  projects?: { id: string; name: string }[];
  onMove?: (projectId: string | null) => void;
}) {
  const current = projects.find((p) => p.id === employee.projectId);
  const menu = useRef<HTMLDivElement>(null);
  const [place, setPlace] = useState({ left: target.x, top: target.y });
  // The wording stays put while the menu is open, even if something arrives.
  const [choice] = useState(() =>
    employee.attentionReadable ? 'read' : employee.attentionUnread ? 'waiting' : 'unread',
  );
  const close = useRef(onClose);
  close.current = onClose;

  useLayoutEffect(() => {
    const box = menu.current!.getBoundingClientRect();
    setPlace({
      left: Math.max(8, Math.min(target.x, innerWidth - box.width - 8)),
      top: Math.max(8, Math.min(target.y, innerHeight - box.height - 8)),
    });
    (menu.current!.querySelector('button') as HTMLElement).focus({ preventScroll: true });
  }, [target]);

  useEffect(() => {
    const outside = (event: Event) => {
      if (!menu.current?.contains(event.target as Node)) close.current();
    };
    const dismiss = () => close.current();
    document.addEventListener('pointerdown', outside, true);
    document.addEventListener('scroll', outside, true);
    window.addEventListener('blur', dismiss);
    window.addEventListener('resize', dismiss);
    return () => {
      document.removeEventListener('pointerdown', outside, true);
      document.removeEventListener('scroll', outside, true);
      window.removeEventListener('blur', dismiss);
      window.removeEventListener('resize', dismiss);
    };
  }, []);

  const finish = () => {
    onClose();
    target.row.focus({ preventScroll: true });
  };
  return (
    <div
      ref={menu}
      className="surface-menu-items employee-menu"
      role="menu"
      aria-label={employee.name}
      style={place}
      onContextMenu={(event) => event.preventDefault()}
      onKeyDown={(event) => {
        if (event.key !== 'Escape' && event.key !== 'Tab') return;
        event.preventDefault();
        finish();
      }}
    >
      <button
        type="button"
        role="menuitem"
        aria-disabled={choice === 'waiting' || undefined}
        onClick={() => {
          if (choice === 'waiting') return;
          onMark(choice === 'unread');
          finish();
        }}
      >
        {choice === 'read'
          ? 'Mark as read'
          : choice === 'unread'
            ? 'Mark as unread'
            : 'Waiting for your answer'}
      </button>
      {onMove && projects.length > 0 && <hr className="employee-menu-rule" />}
      {onMove &&
        projects
          .filter((p) => p.id !== current?.id)
          .map((p) => (
            <button
              key={p.id}
              type="button"
              role="menuitem"
              onClick={() => {
                onMove(p.id);
                finish();
              }}
            >
              Move to {p.name}
            </button>
          ))}
      {onMove && current && (
        <button
          type="button"
          role="menuitem"
          onClick={() => {
            onMove(null);
            finish();
          }}
        >
          Take off {current.name}
        </button>
      )}
    </div>
  );
}
