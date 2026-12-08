import { useEffect, useMemo, useState } from 'react';
import { Check, Smartphone } from 'lucide-react';
import qrcode from 'qrcode-generator';
import { api } from './api';
import { ensureBrowserNotificationSubscription } from './browser-push';
import './phone-settings.css';

type Phone = { id: string; name: string; pairedAt: string; lastSeenAt: string | null; online: boolean };
type Code = { id: string; url: string; expiresAt: string };

/** True when this page is Abralo running on a paired phone, through the relay. */
export const onPhone = () => !/^(localhost|127\.0\.0\.1|\[::1\])$/.test(location.hostname);

const ago = (iso: string | null) => {
  if (!iso) return 'Not used yet';
  const minutes = Math.round((Date.now() - Date.parse(iso)) / 60000);
  if (minutes < 2) return 'Used just now';
  if (minutes < 60) return `Used ${minutes} minutes ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `Used ${hours} hour${hours === 1 ? '' : 's'} ago`;
  const days = Math.round(hours / 24);
  return `Used ${days} day${days === 1 ? '' : 's'} ago`;
};

/** A QR code drawn as one SVG path: crisp at any size, dark on light so every camera reads it. */
function QrCode({ text }: { text: string }) {
  const { path, size } = useMemo(() => {
    const qr = qrcode(0, 'M');
    qr.addData(text);
    qr.make();
    const count = qr.getModuleCount();
    let d = '';
    for (let y = 0; y < count; y++)
      for (let x = 0; x < count; x++) if (qr.isDark(y, x)) d += `M${x + 4} ${y + 4}h1v1h-1z`;
    return { path: d, size: count + 8 };
  }, [text]);
  return (
    <svg className="phone-qr" viewBox={`0 0 ${size} ${size}`} role="img" aria-label="Pairing code" shapeRendering="crispEdges">
      <rect width={size} height={size} fill="#fff" />
      <path d={path} fill="#16191d" />
    </svg>
  );
}

function Countdown({ until, onExpired }: { until: string; onExpired: () => void }) {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);
  const left = Math.max(0, Date.parse(until) - now);
  useEffect(() => {
    if (!left) onExpired();
  }, [left === 0]);
  const m = Math.floor(left / 60000);
  const s = Math.floor((left % 60000) / 1000);
  return <>{`${m}:${String(s).padStart(2, '0')}`}</>;
}

/** Settings → Phone: connect a phone with one scan, see your phones, choose when they buzz. */
export function PhoneSettings({ fail }: { fail: (e: any) => void }) {
  const [phones, setPhones] = useState<Phone[] | null>(null);
  const [thisPhone, setThisPhone] = useState<string | null>(null);
  const [code, setCode] = useState<Code | null>(null);
  const [expired, setExpired] = useState(false);
  const [busy, setBusy] = useState(false);
  const [justPaired, setJustPaired] = useState('');
  const [prefs, setPrefs] = useState<any>(null);
  const [alertsHere, setAlertsHere] = useState<'on' | 'off' | 'blocked' | 'unsupported'>('off');
  const [copied, setCopied] = useState(false);
  const [error, setError] = useState('');
  const [keepAwake, setKeepAwake] = useState<boolean | null>(null);
  const phone = onPhone();

  const load = () =>
    api('/phones')
      .then((r) => {
        setPhones(r.phones);
        setThisPhone(r.thisPhone);
        setKeepAwake(r.keepAwake);
      })
      .catch((e) => setError(e.message));
  useEffect(() => {
    void load();
    void api('/notifications')
      .then((r) => setPrefs(r))
      .catch(() => {});
    if (phone) {
      if (!('Notification' in window) || !('serviceWorker' in navigator)) setAlertsHere('unsupported');
      else
        void navigator.serviceWorker
          .getRegistration('/')
          .then((reg) => reg?.pushManager.getSubscription())
          .then((sub) =>
            setAlertsHere(Notification.permission === 'denied' ? 'blocked' : sub && Notification.permission === 'granted' ? 'on' : 'off'),
          )
          .catch(() => {});
    }
    const changed = () => void load();
    window.addEventListener('workspace-phones-changed', changed);
    return () => window.removeEventListener('workspace-phones-changed', changed);
  }, []);

  // While a code is showing, watch for the phone that scans it.
  useEffect(() => {
    if (!code || expired) return;
    const timer = setInterval(async () => {
      try {
        const state = await api(`/phones/pairing/${code.id}`);
        if (state.state === 'paired') {
          setCode(null);
          setJustPaired(state.name);
          await load();
        } else if (state.state !== 'waiting') setExpired(true);
      } catch {
        /* Keep waiting. */
      }
    }, 1200);
    return () => clearInterval(timer);
  }, [code, expired]);

  const showCode = async () => {
    setBusy(true);
    setError('');
    setJustPaired('');
    setCopied(false);
    try {
      setCode(await api('/phones', {}));
      setExpired(false);
    } catch (e: any) {
      setError(e.message);
    } finally {
      setBusy(false);
    }
  };

  const remove = async (p: Phone) => {
    if (!confirm(`Disconnect ${p.name}? It will need a new code to connect again.`)) return;
    try {
      await api(`/phones/${p.id}`, undefined, 'DELETE');
      await load();
    } catch (e: any) {
      fail(e);
    }
  };

  const setPhonePref = async (value: 'away' | 'always') => {
    const next = { ...prefs.preferences, phone: value };
    setPrefs({ ...prefs, preferences: next });
    try {
      await api('/notifications', next, 'PUT');
    } catch (e: any) {
      fail(e);
    }
  };

  const turnOnAlertsHere = async () => {
    try {
      const permission = await Notification.requestPermission();
      if (permission !== 'granted') return setAlertsHere(permission === 'denied' ? 'blocked' : 'off');
      await ensureBrowserNotificationSubscription(prefs.publicKey);
      setAlertsHere('on');
    } catch (e: any) {
      setError(e.message);
    }
  };

  const pairing = code && !expired;
  return (
    <div className="ui-stack phone-settings">
      <section className="settings-section phone-intro">
        <h3>Abralo on your phone</h3>
        <p className="caption">
          Talk to your agents, approve their requests and get alerts, from anywhere. Your phone connects to this
          computer through an encrypted link; nothing to set up, and nobody in between can read it.
        </p>
      </section>

      {justPaired && (
        <div className="phone-paired" role="status">
          <span className="phone-paired-mark">
            <Check size={18} strokeWidth={2.5} />
          </span>
          <div>
            <strong>{justPaired} is connected</strong>
            <p className="caption">Open Abralo on your phone any time.</p>
          </div>
        </div>
      )}

      {pairing && (
        <div className="phone-code" aria-live="polite">
          <QrCode text={code.url} />
          <div className="phone-code-text">
            <strong>Scan with your phone’s camera</strong>
            <p className="caption">
              Works once, for the next <Countdown until={code.expiresAt} onExpired={() => setExpired(true)} />.
            </p>
            <p className="phone-code-waiting">
              <span className="phone-dot" /> Waiting for your phone
            </p>
            <div className="phone-code-actions">
              <button
                type="button"
                className="quiet-button"
                onClick={async () => {
                  await navigator.clipboard.writeText(code.url).catch(() => {});
                  setCopied(true);
                }}
              >
                {copied ? 'Link copied' : 'Copy link instead'}
              </button>
              <button type="button" className="quiet-button" onClick={() => setCode(null)}>
                Cancel
              </button>
            </div>
          </div>
        </div>
      )}

      {code && expired && (
        <div className="phone-expired">
          <p className="caption">That code has expired.</p>
          <button type="button" className="primary" onClick={() => void showCode()} disabled={busy}>
            Show a new code
          </button>
        </div>
      )}

      {phones && phones.length > 0 && (
        <section className="settings-section">
          <h3>Your phones</h3>
          <ul className="phone-list">
            {phones.map((p) => (
              <li key={p.id}>
                <Smartphone size={18} aria-hidden="true" />
                <div className="phone-list-text">
                  <strong>
                    {p.name}
                    {p.id === thisPhone && <span className="phone-this"> · This phone</span>}
                  </strong>
                  <span className="caption">{p.online ? 'Connected' : ago(p.lastSeenAt)}</span>
                </div>
                <button type="button" className="quiet-button" onClick={() => void remove(p)}>
                  Disconnect
                </button>
              </li>
            ))}
          </ul>
        </section>
      )}

      {!phone && !pairing && !(code && expired) && (
        <div className="ui-actions">
          <button type="button" className={phones?.length ? 'secondary' : 'primary'} disabled={busy} onClick={() => void showCode()}>
            <Smartphone size={15} />
            {phones?.length ? 'Connect another phone' : 'Connect your phone'}
          </button>
        </div>
      )}

      {phone && thisPhone && (
        <section className="settings-section">
          <h3>Alerts on this phone</h3>
          {alertsHere === 'on' ? (
            <p className="caption">On. This phone will tell you when an agent finishes or needs you.</p>
          ) : alertsHere === 'blocked' ? (
            <p className="caption">Alerts are blocked for Abralo. Allow them in your phone’s settings.</p>
          ) : alertsHere === 'unsupported' ? (
            <p className="caption">
              To get alerts on an iPhone, add Abralo to your Home Screen and open it from there.
            </p>
          ) : (
            <div className="ui-actions">
              <button type="button" className="primary" onClick={() => void turnOnAlertsHere()} disabled={!prefs}>
                Turn on alerts
              </button>
            </div>
          )}
        </section>
      )}

      {prefs && phones && phones.length > 0 && (
        <section className="settings-section">
          <h3>When should your phone buzz?</h3>
          <div className="phone-choice" role="radiogroup" aria-label="Phone alerts">
            {(
              [
                ['away', 'When I’m away from this computer', 'No double alerts while you’re working here.'],
                ['always', 'Always', 'Every alert, on this computer and your phone.'],
              ] as const
            ).map(([value, label, hint]) => (
              <label key={value} className="phone-choice-row">
                <input
                  type="radio"
                  name="phone-alerts"
                  checked={(prefs.preferences.phone || 'away') === value}
                  onChange={() => void setPhonePref(value)}
                />
                <span>
                  {label}
                  <span className="caption">{hint}</span>
                </span>
              </label>
            ))}
          </div>
        </section>
      )}

      {keepAwake !== null && phones && phones.length > 0 && (
        <section className="settings-section">
          <h3>While agents work</h3>
          <label className="phone-choice-row">
            <input
              type="checkbox"
              checked={keepAwake}
              onChange={async (e) => {
                const enabled = e.target.checked;
                setKeepAwake(enabled);
                try {
                  await api('/phones/keep-awake', { enabled }, 'PUT');
                } catch (err: any) {
                  setKeepAwake(!enabled);
                  fail(err);
                }
              }}
            />
            <span>
              Keep this computer awake
              <span className="caption">
                So your phone can reach your agents. The screen can still turn off, and it sleeps as usual once
                they finish. Closing the lid follows your computer’s own setting.
              </span>
            </span>
          </label>
        </section>
      )}

      {error && (
        <p role="alert" className="settings-error">
          {error}
        </p>
      )}
    </div>
  );
}

/**
 * On a paired phone, one quiet line offering alerts, until they are on or dismissed.
 * Asking needs a tap, so it can't happen by itself.
 */
export function PhoneAlertsPrompt() {
  const [show, setShow] = useState(false);
  const [publicKey, setPublicKey] = useState('');
  useEffect(() => {
    if (!onPhone() || !('Notification' in window) || !('serviceWorker' in navigator)) return;
    if (Notification.permission !== 'default' || localStorage.getItem('abralo-phone-alerts-dismissed')) return;
    void Promise.all([api('/phones'), api('/notifications')])
      .then(([phones, notifications]) => {
        if (!phones.thisPhone || !notifications.preferences.enabled) return;
        setPublicKey(notifications.publicKey);
        setShow(true);
      })
      .catch(() => {});
  }, []);
  if (!show) return null;
  const dismiss = () => {
    localStorage.setItem('abralo-phone-alerts-dismissed', '1');
    setShow(false);
  };
  return (
    <div className="phone-alerts-prompt" role="region" aria-label="Alerts on this phone">
      <span>Get an alert when an agent finishes or needs you.</span>
      <button
        type="button"
        className="primary"
        onClick={async () => {
          try {
            const permission = await Notification.requestPermission();
            if (permission === 'granted') await ensureBrowserNotificationSubscription(publicKey);
          } finally {
            dismiss();
          }
        }}
      >
        Turn on
      </button>
      <button type="button" className="quiet-button" onClick={dismiss}>
        Not now
      </button>
    </div>
  );
}

/**
 * On touch screens a message's actions (reply, edit, delete) stay out of the way
 * until you tap that message, as hovering does with a mouse.
 */
/**
 * A phone's keyboard covers the bottom of the page without resizing it, so
 * Safari slides the whole app up to show the field and the header leaves the
 * screen. Sizing the app to what is actually visible keeps the conversation,
 * header and composer in place, with the composer resting on the keyboard.
 */
export function installPhoneViewport() {
  if (onPhone()) document.documentElement.dataset.remote = 'phone';
  const view = window.visualViewport;
  if (!view || !matchMedia('(hover: none) and (pointer: coarse)').matches) return;
  const root = document.documentElement;
  const fit = () => {
    if (view.scale > 1.01) return; // Pinch zoom: leave the page alone.
    root.style.setProperty('--app-height', `${Math.round(view.height)}px`);
    if (window.scrollY || view.offsetTop) window.scrollTo(0, 0);
  };
  view.addEventListener('resize', fit);
  view.addEventListener('scroll', fit);
  fit();
}

export function installTouchReveal() {
  let current: Element | null = null;
  document.addEventListener(
    'pointerdown',
    (event) => {
      if (event.pointerType !== 'touch') return;
      const target = event.target as Element | null;
      if (target?.closest('.message-actions')) return;
      const message = target?.closest('.message') || null;
      if (current && current !== message) current.classList.remove('touched');
      if (message) message.classList.toggle('touched', message !== current || !message.classList.contains('touched'));
      current = message;
    },
    { passive: true },
  );
}
