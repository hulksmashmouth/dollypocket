// Exercises server/wifi-server.mjs (against fake-nmcli.mjs) and the /wifi
// guard in server/static-server.mjs. Run: node --test server/test/wifi.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, chmodSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import http from 'node:http';

const here = dirname(fileURLToPath(import.meta.url));
const dir = mkdtempSync(join(tmpdir(), 'wifitest-'));
const stateFile = join(dir, 'state.json');
chmodSync(join(here, 'fake-nmcli.mjs'), 0o755);
symlinkSync(join(here, 'fake-nmcli.mjs'), join(dir, 'nmcli'));

const initial = () => ({
  log: [],
  active: 'u-home',
  profiles: [
    { uuid: 'u-home', name: 'Home', ssid: 'Home', psk: 'homepass123' },
    { uuid: 'u-cafe', name: 'Cafe', ssid: 'Cafe', psk: 'oldcafepass' },
  ],
  networks: [
    { ssid: 'Home', signal: 80, security: 'WPA2', psk: 'homepass123' },
    { ssid: 'Cafe', signal: 55, security: 'WPA2', psk: 'cafepass123' },
    { ssid: 'Library', signal: 40, security: '--' },
    { ssid: 'Corp', signal: 30, security: 'WPA2 802.1X' },
    { ssid: 'Weird:Name\\x', signal: 20, security: 'WPA2', psk: 'weirdpass1' },
    { ssid: 'NoDhcp', signal: 20, security: 'WPA2', psk: 'dhcpdhcp1', noDhcp: true },
    { ssid: 'Far', signal: 5, security: 'WPA2', psk: 'farfarfar', timeout: true },
  ],
  hidden: [{ ssid: 'Secret', signal: 50, security: 'WPA2', psk: 'secretpass' }],
});
const reset = (over = {}) => {
  writeFileSync(stateFile, JSON.stringify({ ...initial(), ...over }));
  writeFileSync(`${stateFile}.log`, '');
};
const state = () => ({ ...JSON.parse(readFileSync(stateFile, 'utf8')), log: readFileSync(`${stateFile}.log`, 'utf8').split('\n') });

function req(port, method, path, { body, headers = {}, host } = {}) {
  return new Promise((resolve, reject) => {
    const data = body === undefined ? undefined : JSON.stringify(body);
    const r = http.request(
      { host: '127.0.0.1', port, method, path, headers: { ...(data ? { 'Content-Type': 'application/json' } : {}), ...(host ? { Host: host } : {}), ...headers } },
      (res) => {
        let t = '';
        res.on('data', (c) => (t += c));
        res.on('end', () => resolve({ status: res.statusCode, body: t ? JSON.parse(t) : null }));
      }
    );
    r.on('error', reject);
    r.end(data);
  });
}

const procs = [];
function start(script, env) {
  const p = spawn('node', [join(here, '..', script)], { env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'inherit'] });
  procs.push(p);
  return new Promise((res) => p.stdout.once('data', () => { p.stdout.resume(); res(p); }));
}
test.after(() => procs.forEach((p) => { p.kill(); p.stdout.destroy(); }));

const WIFI = 18437;
const WEB = 18080;
let wifiReady;
test.before(async () => {
  reset();
  const env = { PATH: `${dir}:${process.env.PATH}`, FAKE_NM_STATE: stateFile, WIFI_RESCAN_WAIT_MS: '10', WIFI_CONNECT_TIMEOUT: '5' };
  await start('wifi-server.mjs', { ...env, PORT: String(WIFI) });
  await start('static-server.mjs', { PORT: String(WEB), WIFI_PORT: String(WIFI) });
  wifiReady = true;
});

const LOCAL = { 'x-dollypocket-local': 'yes' };

test('status and networks', async () => {
  reset();
  const s = await req(WIFI, 'GET', '/status');
  assert.equal(s.body.ssid, 'Home');
  assert.equal(s.body.connected, true);
  assert.equal(s.body.address, '192.168.1.42');
  assert.equal(s.body.canChange, false);
  const n = await req(WIFI, 'GET', '/networks?rescan=1');
  const by = Object.fromEntries(n.body.networks.map((x) => [x.ssid, x]));
  assert.equal(n.body.networks[0].ssid, 'Home');
  assert.equal(by.Home.active, true);
  assert.equal(by.Cafe.saved, true);
  assert.equal(by.Library.kind, 'open');
  assert.equal(by.Corp.kind, 'enterprise');
  assert.ok(by['Weird:Name\\x'], 'escaped terse SSID round-trips');
  assert.ok(state().log.includes('rescan'));
});

test('connect refused unless kiosk-local (direct to helper)', async () => {
  reset();
  const r = await req(WIFI, 'POST', '/connect', { body: { ssid: 'Library' } });
  assert.equal(r.status, 403);
  assert.equal(r.body.error.code, 'remote_not_allowed');
});

test('connect: open network, saved network, password required', async () => {
  reset();
  assert.equal((await req(WIFI, 'POST', '/connect', { headers: LOCAL, body: { ssid: 'Library' } })).body.ssid, 'Library');
  const saved = await req(WIFI, 'POST', '/connect', { headers: LOCAL, body: { ssid: 'Home' } });
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  assert.equal(saved.body.ssid, 'Home');
  const need = await req(WIFI, 'POST', '/connect', { headers: LOCAL, body: { ssid: 'Weird:Name\\x' } });
  assert.equal(need.body.error.code, 'password_required');
});

