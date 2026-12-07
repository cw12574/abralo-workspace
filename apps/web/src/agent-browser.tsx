import { useEffect, useState } from 'react';
import { api } from './api';

/** The agent's background browser, shown live while it works in this conversation. */
export function AgentBrowser({ conversationId }: { conversationId: string }) {
  const [pages, setPages] = useState<any[]>([]);
  const [tick, setTick] = useState(0);
  const [large, setLarge] = useState(false);
  useEffect(() => {
    let stopped = false;
    const load = () =>
      api(`/conversations/${conversationId}/browser`)
        .then((p) => !stopped && setPages(p))
        .catch(() => !stopped && setPages([]));
    void load();
    const listener = (e: Event) => {
      const event = (e as CustomEvent).detail;
      if (event?.type === 'browser.changed' && event.conversationId === conversationId) void load();
      if (event?.type === 'run.changed' && event.conversationId === conversationId) void load();
    };
    window.addEventListener('workspace-event', listener);
    return () => {
      stopped = true;
      window.removeEventListener('workspace-event', listener);
    };
  }, [conversationId]);
  const page = pages.find((p) => p.live);
  // Refresh the picture about once a second, only while the page is visible.
  useEffect(() => {
    if (!page) return;
    const timer = setInterval(() => !document.hidden && setTick((t) => t + 1), 1200);
    return () => clearInterval(timer);
  }, [page?.runId]);
  if (!page) return null;
  let host = page.url;
  try {
    host = new URL(page.url).host || page.url;
  } catch {}
  return (
    <div className={`agent-browser inline-card${large ? ' large' : ''}`}>
      <button
        type="button"
        className="agent-browser-frame"
        aria-label={large ? "Shrink the agent's browser" : "Enlarge the agent's browser"}
        onClick={() => setLarge((v) => !v)}
      >
        <img alt={`The agent's browser showing ${host}`} src={`/api/runs/${page.runId}/browser-frame?t=${tick}`} />
      </button>
      <div className="agent-browser-meta">
        <span className="agent-browser-dot" aria-hidden="true" />
        <span>
          Browsing <strong>{host}</strong> in the background
        </span>
      </div>
    </div>
  );
}
