// Usage events, the shared standard (pdxfixit/telemetry docs/standard.md, §3
// and §4; Arrow-Rama backlog #151): one record per thing that happened, with
// its time and order, instead of one row of counts per visit.
//
// `track(event, details)` keeps only the keys the event may carry (`EVENTS`,
// `cleanDetails`) and hands the record to the shared client vendored from
// flarepress (events-client.js), which adds app, platform, form, version,
// player, session, seq, at, tz and screen, queues it in memory and
// localStorage, and sends batches to POST /api/events/v2 (worker/index.js, R2).
// Nothing is recorded, kept or sent, and no code is made, until a grown-up
// says yes (web/ui/share.js: the question, and Settings → "Share play data").
// The client starts only then, nothing from before the yes is ever sent, and
// turning it off empties the queue.
//
// It sends only at https://isopix.app and never from automated browsers
// (`navigator.webdriver`). Anywhere else the client queues but has no way to
// send.
//
// Never recorded: coordinates, the drawing, any name or text typed, colors
// chosen, an error's message, the User-Agent or a version in it. A detail is a number, a boolean or one of the
// app's own words (`WORD`); anything else is dropped.
//
// The pure parts are exported for tests. Nothing touches the page until
// initEvents runs.

import { createEvents } from './events-client.js';
import { parseAgent } from './agent.js';

export const APP = 'isopix';
export const HOST = 'isopix.app';
// The device's code, made at the first record after a yes and kept from then
// on, also while sharing is off.
export const DEVICE_KEY = 'isopix-share-device';
// Set when the first app.open is recorded after a yes, and never reset.
export const FIRST_KEY = 'isopix-share-first';
// The code and the mark of releases to 1.2.221, made with nobody asked: never
// used again, removed at every start (a tab still on one of them can remake them).
export const OLD_KEYS = ['isopix-usage-device', 'isopix-usage-first'];
export const SEND = true;           // false: queue only (R2 bucket `isopix-telemetry`, binding EVENTS, site/wrangler.toml)
// Sends from here only: the live site, never a test browser or a preview.
export const sendsFrom = ({ hostname, webdriver }) => SEND && hostname === HOST && !webdriver;
export const OLD_QUEUE_KEY = 'isopix-events'; // phase A's own queue (release 1.2.68), removed at start
// Releases that ask first send here; the ones before them send to /api/events.
export const ENDPOINT = '/api/events/v2';
// What waits to be sent is kept under this prefix, so records an earlier
// release queued (`events:isopix:…`, on by default) are never picked up.
export const ASKED = 'asked:';
const QUEUE = `events:${APP}:`;
export const MAX_QUEUE = 1000;      // records kept on the device, oldest dropped first
export const MAX_ERRORS = 20;       // per page load
export const SETTLE_MS = 1000;      // a slider's run of number changes is one setting.change

// The device's code: one plain random code, made on the device and never
// changed (owner, 2026-10-16: "do away with the cleverness … keep it simple",
// Arrow-Rama #150). The telemetry runner removes it from every kept copy a
// year on (COPPA: a persistent identifier used only to improve the app, named
// in the privacy note, kept no longer than needed).
const DEVICE_RE = /^[0-9a-f]{12}$/;
export function randomHex(n, rand = (a) => crypto.getRandomValues(a)) {
  return [...rand(new Uint8Array(Math.ceil(n / 2)))].map((b) => b.toString(16).padStart(2, '0')).join('').slice(0, n);
}
// The stored code, for good; a new random one only when none is stored or it
// is malformed. A code an older release stored with its date ({id, since}) is
// kept as it is. `now` is unused and kept for callers.
export function deviceCode(stored, now, rand) {
  if (stored && typeof stored === 'object' && DEVICE_RE.test(stored.id)) return stored;
  return { id: randomHex(12, rand) };
}