test('connect: correct password replaces the old saved profile', async () => {
  reset();
  const r = await req(WIFI, 'POST', '/connect', { headers: LOCAL, body: { ssid: 'Cafe', password: 'cafepass123' } });
  assert.equal(r.status, 200);
  assert.equal(r.body.ssid, 'Cafe');
  const cafes = state().profiles.filter((p) => p.ssid === 'Cafe');
  assert.equal(cafes.length, 1);
  assert.equal(cafes[0].psk, 'cafepass123');
  // the password reaches nmcli as its `password` argument, with no --ask
  assert.ok(state().log.some((l) => /device wifi connect Cafe password <pw> ifname/.test(l)));
  assert.ok(!state().log.some((l) => l.includes('--ask')));
});

test('connect: wrong password rolls back and stays on old network', async () => {
  reset();
  const r = await req(WIFI, 'POST', '/connect', { headers: LOCAL, body: { ssid: 'Cafe', password: 'nopenope1' } });
  assert.equal(r.status, 401);
  assert.equal(r.body.error.code, 'wrong_password');
  assert.equal(r.body.error.stayedOn, 'Home');
  const st = state();
  assert.equal(st.active, 'u-home');
  assert.deepEqual(st.profiles.map((p) => p.uuid).sort(), ['u-cafe', 'u-home']); // failed profile removed, old kept
});

test('connect: other failures', async () => {
  reset();
  const go = (b) => req(WIFI, 'POST', '/connect', { headers: LOCAL, body: b });
  assert.equal((await go({ ssid: 'Gone' })).body.error.code, 'not_found');
  assert.equal((await go({ ssid: 'Far', password: 'wrongwrong' })).body.error.code, 'timeout');
  assert.equal((await go({ ssid: 'NoDhcp', password: 'dhcpdhcp1' })).body.error.code, 'no_address');
  assert.equal((await go({ ssid: 'Cafe', password: 'short' })).body.error.code, 'bad_password_length');
  assert.equal((await go({ ssid: 'x'.repeat(40) })).status, 400);
  assert.equal((await go({ ssid: 'Cafe', password: 'bad\npassword' })).status, 400);
  assert.equal((await go({ ssid: 'Corp' })).body.error.code, 'enterprise');
  assert.equal((await go({ ssid: 'Secret', password: 'secretpass', hidden: true })).body.ssid, 'Secret');
  reset({ noPrivs: true });
  assert.equal((await go({ ssid: 'Library' })).body.error.code, 'not_authorized');
});

test('forget', async () => {
  reset();
  assert.equal((await req(WIFI, 'POST', '/forget', { headers: LOCAL, body: { ssid: 'Cafe' } })).status, 200);
  assert.equal((await req(WIFI, 'POST', '/forget', { headers: LOCAL, body: { ssid: 'Cafe' } })).body.error.code, 'not_saved');
});

test('static-server guard: kiosk vs tailscale/LAN-looking requests', async () => {
  reset();
  const post = (extra) => req(WEB, 'POST', '/wifi/connect', { body: { ssid: 'Library' }, ...extra });
  const kiosk = { host: `127.0.0.1:${WEB}`, headers: { Origin: `http://127.0.0.1:${WEB}` } };
  assert.equal((await post(kiosk)).status, 200);
  // spoofed local header from the client is stripped; GET reports canChange false for tailscale
  const ts = await req(WEB, 'GET', '/wifi/status', { host: 'pi.tail1234.ts.net', headers: { 'x-dollypocket-local': 'yes', 'Tailscale-User-Login': 'a@b' } });
  assert.equal(ts.body.canChange, false);
  assert.equal((await req(WEB, 'GET', '/wifi/status', kiosk)).body.canChange, true);
  // tailnet client sending Host: 127.0.0.1 still carries Tailscale/forwarded headers
  assert.equal((await post({ ...kiosk, headers: { ...kiosk.headers, 'X-Forwarded-For': '100.1.2.3' } })).status, 403);
  assert.equal((await post({ ...kiosk, headers: { ...kiosk.headers, 'Tailscale-User-Login': 'a@b' } })).status, 403);
  // other Host (rebinding / LAN name)
  assert.equal((await post({ host: 'evil.example', headers: { Origin: 'http://evil.example' } })).status, 403);
  // cross-site origin / missing origin / non-JSON
  assert.equal((await post({ host: kiosk.host, headers: { Origin: 'http://evil.example' } })).body.error.code, 'bad_origin');
  assert.equal((await post({ host: kiosk.host })).body.error.code, 'bad_origin');
  assert.equal((await post({ host: kiosk.host, headers: { ...kiosk.headers, 'Content-Type': 'text/plain' } })).status, 415);
});

test('helper down -> 502 through static server', async () => {
  const p = await start('static-server.mjs', { PORT: String(WEB + 1), WIFI_PORT: '18999' });
  const r = await new Promise((resolve) => http.get({ port: WEB + 1, host: '127.0.0.1', path: '/wifi/status' }, (res) => { res.resume(); resolve(res.statusCode); }));
  assert.equal(r, 502);
  p.kill();
});
