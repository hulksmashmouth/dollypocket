#!/usr/bin/env node
// Dolly Pocket Wi-Fi helper: lets the app list nearby Wi-Fi networks, show the
// current one, and join another, by driving NetworkManager's `nmcli`.
//
// It listens on 127.0.0.1 only. server/static-server.mjs forwards /wifi to it
// and decides whether a request came from the kiosk's own screen (see
// `X-Dollypocket-Local` below). Changing the Pi's network is a big deal, so:
//   - Reading (status, network list) is open to anyone who can open the app.
//   - Changing (connect, forget) is only done for the kiosk's own screen. A
//     phone on the tailnet or someone on the home LAN gets "use the Pi's
//     screen" instead.
//   - Everything is run via spawn with an argument list, never a shell, and
//     SSIDs/passwords are validated first. Passwords are never logged. They
//     go to nmcli as an argument (`password …`), so for the few seconds a
//     join takes, any account logged into the Pi could see it with `ps` (on
//     the kiosk that's only its owner, who has sudo anyway). (`--ask` with the password on stdin hid it from `ps`,
//     but nmcli then waits on stdin for a second answer whenever a password
//     is rejected, so a wrong password hung until the timeout and joins with
//     the right one failed on the real Pi too.)
//
// Needs no root, but NetworkManager's polkit policy won't let a system service
// change connections, so deploy/pi/50-dollypocket-wifi.rules grants this
// service's dedicated user exactly that (see deploy/pi/README.md).
//
// Endpoints (relative to /wifi):
//   GET  /status                    current connection
//   GET  /networks[?rescan=1]       nearby networks
//   POST /connect {ssid,password?,hidden?}
//   POST /forget  {ssid}
//   GET  /health

import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const PORT = Number(process.env.PORT ?? 11437);
const NMCLI = process.env.NMCLI ?? 'nmcli';
const CONNECT_TIMEOUT_S = Number(process.env.WIFI_CONNECT_TIMEOUT ?? 35);
const MAX_BODY = 4096;

class WifiError extends Error {
  constructor(code, message, status = 400, extra = {}) {
    super(message);
    this.code = code;
    this.status = status;
    this.extra = extra;
  }
}

// ---------------------------------------------------------------- nmcli ----

// Runs nmcli with an argument list (no shell). `input` is written to stdin.
function nmcli(args, { input, timeoutMs = 20000 } = {}) {
  return new Promise((resolve, reject) => {
    // LC_ALL=C keeps nmcli's messages in English so the matching below works.
    const child = spawn(NMCLI, args, {
      env: { ...process.env, LC_ALL: 'C', LANG: 'C' },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGKILL');
    }, timeoutMs);
    child.stdout.on('data', (d) => (stdout += d));
    child.stderr.on('data', (d) => (stderr += d));
    child.on('error', (err) => {
      clearTimeout(timer);
      if (err.code === 'ENOENT') {
        reject(new WifiError('no_networkmanager', 'This device does not use NetworkManager for Wi-Fi.', 503));
      } else {
        reject(err);
      }
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code: timedOut ? 124 : code, stdout, stderr, timedOut });
    });
    child.stdin.on('error', () => {});
    child.stdin.end(input ?? '');
  });
}

// nmcli's terse (-t) output separates fields with ':' and escapes literal ':'
// and '\' in values with a backslash.
export function splitTerse(line) {
  const fields = [];
  let cur = '';
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '\\' && i + 1 < line.length) {
      cur += line[++i];
    } else if (ch === ':') {
      fields.push(cur);
      cur = '';
    } else {
      cur += ch;
    }
  }
  fields.push(cur);
  return fields;
}

const lines = (s) => s.split('\n').filter((l) => l.length > 0);

// ------------------------------------------------------------- queries ----

async function findWifiDevice() {
  const r = await nmcli(['-t', '-f', 'DEVICE,TYPE,STATE,CONNECTION', 'device', 'status']);
  if (r.code !== 0) throw new WifiError('nm_unavailable', 'Wi-Fi settings are not available right now.', 503);
  for (const line of lines(r.stdout)) {
    const [device, type, state, connection] = splitTerse(line);
    if (type === 'wifi') return { device, state, connection: connection || null };
  }
  throw new WifiError('no_wifi_device', 'This device has no Wi-Fi adapter.', 404);
}

