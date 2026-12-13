/*
 * The phone's own screens: connecting from a scanned code, handing the pairing
 * to the Home Screen app, and waiting calmly while the computer is asleep.
 * Once paired and reachable, the service worker shows Abralo itself instead.
 */
(function () {
  'use strict';
  const T = self.AbraloTunnel;
  const $ = (id) => document.getElementById(id);
  const ios = /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  const standalone = matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;
  const SHARE_ICON =
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-label="Share"><path d="M12 3v12M8 7l4-4 4 4"/><path d="M6 11H5a1 1 0 0 0-1 1v8a1 1 0 0 0 1 1h14a1 1 0 0 0 1-1v-8a1 1 0 0 0-1-1h-1"/></svg>';
  let installPrompt = null;
  addEventListener('beforeinstallprompt', (event) => {
    event.preventDefault();
    installPrompt = event;
  });

  const escape = (text) => String(text).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
  const deviceName = () => {
    const ua = navigator.userAgent;
    if (/iPhone/.test(ua)) return 'iPhone';
    if (/iPad/.test(ua) || (ios && !/iPhone/.test(ua))) return 'iPad';
    if (/Android/.test(ua)) return /Mobile/.test(ua) ? 'Android phone' : 'Android tablet';
    // A teammate's link opens just as well in a browser on their computer.
    if (/Windows/.test(ua)) return 'Windows computer';
    if (/Macintosh/.test(ua)) return 'Mac';
    if (/Linux|CrOS/.test(ua)) return 'Computer';
    return 'Phone';
  };
  const handheld = ios || /Android|Mobile/.test(navigator.userAgent);
  /** "This phone" on a phone, "This browser" on a computer. */
  const here = handheld ? 'phone' : 'browser';

  /** One screen at a time: a title, a sentence, a status, and at most two buttons. */
  function show({ title, lede, status, tone, steps, primary, secondary, note, error }) {
    $('title').textContent = title;
    $('lede').innerHTML = lede || '';
    $('lede').hidden = !lede;
    $('status').hidden = !status;
    $('status').className = 'status' + (tone ? ' ' + tone : '');
    $('status-text').textContent = status || '';
    $('steps').hidden = !steps;
    $('steps').innerHTML = (steps || []).map((s) => `<li><span>${s}</span></li>`).join('');
    for (const [id, action] of [
      ['primary', primary],
      ['secondary', secondary],
    ]) {
      const button = $(id);
      button.hidden = !action;
      button.textContent = action ? action.label : '';
      button.onclick = action ? action.run : null;
    }
    $('note').hidden = !note && !error;
    $('note').className = 'note' + (error ? ' error' : '');
    $('note').textContent = error || note || '';
    const main = document.querySelector('.phone');
    main.style.animation = 'none';
    void main.offsetWidth;
    main.style.animation = '';
  }

  async function serviceWorker() {
    await navigator.serviceWorker.register('/sw.js', { scope: '/' });
    await navigator.serviceWorker.ready;
    if (!navigator.serviceWorker.controller)
      await new Promise((resolve) => {
        navigator.serviceWorker.addEventListener('controllerchange', resolve, { once: true });
        setTimeout(resolve, 3000);
      });
  }

  // ------------------------------------------------------------ the hand-off
  // iOS gives a Home Screen app fresh storage but copies the site's cookies.
  // The pairing travels in a cookie whose path only the service worker ever
  // answers, so it never reaches the relay, and is deleted once read.
  const HANDOFF = 'abralo_pair';
  const MONTH = 30 * 86400;
  const secure = location.protocol === 'https:' ? '; Secure' : '';
  function leaveForHomeScreen(pairing) {
    const value = T.b64(new TextEncoder().encode(JSON.stringify(pairing)));
    document.cookie = `${HANDOFF}=${value}; Path=/pair-handoff; Max-Age=${MONTH}; SameSite=Strict${secure}`;
    document.cookie = `abralo_handoff=1; Path=/; Max-Age=${MONTH}; SameSite=Strict${secure}`;
  }
  function clearHandoff() {
    document.cookie = `${HANDOFF}=; Path=/pair-handoff; Max-Age=0; SameSite=Strict${secure}`;
    document.cookie = `abralo_handoff=; Path=/; Max-Age=0; SameSite=Strict${secure}`;
  }
  const cookie = (name) =>
    document.cookie
      .split('; ')
      .find((c) => c.startsWith(name + '='))
      ?.slice(name.length + 1);

  async function takeHandoff() {
    const value = cookie(HANDOFF);
    clearHandoff();
    if (value) {
      try {
        const pairing = JSON.parse(new TextDecoder().decode(T.unb64(value)));
        if (pairing.space && pairing.key && pairing.secret) await T.savePairing(pairing);
      } catch {
        /* Fall through to the welcome screen. */
      }
    }
    location.replace('/');
  }

  // ---------------------------------------------------------------- screens

  function welcome(note) {
    show(
      handheld
        ? {
            title: 'Abralo on your phone',
            lede: 'On your computer, open Abralo and choose <strong>Connect your phone</strong>. Then scan the code with this phone’s camera. Invited to a team? Open the link you were sent.',
            note,
          }
        : {
            title: 'Abralo',
            lede: 'Invited to a team? Open the link you were sent. To use your own Abralo from here, open it on the computer it runs on and choose <strong>Connect your phone</strong>.',
            note,
          },
    );
  }

  async function pair() {
    let invite;
    try {
      invite = T.decodeInvite(location.hash);
    } catch (error) {
      history.replaceState(null, '', '/');
      return welcome(error.message);
    }
    // The code holds this pairing's keys: keep it out of history and screenshots of the address bar.
    history.replaceState(null, '', '/pair');
    const computer = escape(invite.n || 'your computer');
    if (invite.r.replace(/\/$/, '') !== location.origin)
      return show({ title: 'Wrong address', lede: 'This code belongs to a different Abralo relay.', error: 'Scan the code again from your computer.' });
    show({ title: 'Connecting', lede: `to <strong>${computer}</strong>`, status: 'Setting up a private connection' });
    let pairing;
    try {
      pairing = await T.join(invite);
      await T.savePairing(pairing);
      await serviceWorker();
      const res = await T.call(pairing, { method: 'GET', path: '', headers: {}, hello: { name: deviceName() } });
      if (res.status !== 204) throw new Error(`The computer running Abralo did not accept this ${here}.`);
      if (ios && !standalone) leaveForHomeScreen(pairing);
      connected(computer);
    } catch (error) {
      // The link is already used up at the relay, so keep this connection and finish
      // joining by ourselves as soon as the computer running Abralo is back.
      if (pairing && error && error.offline) {
        pairing.helloPending = deviceName();
        await T.savePairing(pairing).catch(() => {});
        return waiting(pairing);
      }
      await T.forgetPairing().catch(() => {});
      show({
        title: 'Couldn’t connect',
        lede: error && error.offline ? 'The computer running Abralo seems to be asleep. Once it’s awake, ask for a new link or code.' : escape(error.message || 'Something went wrong.'),
        primary: { label: 'Try again', run: () => location.replace('/') },
        note: 'Each link or code works once.',
      });
    }
  }

  function connected(computer) {
    const open = { label: 'Open Abralo', run: () => location.replace('/') };
    if (ios && !standalone)
      return show({
        title: 'Connected',
        lede: `This iPhone can now reach <strong>${computer}</strong>.`,
        status: 'Connected',
        tone: 'done',
        steps: [`Tap ${SHARE_ICON} Share below`, 'Choose <strong>Add to Home Screen</strong>', 'Open Abralo from your Home Screen'],
        note: 'On your Home Screen, Abralo opens full screen and can tell you when an agent needs you.',
        secondary: { label: 'Continue in Safari', run: open.run },
      });
    if (installPrompt && !standalone)
      return show({
        title: 'Connected',
        lede: `This ${here} can now reach <strong>${computer}</strong>.`,
        status: 'Connected',
        tone: 'done',
        primary: {
          label: 'Add to Home Screen',
          run: async () => {
            installPrompt.prompt();
            await installPrompt.userChoice.catch(() => {});
            open.run();
          },
        },
        secondary: open,
      });
    show({ title: 'Connected', lede: `This ${here} can now reach <strong>${computer}</strong>.`, status: 'Connected', tone: 'done', primary: open });
  }

  let polling;
  async function waiting(pairing) {
    // Titles are set as text; only the sentences below are HTML.
    const name = pairing.computer || 'Your computer';
    const computer = escape(name);
    const check = async () => {
      const state = await T.status(pairing);
      if (state.paired === false) return disconnected(pairing);
      if (state.online && pairing.helloPending) {
        try {
          const res = await T.call(pairing, { method: 'GET', path: '', headers: {}, hello: { name: pairing.helloPending } });
          if (res.status !== 204) throw new Error(`The computer running Abralo did not accept this ${here}.`);
          delete pairing.helloPending;
          await T.savePairing(pairing);
        } catch (error) {
          if (error && (error.offline || error.timeout)) return;
          clearInterval(polling);
          await T.forgetPairing().catch(() => {});
          return welcome(escape(error.message || 'Something went wrong.'));
        }
      }
      if (state.online) {
        clearInterval(polling);
        // Reload once into Abralo; if that still fails, stay here rather than loop.
        const tries = Number(sessionStorage.getItem('abralo-reload') || 0);
        if (tries < 2) {
          sessionStorage.setItem('abralo-reload', String(tries + 1));
          return location.reload();
        }
        sessionStorage.removeItem('abralo-reload');
        return show({
          title: 'Almost there',
          lede: `${computer} is awake but Abralo didn’t answer.`,
          primary: { label: 'Try again', run: () => location.reload() },
          note: 'If Abralo is restarting, give it a moment.',
        });
      }
      sessionStorage.removeItem('abralo-reload');
      show({
        title: state.unreachable ? 'No connection' : `${name} is asleep`,
        lede: state.unreachable
          ? `This ${here} is offline. Abralo will reconnect when it’s back.`
          : pairing.helloPending
            ? 'You’ll join as soon as the computer running Abralo wakes. You can leave this page open, or come back to it later.'
            : 'Abralo will reconnect as soon as it wakes. Your agents carry on while it’s awake.',
        status: state.unreachable ? 'Waiting for a connection' : `Waiting for ${name}`,
        tone: 'asleep',
        note: state.unreachable ? '' : 'While it’s plugged in, Abralo keeps it awake as long as agents are working.',
      });
    };
    await check();
    clearInterval(polling);
    polling = setInterval(check, 5000);
    addEventListener('online', check);
    document.addEventListener('visibilitychange', () => document.visibilityState === 'visible' && check());
  }

  async function disconnected(pairing) {
    clearInterval(polling);
    await T.forgetPairing().catch(() => {});
    welcome(`This ${here} was disconnected from ${pairing.computer || 'your computer'}. Ask for a new link or code to connect again.`);
  }

  async function main() {
    if (!T.supported() || !('serviceWorker' in navigator) || !window.isSecureContext)
      return show({
        title: 'Update to use Abralo',
        lede: `Abralo needs a recent version of Safari, Chrome, Edge or Firefox on this ${here}.`,
      });
    if (location.pathname === '/pair-handoff') return takeHandoff();
    if (location.pathname === '/pair' && location.hash.length > 1) return pair();
    const pairing = await T.loadPairing().catch(() => null);
    if (!pairing) {
      if (cookie('abralo_handoff')) {
        // First launch from the Home Screen: pick up the pairing made in Safari.
        show({ title: 'Opening Abralo', status: 'Connecting' });
        await serviceWorker();
        return location.replace('/pair-handoff');
      }
      return welcome();
    }
    if (location.pathname === '/pair') history.replaceState(null, '', '/');
    show({ title: 'Opening Abralo', status: 'Connecting' });
    await serviceWorker();
    navigator.serviceWorker.addEventListener('message', (event) => {
      if (event.data?.type === 'abralo-unpaired') disconnected(pairing);
    });
    return waiting(pairing);
  }

  main().catch((error) => show({ title: 'Something went wrong', lede: escape(error.message || String(error)), primary: { label: 'Try again', run: () => location.reload() } }));
})();
