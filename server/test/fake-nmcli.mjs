#!/usr/bin/env node
// A stand-in for `nmcli` for exercising server/wifi-server.mjs without
// NetworkManager. State lives in the JSON file named by FAKE_NM_STATE.
// Not a faithful emulation; it covers the exact calls the helper makes.
import { readFileSync, writeFileSync, renameSync, appendFileSync } from 'node:fs';

const file = process.env.FAKE_NM_STATE;
const st = JSON.parse(readFileSync(file, 'utf8'));
let dirty = false;
const save = () => {
  if (!dirty) return;
  writeFileSync(`${file}.${process.pid}`, JSON.stringify(st, null, 2));
  renameSync(`${file}.${process.pid}`, file);
};
const esc = (s) => String(s).replace(/[:\\]/g, (c) => `\\${c}`);
const args = process.argv.slice(2);
const wi = args.indexOf('--wait');
if (wi >= 0) args.splice(wi, 2);
const log = (m) => appendFileSync(`${file}.log`, `${m}\n`);
const fail = (msg, code = 4) => { save(); console.error(msg); process.exit(code); };
// The password's value is left out of the log (as the real server never logs it).
const argvForLog = process.argv.slice(2).map((a, i, all) => (all[i - 1] === 'password' ? '<pw>' : a));
log(`argv: ${argvForLog.join(' ')}`);
if (st.noPrivs && /device wifi (connect|rescan)|connection (up|delete)/.test(args.join(' '))) {
  fail('Error: Failed to add/activate new connection: Not authorized to control networking.', 1);
}
const j = args.join('\u0001');
const has = (...p) => j.includes(p.join('\u0001'));
const active = () => st.profiles.find((p) => p.uuid === st.active);

if (has('device', 'status')) {
  const a = active();
  console.log(`${esc('wlan0')}:wifi:${st.active ? 'connected' : 'disconnected'}:${esc(a ? a.name : '')}`);
  console.log('p2p-dev-wlan0:wifi-p2p:disconnected:');
  console.log('eth0:ethernet:unavailable:');
} else if (args[0] === 'radio') {
  console.log(st.radio ?? 'enabled');
} else if (has('device', 'show')) {
  console.log(st.active ?? '');
  if (args.join(' ').includes('IP4.ADDRESS')) console.log(st.active ? '192.168.1.42/24' : '');
} else if (has('connection', 'show', 'uuid')) {
  const p = st.profiles.find((x) => x.uuid === args[args.indexOf('uuid') + 1]);
  if (!p) fail('Error: not found', 10);
  console.log(p.ssid);
} else if (has('-t', '-f', 'UUID,TYPE', 'connection', 'show')) {
  for (const p of st.profiles) console.log(`${p.uuid}:802-11-wireless`);
  console.log('aaaa-tailscale:tun');
} else if (has('wifi', 'rescan')) {
  log('rescan');
} else if (has('wifi', 'list')) {
  const a = active();
  for (const n of st.networks) {
    console.log(`${a && a.ssid === n.ssid ? '*' : ' '}:${esc(n.ssid)}:${n.signal}:${esc(n.security)}`);
  }
} else if (has('device', 'wifi', 'connect')) {
  const i = args.indexOf('connect');
  const ssid = args[i + 1];
  const net = st.networks.find((n) => n.ssid === ssid) ?? (args.includes('hidden') ? st.hidden.find((n) => n.ssid === ssid) : null);
  if (!net) fail(`Error: No network with SSID '${ssid}' found.`, 10);
  const pwAt = args.indexOf('password');
  const pw = pwAt >= 0 ? args[pwAt + 1] : '';
  const uuid = `new-${st.profiles.length + 1}-${Date.now() % 100000}`;
  dirty = true;
  st.profiles.push({ uuid, name: ssid, ssid, psk: pw });
  st.active = null; // NetworkManager drops the old connection while switching
  if (net.psk !== undefined && pw !== net.psk) {
    if (net.timeout) fail('Error: Connection activation failed: Timeout expired (90 seconds)', 3);
    fail('Error: Connection activation failed: (7) Secrets were required, but not provided.', 4);
  }
  if (net.noDhcp) fail('Error: Connection activation failed: (5) IP configuration was unavailable', 4);
  st.active = uuid;
  dirty = true;
  save();
  console.log(`Device 'wlan0' successfully activated with '${uuid}'.`);
} else if (has('connection', 'up')) {
  const u = args[args.indexOf('uuid') + 1];
  const p = st.profiles.find((x) => x.uuid === u);
  if (!p) fail('Error: unknown connection', 10);
  const net = st.networks.find((n) => n.ssid === p.ssid);
  if (!net || (net.psk !== undefined && p.psk !== net.psk)) fail('Error: Connection activation failed: (7) Secrets were required, but not provided.', 4);
  st.active = u;
  dirty = true;
  save();
  console.log('Connection successfully activated');
} else if (has('connection', 'delete')) {
  const u = args[args.indexOf('uuid') + 1];
  dirty = true;
  st.profiles = st.profiles.filter((p) => p.uuid !== u);
  if (st.active === u) st.active = null;
} else {
  fail(`fake-nmcli: unhandled ${args.join(' ')}`, 2);
}
save();