async function savedWifiProfiles() {
  const r = await nmcli(['-t', '-f', 'UUID,TYPE', 'connection', 'show']);
  if (r.code !== 0) return [];
  const uuids = lines(r.stdout)
    .map(splitTerse)
    .filter(([, type]) => type === '802-11-wireless')
    .map(([uuid]) => uuid);
  const profiles = await Promise.all(
    uuids.map(async (uuid) => {
      const s = await nmcli(['-g', '802-11-wireless.ssid', 'connection', 'show', 'uuid', uuid]);
      return s.code === 0 ? { uuid, ssid: s.stdout.replace(/\n$/, '') } : null;
    })
  );
  return profiles.filter(Boolean);
}

function kindOf(security) {
  if (/802\.1X/i.test(security)) return 'enterprise';
  if (!security || security === '--' || /^OWE/i.test(security)) return 'open';
  return 'password';
}

async function listNetworks(device, { rescan }) {
  if (rescan) {
    // NetworkManager refuses rescans that come too quickly after the last one;
    // that's fine, the cached results are recent enough then.
    await nmcli(['device', 'wifi', 'rescan', 'ifname', device], { timeoutMs: 8000 });
    await new Promise((r) => setTimeout(r, Number(process.env.WIFI_RESCAN_WAIT_MS ?? 3000)));
  }
  const r = await nmcli(
    ['-t', '-f', 'IN-USE,SSID,SIGNAL,SECURITY', 'device', 'wifi', 'list', 'ifname', device, '--rescan', 'no'],
    { timeoutMs: 10000 }
  );
  if (r.code !== 0) throw new WifiError('scan_failed', "Couldn't look for networks right now.", 502);
  const saved = new Set((await savedWifiProfiles()).map((p) => p.ssid));
  const bySsid = new Map();
  for (const line of lines(r.stdout)) {
    const [inUse, ssid, signal, security] = splitTerse(line);
    if (!ssid) continue; // hidden networks broadcast no name
    const net = {
      ssid,
      signal: Math.max(0, Math.min(100, Number(signal) || 0)),
      kind: kindOf(security),
      saved: saved.has(ssid),
      active: inUse === '*',
    };
    const prev = bySsid.get(ssid);
    // Several access points can share one name: keep the strongest, but never
    // lose the "connected" flag.
    if (!prev) bySsid.set(ssid, net);
    else bySsid.set(ssid, { ...(net.signal > prev.signal ? net : prev), active: prev.active || net.active });
  }
  return [...bySsid.values()].sort((a, b) => Number(b.active) - Number(a.active) || b.signal - a.signal);
}

async function getStatus(canChange) {
  const radio = await nmcli(['radio', 'wifi']);
  const dev = await findWifiDevice();
  const out = {
    canChange,
    device: dev.device,
    radio: radio.stdout.trim() === 'disabled' ? 'disabled' : 'enabled',
    state: dev.state,
    connected: dev.state === 'connected',
    connecting: /^(connecting|prepare|config|need-auth|ip-config|ip-check|secondaries)/.test(dev.state),
    ssid: null,
    signal: null,
    address: null,
  };
  if (out.connected) {
    const show = await nmcli(['-g', 'GENERAL.CON-UUID,IP4.ADDRESS', 'device', 'show', dev.device]);
    const [uuid, addr] = lines(show.stdout).length >= 1 ? show.stdout.split('\n') : [];
    if (uuid) {
      const s = await nmcli(['-g', '802-11-wireless.ssid', 'connection', 'show', 'uuid', uuid]);
      if (s.code === 0) out.ssid = s.stdout.replace(/\n$/, '') || null;
    }
    out.address = addr ? addr.split('|')[0].split('/')[0] || null : null;
    try {
      const nets = await listNetworks(dev.device, { rescan: false });
      const cur = nets.find((n) => n.active) ?? nets.find((n) => n.ssid === out.ssid);
      if (cur) {
        out.signal = cur.signal;
        out.ssid ??= cur.ssid;
      }
    } catch {
      // The signal strength is a nicety; the connection itself is known.
    }
  }
  return out;
}

// ------------------------------------------------------------- actions ----

