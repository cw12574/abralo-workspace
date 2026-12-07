import { Harness, type ProviderInfo } from '../../../packages/contracts/src/index.js';
import { ApiError, type Store } from './store.js';

const SETTING = 'providers.default';
const ORDER: Harness[] = ['codex', 'claude', 'opencode'];

/** The saved workspace default, if it names a known provider. */
export function savedDefaultProvider(store: Store): Harness | null {
  const parsed = Harness.safeParse(store.setting(SETTING, null));
  return parsed.success ? parsed.data : null;
}

/**
 * The provider new employees start with. A saved choice wins while it is still
 * connected; otherwise the first connected provider; otherwise the saved
 * choice (or Codex) so the form always has a sensible preselection.
 */
export function defaultProvider(store: Store, infos: ProviderInfo[]): Harness {
  const saved = savedDefaultProvider(store);
  const connected = (harness: Harness) => infos.find((p) => p.harness === harness)?.authenticated === true;
  if (saved && connected(saved)) return saved;
  return ORDER.find(connected) || saved || 'codex';
}

export function saveDefaultProvider(store: Store, harness: Harness) {
  store.set(SETTING, harness);
}

/** Record the first provider a workspace connects so later changes are explicit. */
export function rememberFirstProvider(store: Store, harness: Harness) {
  if (!savedDefaultProvider(store)) saveDefaultProvider(store, harness);
}

const labels: Record<Harness, string> = { codex: 'Codex', claude: 'Claude Code', opencode: 'OpenCode' };
let status: () => ProviderInfo[] = () => [];

/** The app registers its live provider status once; employee creation reads it synchronously. */
export function registerProviderStatus(read: () => ProviderInfo[]) {
  status = read;
}

/** Whether a provider is signed in: true, false, or null while it has not been checked yet. */
export function providerConnected(harness: Harness): boolean | null {
  return status().find((p) => p.harness === harness)?.authenticated ?? null;
}

/**
 * The provider an agent-created employee should use. The first preference that is
 * signed in wins, then the workspace default, then any signed-in provider. A model
 * only carries over with its own provider. Until providers have been checked, the
 * first preference stands.
 */
export function employeeProvider(
  store: Store,
  preferences: (Harness | string | undefined | null)[],
  model = '',
): { harness: Harness; model: string } {
  const wanted = preferences.flatMap((p) => {
    const parsed = Harness.safeParse(p);
    return parsed.success ? [parsed.data] : [];
  });
  const infos = status();
  const anyConnected = infos.some((p) => p.authenticated === true);
  const first = wanted[0] || savedDefaultProvider(store) || 'codex';
  if (!anyConnected) return { harness: first, model };
  const harness =
    wanted.find((h) => providerConnected(h) === true) || defaultProvider(store, infos);
  return { harness, model: harness === wanted[0] ? model : '' };
}

/** Explain why a person cannot pick a provider that is known to be signed out. */
export function assertProviderUsable(harness: Harness) {
  if (providerConnected(harness) === false)
    throw new ApiError(
      409,
      `${labels[harness]} isn't signed in on this computer. Sign in under Settings, then Accounts, or choose a signed-in provider.`,
    );
}
