// The faces server's boxes (workers/faces/src/index.js, FaceBox) sleep when there's nothing to do, and when Cloudflare
// won't start them. Runs the real Worker code for a pretend day (its own clock, pretend containers), the site's sweep
// asking every minute, and adds up how long the two boxes were awake. Free accounts get about 28 hours a day, for everything.
//   node tests/faces-box.mjs [another index.js to try]
import fs from 'fs'; import os from 'os'; import path from 'path'; import { pathToFileURL } from 'url';
const SRC = process.argv[2] || new URL('../workers/faces/src/index.js', import.meta.url).pathname;
const MIN = 60e3, HOUR = 60 * MIN;
let failed = 0; const ok = (name, good, more = '') => { if (!good) failed++; console.log(`${good ? '✓' : '✗'} ${name}${more !== '' ? ` (${more})` : ''}`); };

/* ── a clock that jumps to the next thing due ── */
let now = Date.parse('2027-01-02T00:00:00Z'), seq = 0; const due = new Map(); const tick = setImmediate;
Date.now = () => now;
const at = (t, f) => { due.set(++seq, { t, f }); return seq; };
globalThis.setTimeout = (f, ms = 0) => at(now + ms, f); globalThis.clearTimeout = (id) => due.delete(id);
AbortSignal.timeout = (ms) => { const c = new AbortController(); at(now + ms, () => c.abort(new Error('timed out'))); return c.signal; };
const settle = async () => { for (let i = 0; i < 3; i++) await new Promise((r) => tick(r)); };
async function runTo(end) {
  for (;;) { await settle(); let id = null, d = null; for (const [k, v] of due) if (!d || v.t < d.t) { id = k; d = v; } if (!d || d.t > end) break; due.delete(id); now = Math.max(now, d.t); d.f(); }
  now = end;
}

/* ── the Worker, with pretend boxes ── */
const log = console.log; const quiet = (f) => async (...a) => { console.log = () => {}; try { return await f(...a); } finally { console.log = log; } };
const code = fs.readFileSync(SRC, 'utf8').replace(/import \{ DurableObject \} from 'cloudflare:workers';/, 'class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }');
const tmp = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'faces-')), 'index.mjs'); fs.writeFileSync(tmp, code);
const Req = globalThis.Request; globalThis.Request = class extends Req { constructor(u, o) { super(u, { ...o, duplex: 'half' }); } }; // (Node wants it said; Cloudflare doesn't)
const { default: worker, FaceBox } = await import(pathToFileURL(tmp));
// how: what the box does → 'ok' · 'refused' (the plan has no containers) · 'dead' (starts, never answers) · 'stuck' (up, but the photo never comes back)
function world(how) {
  const w = { how, starts: 0, asked: 0, photos: new Set(), seen: new Set(), boxes: new Map() };
  const box = (name) => {
    if (w.boxes.has(name)) return w.boxes.get(name);
    const b = { awake: 0, busy: 0, since: 0, up: false, alarm: null, kv: new Map() };
    const mark = (d) => { if (!b.busy && d > 0) b.since = now; b.busy += d; if (!b.busy) b.awake += now - b.since; }; // (awake: a request, an alarm, or its container running)
    let stop = null, upAt = 0;
    const c = { images: { box: 'x' }, get running() { return b.up; },
      start() { w.starts++; b.up = true; upAt = now + 8e3; mark(1); b.end = new Promise((res, rej) => { stop = (e) => { if (!b.up) return; b.up = false; mark(-1); e ? rej(e) : res(); }; }); b.end.catch(() => {}); if (w.how === 'refused') queueMicrotask(() => stop(new Error('Account resource limit exceeded'))); },
      monitor: () => b.end, destroy: async () => { stop && stop(); },
      getTcpPort: () => ({ fetch: (u, { signal } = {}) => new Promise((res, rej) => {
        signal.addEventListener('abort', () => rej(signal.reason)); if (!b.up) return rej(new Error('not running'));
        if (w.how === 'dead' || now < upAt) return rej(new Error('not up yet'));
        if (new URL(u).pathname === '/') return res(new Response('{}')); if (w.how !== 'stuck') at(now + 3e3, () => res(Response.json({ f: [], b: [] }))); }) }) };
    const storage = { get: async (k) => b.kv.get(k), put: async (k, v) => { b.kv.set(k, v); }, delete: async (k) => b.kv.delete(k),
      setAlarm: async (t) => { clearTimeout(b.alarm); b.alarm = at(t, async () => { b.alarm = null; mark(1); try { await o.alarm(); } finally { mark(-1); } }); }, deleteAlarm: async () => { clearTimeout(b.alarm); b.alarm = null; } };
    const o = new FaceBox({ container: c, storage }, {});
    b.fetch = async (r) => { w.asked++; mark(1); try { return await o.fetch(r); } finally { mark(-1); } };
    b.total = () => b.awake + (b.busy ? now - b.since : 0);
    w.boxes.set(name, b); return b;
  };
  const env = { BOXES: '2', BOX: { idFromName: (n) => n, get: box }, LOOKS: {} };
  const look = async (k) => { const r = await worker.fetch(new Request('https://faces/look?rot=0', { method: 'POST', body: 'photo' }), env); if (r.ok) w.seen.add(k); return r; };
  // the site's sweep (lib/photos.js): only the photos no one has looked at yet, two at once, done when the box says no
  w.sweep = async () => { const q = [...w.photos].filter((k) => !w.seen.has(k)).slice(0, 12); const one = async () => { for (let k; (k = q.shift());) if ((await look(k)).status === 503) q.length = 0; }; await Promise.all([one(), one()]); };
  w.look = look; w.hours = () => [...w.boxes.values()].reduce((s, b) => s + b.total(), 0) / HOUR; w.asleep = () => [...w.boxes.values()].every((b) => !b.busy && b.alarm == null);
  w.run = quiet(async (h) => { const end = now + h * HOUR; for (let t = now; t < end; t += MIN) at(t, () => { w.sweep(); }); await runTo(end); });
  return w;
}
const hrs = (h) => h.toFixed(2) + ' h awake';