// nmcli's complaint -> something a non-technical person can act on.
export function classifyFailure(stderr, { hadPassword, timedOut }) {
  const text = stderr || '';
  if (/No network with SSID/i.test(text)) {
    return new WifiError(
      'not_found',
      "I can't find that network any more. It may be out of range or switched off. Try Scan again.",
      404
    );
  }
  if (/not authorized|insufficient privileges|org\.freedesktop\.NetworkManager\.[\w.-]+/i.test(text)) {
    return new WifiError(
      'not_authorized',
      "This Pi isn't set up to change Wi-Fi yet. Whoever installed Dolly Pocket needs to finish the Wi-Fi setup (see deploy/pi/README.md).",
      403
    );
  }
  if (/Wi-?Fi is disabled|wireless is disabled|rfkill|radio.*(off|disabled)/i.test(text)) {
    return new WifiError('wifi_off', 'Wi-Fi is switched off on this Pi.', 409);
  }
  if (/IP configuration|ip-config|DHCP/i.test(text)) {
    return new WifiError(
      'no_address',
      "I joined the network but it didn't give me an address, so the internet won't work. Try again, or try a different network.",
      502
    );
  }
  if (/Secrets were required|no secrets|supplicant|802-1X|Wrong password|authentication/i.test(text)) {
    return new WifiError(
      'wrong_password',
      hadPassword
        ? "That password didn't work. Check it and try again. Capital letters matter."
        : 'This network needs a password.',
      hadPassword ? 401 : 400
    );
  }
  if (timedOut || /Timeout expired|timed out/i.test(text)) {
    return new WifiError(
      'timeout',
      hadPassword
        ? "I couldn't connect in time. The password may be wrong, or the signal may be too weak. Check the password, or move closer to the router."
        : "I couldn't connect in time. The signal may be too weak. Try moving closer to the router.",
      504
    );
  }
  return new WifiError('failed', "I couldn't connect to that network. Please try again.", 502);
}

export function validateSsid(ssid) {
  if (typeof ssid !== 'string' || ssid.length === 0) throw new WifiError('bad_request', 'Pick a network first.');
  if (Buffer.byteLength(ssid, 'utf8') > 32) throw new WifiError('bad_request', 'A network name can be at most 32 characters.');
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(ssid)) throw new WifiError('bad_request', 'That network name has characters I cannot use.');
}

export function validatePassword(password) {
  if (typeof password !== 'string') throw new WifiError('bad_request', 'The password is not valid.');
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(password)) throw new WifiError('bad_request', 'The password has characters I cannot use.');
  const isHexKey = /^[0-9a-fA-F]{64}$/.test(password);
  const len = Buffer.byteLength(password, 'utf8');
  if (!isHexKey && (len < 8 || len > 63)) {
    throw new WifiError('bad_password_length', 'A Wi-Fi password is between 8 and 63 characters. Check yours and try again.');
  }
}

let busy = false;

async function connect({ ssid, password, hidden }) {
  validateSsid(ssid);
  const hasPassword = typeof password === 'string' && password.length > 0;
  if (hasPassword) validatePassword(password);

  if (busy) throw new WifiError('busy', 'Already working on a Wi-Fi change. Give it a moment.', 409);
  busy = true;
  try {
    const dev = await findWifiDevice();
    if (dev.state === 'unavailable') {
      const radio = await nmcli(['radio', 'wifi']);
      if (radio.stdout.trim() === 'disabled') throw new WifiError('wifi_off', 'Wi-Fi is switched off on this Pi.', 409);
    }
    const profiles = await savedWifiProfiles();
    const mine = profiles.filter((p) => p.ssid === ssid);
    const prev = (await nmcli(['-g', 'GENERAL.CON-UUID', 'device', 'show', dev.device])).stdout.trim() || null;
    const waitArgs = ['--wait', String(CONNECT_TIMEOUT_S)];
    const timeoutMs = (CONNECT_TIMEOUT_S + 10) * 1000;

    let result;
    let createdNew = false;
    if (!hasPassword && mine.length > 0 && !hidden) {
      // A saved network: just switch to it.
      result = await nmcli([...waitArgs, 'connection', 'up', 'uuid', mine[0].uuid, 'ifname', dev.device], { timeoutMs });
    } else {
      if (!hasPassword && !hidden) {
        // An unsaved network without a password only works if it's open.
        const nets = await listNetworks(dev.device, { rescan: false });
        const net = nets.find((n) => n.ssid === ssid);
        if (net?.kind === 'enterprise') {
          throw new WifiError(
            'enterprise',
            'This is a work or school network that needs a username as well. I can only join networks with just a password.'
          );
        }
        if (net && net.kind === 'password') throw new WifiError('password_required', 'This network needs a password.');
      }
      createdNew = true;
      const args = [...waitArgs, 'device', 'wifi', 'connect', ssid];
      if (hasPassword) args.push('password', password);
      args.push('ifname', dev.device);
      if (hidden) args.push('hidden', 'yes');
      // No --ask: with no one to ask, a rejected password fails straight away
      // ("Secrets were required") instead of waiting out the timeout.
      result = await nmcli(args, { timeoutMs });
    }

    if (result.code === 0) {
      if (createdNew) {
        // Replace older saved copies of this network so a new password wins and
        // profiles don't pile up. The new profile has a different UUID.
        const after = await savedWifiProfiles();
        const newest = after.filter((p) => p.ssid === ssid && !mine.some((m) => m.uuid === p.uuid));
        if (newest.length > 0) {
          for (const old of mine) await nmcli(['connection', 'delete', 'uuid', old.uuid]);
        }
      }
      return await getStatus(true);
    }

    const failure = classifyFailure(result.stderr, { hadPassword: hasPassword, timedOut: result.timedOut });
    if (createdNew) {
      // Don't keep a profile that never worked (it would keep the wrong password).
      const after = await savedWifiProfiles();
      for (const p of after.filter((p) => p.ssid === ssid && !mine.some((m) => m.uuid === p.uuid))) {
        await nmcli(['connection', 'delete', 'uuid', p.uuid]);
      }
    }
    // Get back onto the network we were on, if any.
    if (prev) {
      const back = await nmcli(['--wait', '15', 'connection', 'up', 'uuid', prev, 'ifname', dev.device], { timeoutMs: 25000 });
      failure.extra.stayedOn = back.code === 0 ? (await getStatus(true).catch(() => null))?.ssid ?? null : null;
    }
    throw failure;
  } finally {
    busy = false;
  }
}

