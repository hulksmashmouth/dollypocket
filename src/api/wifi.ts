// Client for server/wifi-server.mjs (reached through the web server's /wifi
// forwarding). Every failure comes back as a WifiError whose message is safe
// to show to a non-technical person as-is.

export class WifiError extends Error {
  constructor(
    message: string,
    public code: string,
    public stayedOn?: string | null
  ) {
    super(message);
  }
}

export interface WifiStatus {
  canChange: boolean;
  radio: 'enabled' | 'disabled';
  connected: boolean;
  connecting: boolean;
  ssid: string | null;
  signal: number | null;
  address: string | null;
}

export interface WifiNetwork {
  ssid: string;
  signal: number;
  // 'enterprise' = needs a username as well as a password (work/school).
  kind: 'open' | 'password' | 'enterprise';
  saved: boolean;
  active: boolean;
}

const HELPER_DOWN =
  "Dolly Pocket's Wi-Fi helper isn't running, so I can't see or change Wi-Fi. Whoever set up this Pi needs to finish the Wi-Fi setup.";

async function call<T>(url: string, init?: RequestInit, timeoutMs = 15000): Promise<T> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  let res: Response;
  try {
    res = await fetch(url, { ...init, signal: controller.signal });
  } catch {
    // The page itself can't be reached, or the request took far too long.
    throw new WifiError("I couldn't reach Dolly Pocket's Wi-Fi helper. Try again in a moment.", 'unreachable');
  } finally {
    clearTimeout(timer);
  }
  let body: any = null;
  try {
    body = await res.json();
  } catch {
    // Not JSON: the web server answers 502 with plain text when nothing is listening.
  }
  if (res.ok) return body as T;
  if (!body?.error) {
    throw new WifiError(res.status === 502 || res.status === 404 ? HELPER_DOWN : 'Something went wrong with Wi-Fi settings.', 'helper_down');
  }
  throw new WifiError(body.error.message, body.error.code, body.error.stayedOn);
}

export function getWifiStatus(wifiUrl: string): Promise<WifiStatus> {
  return call(`${wifiUrl}/status`);
}

export async function listWifiNetworks(wifiUrl: string, rescan: boolean): Promise<WifiNetwork[]> {
  const { networks } = await call<{ networks: WifiNetwork[] }>(`${wifiUrl}/networks${rescan ? '?rescan=1' : ''}`, undefined, 25000);
  return networks;
}

function post<T>(wifiUrl: string, path: string, body: object, timeoutMs: number): Promise<T> {
  return call(
    `${wifiUrl}${path}`,
    { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) },
    timeoutMs
  );
}

// Joining can take a good half minute (the helper gives up at ~35s).
export function connectWifi(wifiUrl: string, req: { ssid: string; password?: string; hidden?: boolean }): Promise<WifiStatus> {
  return post(wifiUrl, '/connect', req, 60000);
}

export function forgetWifi(wifiUrl: string, ssid: string): Promise<unknown> {
  return post(wifiUrl, '/forget', { ssid }, 20000);
}