let w = world('ok'); await w.run(24);
ok('a day with no new photos: the boxes are never woken', w.asked === 0 && w.hours() === 0, hrs(w.hours()));

w = world('ok'); for (let i = 0; i < 30; i++) w.photos.add('p' + i); await w.run(24);
ok('30 new photos: all looked at', w.seen.size === 30, w.seen.size);
ok('… and then both boxes sleep, for the rest of the day', w.asleep() && w.hours() < 0.5, hrs(w.hours()));

w = world('refused'); w.photos.add('a').add('b'); await w.run(24); const first = w.hours();
ok('the plan has no containers, and two photos wait all day: the boxes sleep anyway', first < 0.5, hrs(first));
await w.run(24); ok('… and the next day too, with a try now and then', w.hours() - first < 0.1 && w.asleep(), hrs(w.hours() - first));
const before = w.starts; await w.run(24); ok('… at least every 6 hours each', w.starts - before >= 6 && w.starts - before <= 12, `${w.starts - before} starts a day`);
w.how = 'ok'; await w.run(7);
ok('containers allowed again: the waiting photos are looked at by themselves, within 6 hours', w.seen.size === 2);
const t0 = w.hours(); w.photos.add('c'); await w.run(1);
ok('… and everything is back to normal: a new photo is looked at, then they sleep', w.seen.has('c') && w.asleep() && w.hours() - t0 < 0.3, hrs(w.hours() - t0));

for (const how of ['dead', 'stuck']) {
  w = world(how); w.photos.add('a'); await w.run(24); const d1 = w.hours(); await w.run(24);
  ok(`a box that ${how === 'dead' ? 'starts but never answers' : 'never finishes a photo'}: left to sleep too`, d1 < 1 && w.hours() - d1 < 0.5, `${hrs(d1)}, then ${hrs(w.hours() - d1)}`);
}
w = world('refused'); await quiet(async () => { const p = w.look('x'); await runTo(now + 10e3); w.r = await Promise.race([p, null]); })();
ok('a phone adding a photo hears "not now" in seconds, not a minute', w.r && w.r.status === 503);
process.exit(failed ? 1 : 0);