async function forget({ ssid }) {
  validateSsid(ssid);
  const mine = (await savedWifiProfiles()).filter((p) => p.ssid === ssid);
  if (mine.length === 0) throw new WifiError('not_saved', "I don't have that network saved.", 404);
  for (const p of mine) {
    const r = await nmcli(['connection', 'delete', 'uuid', p.uuid]);
    if (r.code !== 0) throw classifyFailure(r.stderr, { hadPassword: false });
  }
  return { forgotten: ssid };
}

// ---------------------------------------------------------------- http ----

function send(res, status, body) {
  const data = JSON.stringify(body);
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(data);
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    if (!/^application\/json\b/i.test(req.headers['content-type'] ?? '')) {
      return reject(new WifiError('bad_request', 'Expected JSON.', 415));
    }
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > MAX_BODY) {
        reject(new WifiError('bad_request', 'Request too large.', 413));
        req.destroy();
      } else chunks.push(c);
    });
    req.on('end', () => {
      try {
        const v = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        if (v === null || typeof v !== 'object' || Array.isArray(v)) throw new Error();
        resolve(v);
      } catch {
        reject(new WifiError('bad_request', 'Expected a JSON object.'));
      }
    });
    req.on('error', reject);
  });
}

export function createWifiServer() {
  return createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? '/', 'http://x');
      // Only the static server (which checks who is really asking) sets this.
      // It strips any copy a client sends. This listens on loopback only.
      const canChange = req.headers['x-dollypocket-local'] === 'yes';
      const route = `${req.method} ${url.pathname}`;

      if (route === 'GET /health') return send(res, 200, { ok: true });
      if (route === 'GET /status') return send(res, 200, await getStatus(canChange));
      if (route === 'GET /networks') {
        const dev = await findWifiDevice();
        const networks = await listNetworks(dev.device, { rescan: url.searchParams.get('rescan') === '1' });
        return send(res, 200, { networks, canChange });
      }
      if (route === 'POST /connect' || route === 'POST /forget') {
        if (!canChange) {
          throw new WifiError(
            'remote_not_allowed',
            "For safety, Wi-Fi can only be changed on the Dolly Pocket's own screen, not from a phone or computer.",
            403
          );
        }
        const body = await readJson(req);
        if (route === 'POST /forget') return send(res, 200, await forget(body));
        const status = await connect({
          ssid: body.ssid,
          password: body.password,
          hidden: body.hidden === true,
        });
        return send(res, 200, status);
      }
      throw new WifiError('not_found', 'Not found.', 404);
    } catch (err) {
      if (err instanceof WifiError) {
        return send(res, err.status, { error: { code: err.code, message: err.message, ...err.extra } });
      }
      console.error('wifi-server error:', err?.message ?? err);
      send(res, 500, { error: { code: 'internal', message: 'Something went wrong with Wi-Fi settings.' } });
    }
  });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  createWifiServer().listen(PORT, '127.0.0.1', () => {
    console.log(`Wi-Fi helper listening on http://127.0.0.1:${PORT}`);
  });
}