// An error as the standard keeps it (pdxfixit/telemetry docs/standard.md §4):
// `kind` is error or promise, `type` the error's class (left out when there is
// none), `where` the file and line. Never its message (a message can carry a
// file's text).
export function errorOf({ promise = false, name, file, line } = {}) {
  const type = typeof name === 'string' ? name.replace(/[^A-Za-z]/g, '').slice(0, 30) : '';
  const base = String(file || '').split(/[?#]/)[0].split('/').pop().replace(/[^a-zA-Z0-9._-]/g, '').slice(0, 40);
  return {
    kind: promise ? 'promise' : 'error',
    ...(type && { type }),
    where: `${base || 'unknown'}:${Number.isSafeInteger(line) && line >= 0 ? line : 0}`,
  };
}

// The names of the system and the browser (agent.js), never their versions. An
// iPad asking for the desktop site says it is a Mac; its touch screen gives it away.
export function agentOf(nav = {}) {
  const { os, browser } = parseAgent(nav.userAgent, (nav.maxTouchPoints ?? 0) > 1);
  return { os, browser: browser.toLowerCase() };
}

// The drawing's size as a bucket, so a count of cells is never sent.
export const CELLS = ['0', '1-99', '100-999', '1k-10k', '10k+'];
export const cellsBucket = (n) => (n <= 0 ? '0' : n < 100 ? '1-99' : n < 1000 ? '100-999' : n < 10000 ? '1k-10k' : '10k+');

// The events Isopix sends and the keys each may carry: Isopix's rows of the
// shared list (pdxfixit/telemetry events.toml). Anything else is dropped.
export const EVENTS = {
  'app.open': ['first_run', 'vw', 'vh', 'density', 'font_scale', 'dark', 'reduced_motion', 'lang', 'os', 'input', 'pwa', 'browser'],
  'app.foreground': ['away_ms'],
  'app.background': ['shown_ms'],
  'app.close': ['shown_ms'],
  'screen.view': ['from', 'to'],
  'dialog.open': ['dialog'],
  'dialog.close': ['dialog', 'answer', 'ms'],
  'control.use': ['control', 'group', 'layout', 'vw', 'vh', 'input'],
  'content.start': ['kind', 'item', 'resumed'],
  'content.finish': ['kind', 'item', 'ms'],
  'content.abandon': ['kind', 'item', 'ms', 'why'],
  'setting.change': ['key', 'from', 'to'],
  'error': ['kind', 'type', 'where', 'fatal'],
  'perf.load': ['ms', 'cold'],
  'perf.longtask': ['n', 'ms'],
  // Isopix's own (named in the report to #151's list).
  'isopix.save': ['what', 'how'],
  'isopix.strokes': ['n', 'touch', 'mouse', 'pen', 'second', 'cells'],
  'isopix.move_arrived': [],
};

// One of the app's own words: an id, a tool, a setting's value. Nothing a
// person types reaches a detail (names and text fields are never read).
export const WORD = /^[A-Za-z0-9][A-Za-z0-9._:#+-]{0,47}$/;
// Settings never recorded: colors chosen, and the symmetry center (a point
// on the paper). A swatch tap still shows as a control.use.
export const PRIVATE_SETTINGS = new Set(['color', 'custom', 'symL', 'symP', 'symQ']);

export function cleanValue(v) {
  if (typeof v === 'boolean') return v;
  if (typeof v === 'number') return Number.isFinite(v) ? Math.round(v * 1000) / 1000 : null;
  if (typeof v === 'string') return WORD.test(v) ? v : null;
  return null;
}
// Only the keys the event may carry, each a clean value.
export function cleanDetails(event, details = {}) {
  const keys = EVENTS[event] || [];
  const out = {};
  for (const k of keys) {
    if (details[k] === undefined) continue;
    const v = cleanValue(details[k]);
    if (v !== null) out[k] = v;
  }
  return out;
}

// Which toolbar or cluster holds a control (`closest` on the element).
export const GROUPS = [
  ['.topleft', 'topleft'], ['.topright', 'topright'], ['#levels', 'levels'], ['#zoom', 'zoom'],
  ['#palette', 'palette'], ['#colors-fold', 'palette'], ['#show-tools', 'zoom'], ['.tools', 'tools'], ['#selbar', 'selbar'], ['#popover', 'popover'],
  ['#replay-bar', 'replay'], ['#tour', 'lesson'], ['#update-bar', 'update'], ['#protect-note', 'note'],
  ['#save-note', 'note'], ['#move-note', 'note'], ['dialog', null],
];
export function groupOf(el) {
  for (const [sel, name] of GROUPS) {
    const at = el.closest?.(sel);
    if (at) return name ?? (at.id || 'dialog');
  }
  return 'other';
}
// A control's name: its id, else what it is (a tool, a swatch, a pick in the
// brush popover, a lesson, a fold), never its text.
export function controlOf(el) {
  const d = el.dataset || {};
  const name = el.id || (d.tool && `tool-${d.tool}`) || (el.classList?.contains('swatch') && 'swatch')
    || (d.pick && `pick-${d.pick}`) || (d.lesson && `lesson-${d.lesson}`)
    || (el.getAttribute?.('aria-controls') && `fold-${el.getAttribute('aria-controls')}`) || 'unnamed';
  return WORD.test(name) ? name : 'unnamed';
}
// Which arrangement shows a group, read from the page as it is laid out
// (styles.css): the grid notches are a rail on phones and short screens and a
// bar along the top on wider ones; the palette and tools stack on phones and
// share a row on wider or short landscape screens; the zoom rail drops its
// track when there is no room. `look` is what the page shows right now.
export function layoutOf(group, look) {
  if (group === 'levels') return look.notchesColumn ? 'rail' : 'top';
  if (group === 'palette' || group === 'tools') return look.bottomRow ? 'row' : 'stacked';
  if (group === 'zoom') return look.zoomTrack ? 'track' : 'buttons';
  return look.wide ? 'wide' : 'narrow';
}

// A random UUID (v4): crypto.randomUUID where there is one, else from
// getRandomValues, which works on plain http too.
export function uuidV4(c = globalThis.crypto) {
  if (typeof c?.randomUUID === 'function') { try { return c.randomUUID(); } catch { /* not a secure context */ } }
  const b = c.getRandomValues(new Uint8Array(16));
  b[6] = (b[6] & 0x0f) | 0x40;
  b[8] = (b[8] & 0x3f) | 0x80;
  const h = [...b].map((x) => x.toString(16).padStart(2, '0')).join('');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

// The player: the device code, through this one function.
export function playerId(storage, now = Date.now()) {
  let stored = null;
  try { stored = JSON.parse(storage?.getItem(DEVICE_KEY) || 'null'); } catch { /* blocked */ }
  const code = deviceCode(stored, now);
  if (code !== stored) { try { storage?.setItem(DEVICE_KEY, JSON.stringify(code)); } catch { /* blocked */ } }
  return code.id;
}

// The core, without the page: the listed events and their keys, the screen,
// settings, the switch. `client` is the shared client (createEvents), or a
// stand-in in tests; `enabled()` is the switch.
export function createTracker({ client, enabled, now = Date.now, later = setTimeout, cancel = clearTimeout }) {
  let screen = 'draw';
  let pending = null; // a slider's setting.change, waiting for the slider to settle: {key, from, to, at, timer}
  const send = (event, details) => (Object.hasOwn(EVENTS, event) ? client.track(event, cleanDetails(event, details)) : false);
  function settle() {
    if (!pending) return;
    const p = pending;
    pending = null;
    cancel(p.timer);
    if (p.from !== p.to) send('setting.change', { key: p.key, from: p.from, to: p.to });
  }
  // Every record goes through here; a waiting slider change goes first, so seq keeps the order things happened.
  function track(event, details = {}) {
    settle();
    return send(event, details);
  }
  return {
    track,
    get screen() { return screen; },
    // A new screen: screen.view says where it came from and what it is.
    view(name) { if (name === screen) return; const from = screen; screen = name; track('screen.view', { from, to: name }); },
    // A setting changed. Number changes to one key less than SETTLE_MS apart
    // (a slider dragged) become one record, from the first old value to the
    // last; anything else is recorded at once. Colors and the symmetry center
    // are never recorded.
    setting(key, from, to) {
      if (from === to || PRIVATE_SETTINGS.has(key) || !enabled()) return;
      if (typeof to !== 'number' || typeof from !== 'number') { track('setting.change', { key, from, to }); return; }
      if (pending && pending.key === key && now() - pending.at < SETTLE_MS) {
        cancel(pending.timer);
        Object.assign(pending, { to, at: now() });
      } else {
        settle();
        pending = { key, from, to, at: now() };
      }
      pending.timer = later(settle, SETTLE_MS);
    },
    // Before the page is put away: a waiting slider change is recorded now.
    settle,
    clear() { if (pending) cancel(pending.timer); pending = null; client.clear(); },
  };
}

// localStorage as the shared client sees it: only entries under ASKED.
export function askedStorage(s) {
  return {
    get length() { return s.length; },
    key: (i) => { const k = s.key(i); return k?.startsWith(ASKED) ? k.slice(ASKED.length) : null; },
    getItem: (k) => s.getItem(ASKED + k),
    setItem: (k, v) => s.setItem(ASKED + k, v),
    removeItem: (k) => s.removeItem(ASKED + k),
  };
}
// Deletes what waits to be sent: always what an earlier release queued, and
// what this one did too when `all`.
export function forgetQueued(s, all) {
  try {
    s.removeItem(OLD_QUEUE_KEY);
    for (const k of OLD_KEYS) s.removeItem(k);
    const keys = Array.from({ length: s.length }, (_, i) => s.key(i));
    for (const k of keys) if (k?.startsWith(QUEUE) || (all && k?.startsWith(ASKED + QUEUE))) s.removeItem(k);
  } catch { /* blocked */ }
}

// The switch as the page lives through it. live() asks it before anything is
// counted or recorded, and runs onYes or onOff when it changed, wherever it was
// changed (here, or in another tab). elapsed(at) is the time since `at`, never
// counting time before the yes; began is when the yes came, 0 when it was
// already given as the page loaded.
export function createConsent({ enabled, now = Date.now, onYes, onOff }) {
  let on = false, began = 0, first = true;
  function live() {
    const yes = enabled();
    if (yes && !on) { on = true; began = first ? 0 : now(); onYes(); }
    else if (!yes && on) { on = false; onOff(); }
    first = false;
    return yes;
  }
  return { live, elapsed: (at) => { live(); return now() - Math.max(at, began); }, get began() { return began; } };
}

// What the page shows now, for layoutOf.
function lookOfPage() {
  const cs = (sel) => { const el = document.querySelector(sel); return el ? getComputedStyle(el) : null; };
  return {
    notchesColumn: cs('#notches')?.flexDirection === 'column',
    bottomRow: cs('.bottom')?.flexDirection === 'row',
    zoomTrack: cs('.zoom-track')?.display !== 'none',
    wide: innerWidth >= 768 && innerHeight >= 560,
  };
}

// Listens, and records while `enabled()`, the person's answer, is yes.
// `keyAction(e)` names a key press (keys.js), or null. Returns the tracker, plus
// check() for when the answer changed and opened() for perf.load once the
// controls work.
export function initEvents({ enabled, keyAction = () => null, now = Date.now, storage = globalThis.localStorage } = {}) {
  const coarse = matchMedia('(pointer: coarse)').matches;
  // Whether this is the first app.open recorded on this device; asked only as it is recorded.
  const firstRun = () => { try { if (storage.getItem(FIRST_KEY) != null) return false; storage.setItem(FIRST_KEY, '1'); return true; } catch { return false; } };
  forgetQueued(storage, !enabled());
  let client = null; // the shared client, made at the yes, after this file's page listeners are in (its beacon goes after them)
  let t = null; // the tracker, made below
  let lastPointer = coarse ? 'touch' : 'mouse';
  let shownAt = now(), hiddenAt = 0, ready = false, closed = false, errors = 0;
  let longN = 0, longMs = 0;
  const strokes = { n: 0, touch: 0, mouse: 0, pen: 0, second: 0 };
  const consent = createConsent({
    enabled, now,
    // Everything counted starts over: nothing from before the yes is in a later record.
    onYes() {
      shownAt = now(); hiddenAt = 0; longN = 0; longMs = 0;
      for (const k in strokes) strokes[k] = 0;
      client ??= startClient();
    },
    onOff() { t.clear(); forgetQueued(storage, true); },
  });
  const { live } = consent;

  document.addEventListener('pointerdown', (e) => { if (e.pointerType) lastPointer = e.pointerType; }, { capture: true, passive: true });
  // A control used. A click with no pointer (detail 0) came from a key or a screen reader.
  const control = (el, e) => {
    const group = groupOf(el);
    const input = e?.detail === 0 ? 'key' : (e?.pointerType || lastPointer);
    t.track('control.use', { control: controlOf(el), group, layout: layoutOf(group, lookOfPage()), vw: innerWidth, vh: innerHeight, input });
  };
  // A keyboard shortcut (keys.js) is a control too, with no place on screen.
  const shortcut = (action) => t.track('control.use', { control: String(action).replace(/[:+]/g, '-'), group: 'keys', layout: layoutOf('keys', lookOfPage()), vw: innerWidth, vh: innerHeight, input: 'key' });
  const stroke = (e) => {
    if (!live()) return;
    strokes.n++;
    if (!e.isPrimary) strokes.second++;
    else if (strokes[e.pointerType] !== undefined) strokes[e.pointerType]++;
  };
  // Every control, shortcut and stroke comes through these three listeners.
  document.addEventListener('click', (e) => {
    const el = e.target.closest?.('button, [role="slider"], a[id]');
    if (el) control(el, e);
  }, { capture: true, passive: true });
  // Never while typing: the keys pressed in a name field would spell part of the name.
  document.addEventListener('keydown', (e) => {
    if (e.repeat || e.target.closest?.('input, select, textarea, [contenteditable]')) return;
    const a = keyAction(e);
    if (a) shortcut(a);
  }, { capture: true, passive: true });
  document.querySelector('#stage')?.addEventListener('pointerdown', stroke, { passive: true });

  addEventListener('error', (e) => {
    if (errors >= MAX_ERRORS) return;
    errors++;
    const what = errorOf({ name: e.error?.name, file: e.filename, line: e.lineno });
    t?.track('error', { ...what, fatal: !ready });
  });
  addEventListener('unhandledrejection', (e) => {
    if (errors >= MAX_ERRORS) return;
    errors++;
    const what = errorOf({ promise: true, name: e.reason?.name });
    t?.track('error', { ...what, fatal: false });
  });
  try {
    new PerformanceObserver((l) => { if (!live()) return; for (const en of l.getEntries()) { longN++; longMs += en.duration; } }).observe({ type: 'longtask', buffered: true });
  } catch { /* not in this browser */ }

  // What a sitting held, said when the page is put away.
  const summaries = (cells) => {
    if (!live()) return;
    if (longN) { t.track('perf.longtask', { n: longN, ms: Math.round(longMs) }); longN = 0; longMs = 0; }
    if (strokes.n) { t.track('isopix.strokes', { ...strokes, cells }); for (const k in strokes) strokes[k] = 0; }
  };
  let cellsNow = () => null;
  const leaving = []; // what the app says when the page closes (work left unsaved)
  document.addEventListener('visibilitychange', () => {
    live();
    const at = now();
    if (closed) return t.settle(); // app.close already said how long it was shown
    if (document.visibilityState === 'hidden') {
      summaries(cellsNow());
      t.track('app.background', { shown_ms: at - shownAt });
      hiddenAt = at;
      t.settle();
    } else {
      t.track('app.foreground', { away_ms: hiddenAt ? at - hiddenAt : 0 });
      shownAt = at;
    }
  });
  addEventListener('pagehide', () => {
    live();
    closed = true;
    for (const fn of leaving) { try { fn(); } catch { /* never block the close */ } }
    if (document.visibilityState !== 'hidden') summaries(cellsNow());
    t.track('app.close', { shown_ms: document.visibilityState === 'hidden' ? 0 : now() - shownAt });
    hiddenAt = now();
    t.settle();
  });

  // The shared client, made after the listeners above, so app.background and
  // app.close are in the batch its beacon sends. Away from the live site it
  // has no fetch and no beacon: it queues, and sends nothing.
  // crypto.randomUUID exists only on https (and localhost); the client needs
  // one for its session and batch ids, so plain http gets uuidV4. Telemetry
  // never stops the app: a client that will not start is a no-op.
  const sends = sendsFrom({ hostname: location.hostname, webdriver: navigator.webdriver });
  function startClient() {
    try {
      return createEvents({
        app: APP, version: self.ISOPIX_VERSION, player: () => playerId(storage), screen: () => t.screen, enabled,
        maxRecords: MAX_QUEUE, endpoint: ENDPOINT,
        globals: { uuid: uuidV4, storage: askedStorage(storage), ...(sends ? {} : { fetch: undefined, navigator: {} }) },
      });
    } catch {
      return { track: () => false, clear: () => {}, flush: async () => {}, queued: () => ({ records: [], batches: [] }), session: null, form: null };
    }
  }
  t = createTracker({ client: { track: (event, details) => live() && client.track(event, details), clear: () => client?.clear() }, enabled, now });
  // A page load that began before the yes never says app.open or perf.load.
  const atOpen = live();
  if (atOpen) t.track('app.open', {
    first_run: firstRun(), vw: innerWidth, vh: innerHeight, density: devicePixelRatio,
    font_scale: (parseFloat(getComputedStyle(document.documentElement).fontSize) || 16) / 16,
    dark: matchMedia('(prefers-color-scheme: dark)').matches,
    reduced_motion: matchMedia('(prefers-reduced-motion: reduce)').matches,
    lang: String(navigator.language || '').toLowerCase().split('-')[0],
    input: lastPointer,
    pwa: matchMedia('(display-mode: standalone)').matches || navigator.standalone === true,
    ...agentOf(navigator),
  });

  addEventListener('pageshow', (e) => { if (e.persisted) { live(); closed = false; shownAt = now(); t.track('app.foreground', { away_ms: hiddenAt ? now() - hiddenAt : 0 }); } });

  return {
    track: t.track, view: t.view, setting: t.setting, clear: t.clear,
    get session() { return client?.session ?? null; }, get form() { return client?.form ?? null; },
    queued: () => client?.queued() ?? { records: [], batches: [] },
    check: live, elapsed: consent.elapsed, get began() { return consent.began; },
    get screen() { return t.screen; },
    control, shortcut, stroke,
    cells(fn) { cellsNow = fn; },
    onLeave(fn) { leaving.push(fn); },
    // The controls work: how long it took from the start of the page load.
    opened() {
      if (ready) return;
      ready = true;
      if (atOpen) t.track('perf.load', { ms: Math.round(performance.now()), cold: !navigator.serviceWorker?.controller });
    },
  };
}
