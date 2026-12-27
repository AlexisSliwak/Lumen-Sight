import {createHash, createHmac} from 'node:crypto';

export type ServiceSettings = Record<string, string>;
export type BindController = (endpoint: string, token: string) => Promise<unknown>;

export const privateUrl = 'https://127.0.0.1:8789';

export function checkPairingExpiry(expiresAtMs: unknown): asserts expiresAtMs is number | undefined {
  // A manually supplied code has no local deadline. Only the coordinator can validate it.
  if (expiresAtMs === undefined) return;
  if (typeof expiresAtMs !== 'number' || !Number.isSafeInteger(expiresAtMs) || expiresAtMs <= Date.now()) {
    throw new Error('This pairing code expired or its expiry could not be verified. Check Controller before requesting a new one.');
  }
}

export function controllerTarget(home: string, coordinator: string): string {
  if (!home || home.trim() !== home || /[\x00-\x1f]/u.test(home)) throw new Error('Select a property first.');
  if (['http://127.0.0.1:8787', 'http://localhost:8787'].includes(coordinator)) return privateUrl;
  const url = new URL(coordinator);
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) {
    throw new Error('This controller needs a trusted HTTPS coordinator.');
  }
  return url.toString().replace(/\/+$/u, '');
}

function scope(home: string, control: string): string {
  return createHash('sha256').update(JSON.stringify([control, home])).digest('hex').slice(0, 32);
}

export function prepareController(
  data: ServiceSettings, home: string, control: string, status: string,
): {settings: ServiceSettings; switching: boolean} {
  const previous = data.HOME || data.PENDING_HOME;
  const switching = !!previous && (previous !== home || data.CONTROL !== control);
  if (switching && data.HOME) {
    throw new Error('This controller belongs to another property or coordinator. Use a separate installation.');
  }
  if (switching && !['setup needed', 'created', 'exited', 'dead'].includes(status)) {
    throw new Error('Stop the unfinished controller in Services before changing properties or coordinators.');
  }
  // Preserve the legacy volume and original keys of already installed controllers.
  const staged = data.HOME ? data : {...data, CONTROL: control, PENDING_HOME: home, EDGE_SCOPE: scope(home, control)};
  return {settings: staged, switching};
}

export function controllerEnvironment(data: ServiceSettings): ServiceSettings {
  const home = data.HOME || data.PENDING_HOME;
  if (!home) return {};
  const {EDGE_KEY, EDGE_TOKEN, CONTROL, EDGE_SCOPE} = data;
  if (!EDGE_KEY || !EDGE_TOKEN || !CONTROL || (data.HOME && data.PENDING_HOME) ||
      (data.PENDING_HOME && !EDGE_SCOPE) || (EDGE_SCOPE && EDGE_SCOPE !== scope(home, CONTROL))) {
    throw new Error('Restore the protected controller settings before continuing.');
  }
  // Each attempt for the same property recovers the same volume and keys, even
  // after an ambiguous network failure and a switch to a different property.
  // Keep the installation key material in the vault, outside each container.
  return {
    STUDIO_EXPECTED_HOME: home,
    STUDIO_EDGE_SUFFIX: EDGE_SCOPE ? '-' + EDGE_SCOPE : '',
    STUDIO_EDGE_KEY: EDGE_SCOPE ? createHmac('sha256', EDGE_KEY).update(EDGE_SCOPE).digest('base64') : EDGE_KEY,
    STUDIO_EDGE_TOKEN: EDGE_SCOPE ? createHmac('sha256', EDGE_TOKEN).update(EDGE_SCOPE).digest('base64url') : EDGE_TOKEN,
  };
}

export async function bindController(
  data: ServiceSettings | undefined, home: string, control: string, bind: BindController,
): Promise<ServiceSettings> {
  if (!data?.ENDPOINT || data.CONTROL !== control || (data.HOME || data.PENDING_HOME) !== home) {
    throw new Error('Set up this computer for the selected property and coordinator first.');
  }
  const token = controllerEnvironment(data).STUDIO_EDGE_TOKEN;
  if (!token) throw new Error('Restore the protected controller settings before continuing.');
  // This callback checks the current Owner, the HTTPS catalog and the session
  // identity. A failed check must leave the pending controller recoverable.
  await bind(data.ENDPOINT, token);
  if (data.HOME) return data;
  const confirmed: ServiceSettings = {...data, HOME: home};
  delete confirmed.PENDING_HOME;
  return confirmed;
}

export async function launchController(
  data: ServiceSettings, home: string, control: string,
  actions: {
    readonly start: () => Promise<unknown>;
    readonly save: (value: ServiceSettings, expiresAtMs?: number) => Promise<void>;
    readonly bind: BindController;
  },
  expiresAtMs?: number,
): Promise<void> {
  // Persist keys before first use. Preserve a working installation's paths
  // if Docker fails while applying a later file or endpoint change.
  if (!data.HOME) {
    checkPairingExpiry(expiresAtMs);
    await actions.save(data, expiresAtMs);
  }
  checkPairingExpiry(expiresAtMs);
  await actions.start();
  // Once launched, finish verifying and saving the binding even if the code expires.
  if (data.HOME) await actions.save(data);
  let confirmed: ServiceSettings;
  try {
    confirmed = await bindController(data, home, control, actions.bind);
  } catch {
    throw new Error('Controller verification is incomplete. Check HTTPS trust and property sync, then choose Reconnect this computer.');
  }
  if (confirmed !== data) await actions.save(confirmed);
}
