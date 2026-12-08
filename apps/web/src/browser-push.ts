import { api } from './api';

/** Subscribes this browser (or paired phone) to Abralo's alerts, replacing a subscription made with an old key. */
export async function ensureBrowserNotificationSubscription(publicKey: string) {
  const registration = await navigator.serviceWorker.register('/sw.js');
  await navigator.serviceWorker.ready;
  const padding = '='.repeat((4 - (publicKey.length % 4)) % 4);
  const expectedKey = Uint8Array.from(
    atob((publicKey + padding).replace(/-/g, '+').replace(/_/g, '/')),
    (character) => character.charCodeAt(0),
  );
  let subscription = await registration.pushManager.getSubscription();
  if (subscription) {
    const currentKey = subscription.options.applicationServerKey;
    const bytes = currentKey ? new Uint8Array(currentKey as ArrayBuffer) : null;
    const sameKey =
      bytes?.length === expectedKey.length &&
      bytes.every((byte, index) => byte === expectedKey[index]);
    if (!sameKey) {
      await api('/notifications/subscribe', { endpoint: subscription.endpoint }, 'DELETE');
      if (!(await subscription.unsubscribe()))
        throw new Error('Could not replace the browser notification subscription.');
      subscription = null;
    }
  }
  subscription ??= await registration.pushManager.subscribe({
    userVisibleOnly: true,
    applicationServerKey: expectedKey,
  });
  await api('/notifications/subscribe', subscription.toJSON());
  window.dispatchEvent(new Event('workspace-notification-channel'));
}
