#!/usr/bin/env node
// `just look`: checks Isopix at every width in a private headless Chrome.
//
// Each run gets its own Chrome (throwaway profile, tools/chrome.mjs) and its
// own dev server on a free port, so agents never fight over the shared
// Browser pane. For each width and view it loads the page, opens the view,
// runs any extra JS, then reports sideways scroll, console errors, CSP blocks,
// controls under 44 px tall or wide, controls that overlap or are cut off by
// the side of the screen, and saves a screenshot. Exits 1 when a check fails.
//
//   node tools/look.mjs [VIEW ...] [--all] [--js CODE] [--url URL] [--out DIR] [--widths 320,375] [--height PX] [--light|--dark] [--shards N | --shard I/N] [--list]
//   views: draw (default) drawn settings settings-open-all drawing-sheet drawing-new brushes select selmore rail update updatesel updatedone protect hoverskip help move pinchpan save-file welcome welcome-first feedback-gate feedback name-roll loading loading-slow replay
//   console.log() in --js prints under the table (📝).
//   --shards N runs the views as N processes at once (their own server, Chrome
//   and DIR/1..N) and fails if any does; --shard I/N runs only shard I's views
//   (tools/look_shard.mjs); --list prints the views it would run and stops.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { launchChrome, connect, evaluate as evaluateIn, waitFor, sleep, freePort, skipWelcome } from './chrome.mjs';
import { parseShard, shard } from './look_shard.mjs';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const MIN_TAP = 44;
const q = (sel) => `document.querySelector(${JSON.stringify(sel)}).click();`;
const nap = 'await new Promise((r) => setTimeout(r, 150));';
// A mouse tap on the canvas at screen (x, y): places a stamp or a one-cell brush.
const TAP = (x, y) => `{ const c = document.querySelector('#stage'); const f = (t) => c.dispatchEvent(new PointerEvent(t, { clientX: ${x}, clientY: ${y}, pointerId: 7, pointerType: 'mouse', isPrimary: true, bubbles: true, button: 0, buttons: t === 'pointerup' ? 0 : 1 })); f('pointerdown'); f('pointerup'); }`;
// A small drawing made through the real pointer handlers.
const DRAW = `
  document.querySelector('[data-tool="pencil"]').click();
  const c = document.querySelector('#stage');
  const fire = (type, x, y, id = 1) => c.dispatchEvent(new PointerEvent(type, { clientX: x, clientY: y, pointerId: id, pointerType: 'touch', isPrimary: true, bubbles: true, button: 0, buttons: type === 'pointerup' ? 0 : 1 }));
  const w = innerWidth, h = innerHeight;
  fire('pointerdown', w * 0.3, h * 0.35); for (let i = 1; i <= 10; i++) fire('pointermove', w * (0.3 + i * 0.04), h * (0.35 + i * 0.01)); fire('pointerup', w * 0.7, h * 0.45);`;
const SETTLE = 'await new Promise((r) => setTimeout(r, 1100));'; // past the 800 ms autosave
// Three drawings made with the real New button; the last, open one has a long name.
const GALLERY = `{ ${DRAW} } ${SETTLE} ${q('#drawing-open')} ${q('#file-new')} ${SETTLE}
  { ${DRAW} } ${SETTLE} ${q('#drawing-open')} ${q('#file-new')} ${SETTLE} { ${DRAW} }
  const nm = document.querySelector('#drawing-name'); nm.value = 'Wobbly Woolly Whirligig Watermelon Wonderland'; nm.dispatchEvent(new Event('input', { bubbles: true }));
  ${SETTLE} ${q('#drawing-open')} await new Promise((r) => setTimeout(r, 300));
  const cards = document.querySelectorAll('#gallery .drawing-card');
  if (cards.length !== 3) throw new Error('Drawings shows ' + cards.length + ' cards, not 3');
  if (!cards[0].classList.contains('current')) throw new Error('the open drawing is not first and outlined');
  const long = cards[0].querySelector('.card-name'), px = parseFloat(long.style.fontSize);
  if (!(px >= 12 && px <= 15)) throw new Error('a long name is ' + px + ' px');
  if (long.scrollWidth > long.clientWidth && getComputedStyle(long).textOverflow !== 'ellipsis') throw new Error('a long name neither fits nor ends in an ellipsis');
  if ([...cards].some((c) => !c.querySelector('img'))) throw new Error('a drawing has no thumbnail');
  for (const n of document.querySelectorAll('#gallery .card-name')) if (n.scrollWidth > n.clientWidth && parseFloat(n.style.fontSize) > 12) throw new Error(n.textContent + ' ends in an ellipsis at ' + n.style.fontSize + ' before shrinking to 12 px');`;
// The grown-up sum, answered `off` by some amount (0: right).
const SUM = (off = 0) => `{ const [, a, b] = document.querySelector('#gate-question').textContent.match(/(\\d+) \\+ (\\d+)/), i = document.querySelector('#gate-answer');
  i.value = String(+a + +b + ${off}); i.dispatchEvent(new Event('input', { bubbles: true })); document.querySelector('#gate-ok').click(); await new Promise((r) => setTimeout(r, 60)); }`;
// Settings → Share play data turned on through its sum, then an empty queue.
const SHARE_ON = `{ const box = document.querySelector('#opt-usage'); document.querySelector('#settings-open').click(); if (box.checked) box.click(); box.click();
  if (box.checked || !document.querySelector('#feedback-gate').open || localStorage.getItem('isopix-share') === 'yes') throw new Error('the switch went on without the sum');
  ${SUM()} if (!box.checked || localStorage.getItem('isopix-share') !== 'yes') throw new Error('the right sum did not turn sharing on');
  document.querySelector('#settings').close(); await new Promise((r) => setTimeout(r, 50)); window.isopix.events.clear(); }`;
const VIEWS = {
  // A long drawing name: the widest the top bar's Drawing button gets, so the
  // top-bar clearance check in MEASURE sees the worst case at every width.
  draw: { js: `const n = document.querySelector('#drawing-name'); n.value = 'Wobbly Woolly Whirligig Watermelon Wonderland';
    n.dispatchEvent(new Event('input', { bubbles: true }));` },
  drawn: { js: DRAW },
  settings: { js: q('#settings-open') },
  // Every Settings section open (heads that are shut get a click; the state is remembered).
  'settings-open-all': { js: `${q('#settings-open')} for (const h of document.querySelectorAll('#settings .set-head')) if (h.getAttribute('aria-expanded') !== 'true') h.click();` },
  'drawing-sheet': { js: q('#drawing-open') },
  // Usage events (web/events.js): a tool tap is a control.use with its toolbar and the
  // layout showing at this width, the brush popover a dialog, Settings a screen, a
  // setting its from and to, a key shortcut a control in group keys but letters typed in the name
  // field none; Share play data is off until the sum is answered, and turning it off empties the queue.
  events: { js: `const ev = window.isopix.events; ${SHARE_ON}
    const recs = () => ev.queued().records.map((l) => JSON.parse(l));
    ${q('[data-tool="eraser"]')} ${q('#options')} document.querySelector('#popover [data-pick="hexagon"]').click();
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'g', bubbles: true }));
    ${q('#drawing-open')} const name = document.querySelector('#drawing-name'); name.focus();
    for (const key of 'pelf') name.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true }));
    document.querySelector('#drawing').close();
    ${q('#settings-open')} await new Promise((r) => setTimeout(r, 50)); document.querySelector('#opt-gray').click(); document.querySelector('#opt-gray').click();
    document.querySelector('#settings').close(); await new Promise((r) => setTimeout(r, 50));
    const got = recs().map((r) => r.event + ' ' + JSON.stringify(r.details));
    const row = getComputedStyle(document.querySelector('.bottom')).flexDirection === 'row' ? 'row' : 'stacked';
    const want = ['control.use {"control":"tool-eraser","group":"tools","layout":"' + row + '"', 'dialog.open {"dialog":"brush"}', 'dialog.close {"dialog":"brush","answer":"picked"',
      'screen.view {"from":"draw","to":"settings"}', 'setting.change {"key":"gray","from":false,"to":true}', 'screen.view {"from":"settings","to":"draw"}'];
    want.push('control.use {"control":"gutters","group":"keys"');
    for (const w of want) if (!got.some((g) => g.startsWith(w))) throw new Error('no ' + w + ' in ' + JSON.stringify(got));
    // Letters typed in the name field are not shortcuts (their counts would spell part of the name).
    if (got.some((g) => g.startsWith('control.use') && /"group":"keys"/.test(g) && /"control":"(tool-eraser|tool-line|tool-fill)"/.test(g))) throw new Error('typing a name recorded a shortcut: ' + JSON.stringify(got));
    if (got.some((g) => /"x"|"y"|clientX/.test(g))) throw new Error('a coordinate was recorded');
    // An error: its kind, class and place, never its message (synthetic events, so the console stays clean).
    dispatchEvent(new ErrorEvent('error', { error: new TypeError('secret'), message: 'secret', filename: location.origin + '/app.js', lineno: 7 }));
    dispatchEvent(new PromiseRejectionEvent('unhandledrejection', { promise: Promise.resolve(), reason: new RangeError('secret') }));
    const errs = JSON.stringify(recs().filter((r) => r.event === 'error').map((r) => r.details));
    if (errs !== '[{"kind":"error","type":"TypeError","where":"app.js:7","fatal":false},{"kind":"promise","type":"RangeError","where":"unknown:0","fatal":false}]') throw new Error('error events: ' + errs);
    if (recs().some((r, i, a) => r.seq !== a[0].seq + i || r.app !== 'isopix' || r.platform !== 'web' || !r.session || !r.player || !r.screen)) throw new Error('records out of order or missing columns');
    ${q('#settings-open')} document.querySelector('#opt-usage').click();
    const stored = () => Object.keys(localStorage).filter((k) => k.includes('events:isopix:'));
    if (recs().length || stored().length) throw new Error('switching sharing off left ' + recs().length + ' records, ' + stored().length + ' stored');
    ${q('[data-tool="pencil"]')} if (recs().length) throw new Error('recorded with sharing off');
    document.querySelector('#settings').close(); ${SHARE_ON}
    // Another tab turns it off: this one stops, and nothing it saves turns it back on.
    const key = 'isopix-share', saved = () => localStorage.getItem(key), elsewhere = (a) => localStorage.setItem(key, a);
    ${q('[data-tool="eraser"]')} if (!recs().length) throw new Error('nothing recorded with sharing back on');
    elsewhere('no'); dispatchEvent(new StorageEvent('storage', { key }));
    if (recs().length || stored().length || document.querySelector('#opt-usage').checked) throw new Error('off in another tab did not stop this one');
    elsewhere('yes'); dispatchEvent(new StorageEvent('storage', { key })); ${q('[data-tool="pencil"]')} if (!recs().length) throw new Error('on in another tab did not reach this one');
    elsewhere('no'); ${q('[data-tool="eraser"]')} // asleep: no storage event came
    if (recs().length || stored().length || saved() !== 'no') throw new Error('a tab that missed the event recorded, or saved the switch back on');
    // Off during a lesson stays off after it.
    ${SHARE_ON} window.isopix.tour.start('basics'); document.querySelector('#opt-usage').click(); window.isopix.tour.stop();
    [...document.querySelectorAll('button')].find((b) => b.textContent === 'Back to my drawing').click(); await new Promise((r) => setTimeout(r, 300));
    if (window.isopix.practice) throw new Error('the lesson did not end');
    if (document.querySelector('#opt-usage').checked || saved() !== 'no') throw new Error('the end of a lesson turned sharing back on');` },
  // A real swatch tap on the Eraser switches to the Pencil; on Fill it does not; the auto-shade toggle never does.
  'color-pick': { js: `const pressed = () => document.querySelector('[data-tool][aria-pressed="true"]').dataset.tool;
    ${q('[data-tool="eraser"]')} document.querySelector('#palette .swatch:nth-child(2)').click();
    if (pressed() !== 'pencil') throw new Error('a color pick on the Eraser left ' + pressed());
    ${q('[data-tool="eraser"]')} document.querySelector('#palette .swatch.tool[aria-pressed]').click();
    if (pressed() !== 'eraser') throw new Error('the auto-shade toggle changed the tool to ' + pressed());
    document.querySelector('#palette .swatch.tool[aria-pressed]').click();
    ${q('[data-tool="fill"]')} document.querySelector('#palette .swatch:nth-child(3)').click();
    if (pressed() !== 'fill') throw new Error('a color pick on Fill changed it to ' + pressed());
    ${q('[data-tool="pencil"]')}` },
  // Focus goes back to the button that opened a sheet; a key opens the other sheet.
  'sheet-focus': { js: `const b = document.querySelector('#settings-open'); b.focus(); b.click();
    document.querySelector('#settings').close(); await new Promise((r) => setTimeout(r, 50));
    if (document.activeElement !== b) throw new Error('focus did not return to Settings, it is on ' + (document.activeElement.id || document.activeElement.tagName));
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'd', bubbles: true }));
    if (!document.querySelector('#drawing').open) throw new Error('D did not open the Drawing sheet');` },
  // New with something drawn adds a drawing: the old one stays in Drawings (web/ui/gallery.js).
  'drawing-new': { fresh: true, js: `${DRAW} ${SETTLE} const a = window.isopix, first = a.drawingId;
    ${q('#drawing-open')} ${q('#file-new')} ${SETTLE}
    if (a.drawing.cells.size || a.drawingId === first) throw new Error('New did not start an empty drawing');
    if (!a.gallery.some((e) => e.id === first)) throw new Error('New dropped the drawing it left');
    ${q('#drawing-open')} ${nap} const n = document.querySelectorAll('#gallery .drawing-card').length;
    if (n !== 2) throw new Error('Drawings shows ' + n + ' cards, not 2');` },
  // Need an idea? opens only when asked; 🎲 shows another; Draw this starts a new drawing named after it.
  idea: { fresh: true, js: `{ ${DRAW} } ${SETTLE} const a = window.isopix, first = a.drawingId; ${q('#drawing-open')} ${nap}
    if (!document.querySelector('#idea-box').hidden) throw new Error('the idea showed without being asked');
    ${q('#idea-show')} ${nap} const t = () => document.querySelector('#idea-text').textContent, one = t();
    if (!one) throw new Error('no idea shown'); ${q('#idea-roll')} if (t() === one) throw new Error('🎲 showed the same idea');
    const idea = t(); ${q('#idea-draw')} ${SETTLE}
    if (a.drawingId === first || a.drawing.cells.size) throw new Error('Draw this did not start a new drawing');
    if (a.drawingName.toLowerCase() !== idea.replace(/ \\(.*\\)$/, '').toLowerCase()) throw new Error('the new drawing is named ' + a.drawingName + ', not after ' + idea);
    if (!a.gallery.some((e) => e.id === first)) throw new Error('the drawing it left is gone');
    ${q('#drawing-open')} ${nap} ${q('#idea-show')}` },
  // Three drawings, one with a long name: it shrinks to 12 px at most, then ends in an ellipsis.
  gallery: { fresh: true, js: GALLERY },
  'gallery-menu': { fresh: true, js: `${GALLERY} document.querySelectorAll('#gallery .card-more')[1].click(); ${nap}
    if (document.querySelector('#card-menu').hidden) throw new Error('the ⋯ menu did not open');` },
  // Tap a drawing to open it; Make a copy adds one; Rename names another drawing without opening it.
  'gallery-ops': { fresh: true, js: `${GALLERY} const a = window.isopix, act = async (i, what) => { document.querySelectorAll('#gallery .card-more')[i].click(); ${nap}
      document.querySelector('#card-menu [data-act="' + what + '"]').click(); ${nap} };
    const second = document.querySelectorAll('#gallery .drawing-card')[1].dataset.id, secondName = a.gallery.find((e) => e.id === second).name;
    document.querySelectorAll('#gallery .card-open')[1].click(); ${SETTLE}
    if (a.drawingId !== second || a.drawingName !== secondName || !a.drawing.cells.size) throw new Error('tapping ' + secondName + ' opened ' + a.drawingName);
    ${q('#drawing-open')} ${nap} await act(0, 'copy'); ${SETTLE}
    if (document.querySelectorAll('#gallery .drawing-card').length !== 4) throw new Error('Make a copy did not add a drawing');
    if (!a.gallery.some((e) => e.name === secondName + ' copy')) throw new Error('the copy is not named ' + secondName + ' copy');
    const other = [...document.querySelectorAll('#gallery .drawing-card')].findIndex((c) => !c.classList.contains('current'));
    const otherId = document.querySelectorAll('#gallery .drawing-card')[other].dataset.id;
    await act(other, 'rename'); const rn = document.querySelector('#rename-name'); rn.value = 'Renamed Rhino';
    rn.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })); ${SETTLE}
    if (a.gallery.find((e) => e.id === otherId).name !== 'Renamed Rhino' || a.drawingId !== second) throw new Error('Rename did not rename the other drawing in place');` },
  // Mid-lesson, Drawings shows the practice drawing as its own card (no ⋯); theirs stays as saved.
  'lesson-gallery': { fresh: true, js: `{ ${DRAW} } ${SETTLE} const a = window.isopix, mine = a.drawingId, name = a.drawingName;
    a.tour.start('basics'); ${nap} ${q('#drawing-open')} ${nap}
    const cards = [...document.querySelectorAll('#gallery .drawing-card')];
    const cur = cards.filter((c) => c.classList.contains('current'));
    if (cur.length !== 1 || cur[0].dataset.id !== 'practice' || cur[0].querySelector('.card-more')) throw new Error('the practice drawing is not its own card without ⋯');
    const theirs = cards.find((c) => c.dataset.id === mine);
    if (!theirs || theirs.classList.contains('current') || theirs.querySelector('.card-name').textContent !== name) throw new Error('their drawing does not show as saved');` },
  // Delete asks first; deleting one leaves two; the ask on a drawing in no file says it cannot come back.
  'gallery-delete': { fresh: true, js: `${GALLERY} const del = async (i) => { document.querySelectorAll('#gallery .card-more')[i].click(); ${nap}
      document.querySelector('#card-menu [data-act="delete"]').click(); ${nap} };
    await del(2); const d = document.querySelector('#delete-confirm');
    if (!d.open) throw new Error('Delete did not ask first');
    d.close('delete'); ${SETTLE}
    const n = document.querySelectorAll('#gallery .drawing-card').length;
    if (n !== 2) throw new Error(n + ' cards after a delete, not 2');
    await del(1);
    if (!/cannot come back/.test(document.querySelector('#delete-says').textContent)) throw new Error('the ask does not say it cannot come back');` },
  brushes: { js: q('[data-tool="pencil"]') + q('#options') },
  select: { js: `${DRAW} ${q('[data-tool="select"]')} ${nap}
    const c2 = document.querySelector('#stage');
    const f = (type, x, y) => c2.dispatchEvent(new PointerEvent(type, { clientX: x, clientY: y, pointerId: 2, pointerType: 'mouse', isPrimary: true, bubbles: true, button: 0, buttons: type === 'pointerup' ? 0 : 1 }));
    f('pointerdown', innerWidth * 0.5, innerHeight * 0.4); f('pointermove', innerWidth * 0.5 + 90, innerHeight * 0.4 + 20); f('pointerup', innerWidth * 0.5 + 90, innerHeight * 0.4 + 20);` },
};
// When the replay ends: Done playing · Watch again · Save video · ✕, wrapping rather than running off a phone.
VIEWS['replay-end'] = { js: `${DRAW} const a = window.isopix; ${q('#drawing-open')} ${q('#file-replay')}
  for (let i = 0; i < 100 && document.querySelector('#replay-bar').dataset.mode !== 'ended'; i++) await new Promise((r) => setTimeout(r, 100));
  const bar = document.querySelector('#replay-bar');
  if (bar.dataset.mode !== 'ended') throw new Error('the replay did not end in Done playing: ' + bar.dataset.mode);
  for (const id of ['#replay-again', '#replay-video', '#replay-close']) if (document.querySelector(id).hidden) throw new Error(id + ' is not shown');
  const r = bar.getBoundingClientRect(); if (r.left < 0 || r.right > innerWidth) throw new Error('the bar runs off the screen: ' + Math.round(r.left) + '..' + Math.round(r.right));` };
// Save video makes the time-lapse (MediaRecorder), then offers Save video.
VIEWS.video = { js: `${DRAW} ${q('#drawing-open')} ${nap}
  if (document.querySelector('#file-video').hidden) throw new Error('Save it as a video is not on the sheet');
  ${q('#file-video')} ${nap}
  const bar = document.querySelector('#replay-bar');
  if (bar.dataset.mode !== 'making') throw new Error('Save it as a video did not start making it: ' + bar.dataset.mode);
  for (let i = 0; i < 150 && bar.dataset.mode === 'making'; i++) await new Promise((r) => setTimeout(r, 100));
  if (bar.dataset.mode !== 'ready') throw new Error('the video did not become ready: ' + bar.dataset.mode + ' ' + document.querySelector('#replay-say').textContent);` };
// The selection with ⋯ More open, and the level rail held open by a finger.
// Clean view: the eye on the zoom rail hides everything but Undo and Show tools;
// Show tools and T bring the controls back and hide them again.
const SHOWN = `const shown = (q) => { const el = document.querySelector(q); return !!el && el.getClientRects().length > 0; };`;
VIEWS.clean = { js: `${DRAW} ${SHOWN} ${q('#clean-view')} ${nap}
  const hidden = ['#zoom', '.bottom', '.topright', '#levels', '#drawing-open'].filter(shown);
  if (hidden.length) throw new Error('clean view still shows ' + hidden.join(', '));
  if (!shown('#undo') || !shown('#show-tools')) throw new Error('clean view lost Undo or Show tools');
  ${q('#show-tools')} ${nap}
  if (!shown('.bottom') || !shown('#zoom') || shown('#show-tools')) throw new Error('Show tools did not bring the controls back');
  document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 't', bubbles: true })); ${nap}
  if (shown('.bottom') || !shown('#show-tools')) throw new Error('T did not hide the controls');` };
// Display → Fold the colors, through the real checkbox. Under 768 px wide the
// row is one button with the color in use; wider, the row stays. UNFOLD puts
// the setting back in storage last, so the next view starts with the row.
const FOLD = `${SHOWN} ${q('#settings-open')} ${nap}
  const head = document.querySelector('[aria-controls="set-display-body"]'); if (head.getAttribute('aria-expanded') !== 'true') head.click();
  ${q('#opt-fold-colors')} document.querySelector('#settings').close(); ${nap}
  const narrow = innerWidth < 768;
  if (narrow && (shown('#palette') || !shown('#colors-fold'))) throw new Error('folded, the color row still shows or its button does not');
  if (!narrow && (!shown('#palette') || shown('#colors-fold'))) throw new Error('at ' + innerWidth + ' px the colors fold; only under 768 px should');`;
const UNFOLD = `{ const st = JSON.parse(localStorage.getItem('isopix-settings')); st.foldColors = false; localStorage.setItem('isopix-settings', JSON.stringify(st)); }`;
VIEWS.fold = { js: `${DRAW} try { ${FOLD} } finally { ${UNFOLD} }` };
// The folded button opens the row; a pick folds it again (and paints with it); opened again for the screenshot.
VIEWS['fold-open'] = { js: `${DRAW} try { ${FOLD} if (narrow) {
  ${q('#colors-fold')} ${nap}
  if (!shown('#palette') || shown('#colors-fold')) throw new Error('the colors button did not open the row');
  const other = document.querySelector('#palette .swatch[role="radio"][aria-checked="false"]'), was = window.isopix.settings.color; other.click(); ${nap}
  if (shown('#palette') || !shown('#colors-fold')) throw new Error('picking a color did not fold the row');
  if (window.isopix.settings.color === was) throw new Error('the pick did not change the color');
  ${q('#colors-fold')} ${nap} } } finally { ${UNFOLD} }` };
VIEWS.selmore = { js: `${VIEWS.select.js} ${nap} ${q('#sel-more')}` };
// Light from the right, then Relight: the right faces take the base color (the mid tone).
VIEWS.light = { js: `const a = window.isopix; a.settings.shading = true; ${q('[data-tool="pencil"]')}
  window.isopix.settings.brush = 'hexagon'; ${TAP('innerWidth * 0.5', 'innerHeight * 0.4')}
  const base = a.settings.color, right = () => [...a.drawing.cells.values()].filter((v) => v.f === 'R');
  ${nap}
  if (!right().length || right().some((v) => v.c === base)) throw new Error('no darker right faces to start with (' + a.drawing.cells.size + ' cells, ' + right().length + ' right faces)');
  ${q('#settings-open')} ${nap} ${q('#light-flip')} document.querySelector('#settings').close(); ${nap}
  if (a.drawing.light !== 'right') throw new Error('Light from did not switch');
  ${q('[data-tool="select"]')} ${nap}
  const c2 = document.querySelector('#stage');
  const f = (type, x, y) => c2.dispatchEvent(new PointerEvent(type, { clientX: x, clientY: y, pointerId: 2, pointerType: 'mouse', isPrimary: true, bubbles: true, button: 0, buttons: type === 'pointerup' ? 0 : 1 }));
  f('pointerdown', innerWidth * 0.5, innerHeight * 0.4); f('pointermove', innerWidth * 0.5 + 120, innerHeight * 0.4 + 20); f('pointerup', innerWidth * 0.5 + 120, innerHeight * 0.4 + 20); ${nap}
  ${q('#sel-more')} ${nap} ${q('#sel-relight')} ${nap}
  if (right().some((v) => v.c !== base)) throw new Error('after Relight the right faces are not the base color');` };
// Two fingers tapped together undo a stroke, three redo it; the view stays where it was.
VIEWS.taps = { js: `{ ${DRAW} } const a = window.isopix, drawn = a.drawing.cells.size, view = [a.view.zoom, a.view.cx, a.view.cy].join();
  const c = document.querySelector('#stage');
  const touch = (t, id, x, y) => c.dispatchEvent(new PointerEvent(t, { clientX: x, clientY: y, pointerId: id, pointerType: 'touch', isPrimary: id === 11, bubbles: true, button: 0, buttons: t === 'pointerup' ? 0 : 1 }));
  const tap = async (n) => { for (let i = 0; i < n; i++) touch('pointerdown', 11 + i, 150 + i * 60, 300); await new Promise((r) => setTimeout(r, 60));
    for (let i = 0; i < n; i++) touch('pointerup', 11 + i, 150 + i * 60 + 2, 301); await new Promise((r) => setTimeout(r, 80)); };
  if (!drawn) throw new Error('nothing drawn');
  await tap(2); if (a.drawing.cells.size !== 0) throw new Error('a two-finger tap did not undo: ' + a.drawing.cells.size + ' cells');
  if ([a.view.zoom, a.view.cx, a.view.cy].join() !== view) throw new Error('the tap moved the view');
  await tap(3); if (a.drawing.cells.size !== drawn) throw new Error('a three-finger tap did not redo');
  // A slow two-finger hold is a pinch or pan, not a tap.
  touch('pointerdown', 21, 150, 300); touch('pointerdown', 22, 210, 300); await new Promise((r) => setTimeout(r, 450));
  touch('pointerup', 21, 150, 300); touch('pointerup', 22, 210, 300);
  if (a.drawing.cells.size !== drawn) throw new Error('a slow two-finger hold undid');` };
// Turn six times gives the drawing back exactly; Flip changes it (the selection bar's More open).
VIEWS.selturn = { js: `window.isopix.settings.brush = 'triangle'; // a lone-triangle stroke: no turn leaves it as it was
  ${VIEWS.select.js} ${nap} ${q('#sel-more')} ${nap}
  const a = window.isopix, snap = () => JSON.stringify([...a.drawing.cells].map(([k, v]) => [k, v.c, v.f || null]).sort());
  const start = snap(); if (!a.drawing.cells.size) throw new Error('nothing drawn to turn');
  ${q('#sel-turn')} ${nap} if (snap() === start) throw new Error('Turn changed nothing');
  for (let i = 0; i < 5; i++) { ${q('#sel-turn')} } ${nap}
  if (snap() !== start) throw new Error('six turns did not give the drawing back');
  ${q('#sel-flip')} ${nap} if (snap() === start) throw new Error('Flip changed nothing');` };
// Stamp in the brush picker opens Stamps: folding sections, all closed and none drawing its
// pictures at first; Buildings opened holds the House; it, then a tap places it; opened
// again, Buildings is still open and says it holds the stamp in use; Letters, in small
// tiles, keeps its head under the title while scrolled into.
const STAMPS_OPEN = `${q('[data-tool="pencil"]')} ${q('#options')} document.querySelector('#popover [data-pick="stamp"]').click(); ${nap}`;
const SECTION = (id) => `document.querySelector('#st-${id} .set-head').click(); ${nap}`;
const TILE = (id, name) => `[...document.querySelectorAll('#st-${id} .stamp-tile')].find((t) => t.textContent === '${name}').click(); ${nap}`;
VIEWS.stamps = { fresh: true, js: `${STAMPS_OPEN}
  if (!document.querySelector('#stamps').open) throw new Error('Stamp did not open Stamps');
  const heads = [...document.querySelectorAll('#stamps-sections .set-head')];
  if (heads.map((h) => h.children[1].textContent).join() !== 'Mine,Shapes,Buildings,Nature,Weather,Animals,People,Vehicles,Space,Food,Letters,Numbers,Sacred geometry') throw new Error('the sections are ' + heads.map((h) => h.children[1].textContent));
  if (heads.some((h) => h.getAttribute('aria-expanded') !== 'false') || document.querySelector('#stamps-sections .stamp-tile')) throw new Error('a section started open, or a closed one drew its tiles');
  ${SECTION('buildings')}
  const tiles = [...document.querySelectorAll('#st-buildings .stamp-tile')];
  if (tiles.map((t) => t.textContent).join() !== 'House,Wall,Castle,Tower,Bridge') throw new Error('Buildings holds ' + tiles.map((t) => t.textContent));
  if (tiles.some((t) => !t.querySelector('img').src.startsWith('data:image/'))) throw new Error('a tile has no picture');
  ${TILE('buildings', 'House')}
  if (document.querySelector('#stamps').open || window.isopix.settings.brush !== 'stamp') throw new Error('picking House did not close Stamps and pick the Stamp brush');
  ${TAP('innerWidth * 0.5', 'innerHeight * 0.45')} ${nap}
  const n = window.isopix.drawing.cells.size;
  const house = (await import('./stampbook.js')).STARTER.find((x) => x.id === 'house').stamp.cells.length;
  if (n !== house) throw new Error('a tap placed ' + n + ' cells, not ' + house + ' (the House)');
  ${STAMPS_OPEN}
  const b = document.querySelector('#st-buildings .set-head');
  if (b.getAttribute('aria-expanded') !== 'true' || b.children[2].textContent !== 'using House') throw new Error('Buildings was not remembered open, or does not say it holds the House');
  if ([...document.querySelectorAll('#stamps-sections .set-head')].filter((h) => h.getAttribute('aria-expanded') === 'true').length !== 1) throw new Error('a section opened that was never opened');
  ${SECTION('letters')}
  const small = document.querySelector('#st-letters .stamp-grid.small .stamp-tile').getBoundingClientRect();
  if (small.width > 80) throw new Error('Letters tiles are ' + small.width + ' px wide, not small');
  // Scrolled into Letters, its head stays just under the drawer's title, one tap from folding.
  const dlg = document.querySelector('#stamps'), sec = document.querySelector('#st-letters');
  dlg.scrollTop += sec.getBoundingClientRect().top - dlg.getBoundingClientRect().top; ${nap}
  const titleBottom = dlg.querySelector('header').getBoundingClientRect().bottom;
  if (sec.getBoundingClientRect().top < titleBottom - 20) {
    const gap = sec.querySelector('h3').getBoundingClientRect().top - titleBottom;
    if (Math.abs(gap) > 1.5) throw new Error('the open Letters head is ' + gap + ' px from the title, not stuck under it');
  } else if (dlg.scrollTop + dlg.clientHeight < dlg.scrollHeight - 2) throw new Error('Stamps did not scroll into Letters');` };
// A wall the other way: place the Wall, select it, Flip. Flip relights it, so its side faces
// are lit from the left like the rest of the drawing, and one Undo takes the flip back.
VIEWS['stamp-flip'] = { fresh: true, js: `${STAMPS_OPEN} ${SECTION('buildings')} ${TILE('buildings', 'Wall')}
  ${TAP('innerWidth * 0.5', 'innerHeight * 0.45')} ${nap}
  const a = window.isopix, sides = () => [...a.drawing.cells.values()].filter((v) => v.f && v.f !== 'T');
  const n = a.drawing.cells.size; if (!n) throw new Error('the Wall did not place');
  ${q('[data-tool="select"]')} ${nap}
  const c2 = document.querySelector('#stage');
  const f = (type, x, y) => c2.dispatchEvent(new PointerEvent(type, { clientX: x, clientY: y, pointerId: 2, pointerType: 'mouse', isPrimary: true, bubbles: true, button: 0, buttons: type === 'pointerup' ? 0 : 1 }));
  f('pointerdown', innerWidth * 0.5, innerHeight * 0.45); f('pointermove', innerWidth * 0.5 + 400, innerHeight * 0.45); f('pointerup', innerWidth * 0.5 + 400, innerHeight * 0.45); ${nap}
  if (!a.selection) throw new Error('no selection');
  ${q('#sel-more')} ${nap} ${q('#sel-flip')} ${nap}
  if (a.drawing.cells.size !== n) throw new Error('Flip kept ' + a.drawing.cells.size + ' of ' + n + ' cells: the selection missed part of the Wall');
  if (!sides().length || sides().some((v) => v.s === 'r')) throw new Error('Flip left a side face lit from the right');
  const flipped = JSON.stringify([...a.drawing.cells].sort());
  ${q('#undo')} ${nap} if (JSON.stringify([...a.drawing.cells].sort()) === flipped || a.drawing.cells.size !== n) throw new Error('one Undo did not take the flip back');` };
// Bigger and Smaller (owner, card 14): a Cat placed, selected and made twice as big;
// Smaller gives the placed Cat back exactly; Undo, Undo and Redo move the marquee with it.
VIEWS['stamp-bigger'] = { fresh: true, js: `${STAMPS_OPEN} ${SECTION('animals')} ${TILE('animals', 'Cat')}
  ${TAP('innerWidth * 0.5', 'innerHeight * 0.55')} ${nap}
  const a = window.isopix, snap = () => JSON.stringify([...a.drawing.cells].map(([k, v]) => [k, v.c, v.f || null]).sort());
  const placed = snap(); if (!a.drawing.cells.size) throw new Error('the Cat did not place');
  a.settings.marquee = 'hexagon'; ${q('[data-tool="select"]')} ${nap}
  const c2 = document.querySelector('#stage');
  const f = (type, x, y) => c2.dispatchEvent(new PointerEvent(type, { clientX: x, clientY: y, pointerId: 2, pointerType: 'mouse', isPrimary: true, bubbles: true, button: 0, buttons: type === 'pointerup' ? 0 : 1 }));
  f('pointerdown', innerWidth * 0.5, innerHeight * 0.55); f('pointermove', innerWidth * 0.5 + 500, innerHeight * 0.55); f('pointerup', innerWidth * 0.5 + 500, innerHeight * 0.55); ${nap}
  if (!a.selection) throw new Error('no selection');
  if (a.drawing.cells.size !== [...a.drawing.cells.keys()].filter((k) => a.selection.region.keys.has(k)).length) throw new Error('the selection missed part of the Cat');
  const l0 = a.selection.region.l;
  ${q('#sel-more')} ${nap} ${q('#sel-bigger')} ${nap}
  const big = snap();
  if (big === placed || a.selection.region.l !== l0 - 1) throw new Error('Bigger did not grow the Cat and its marquee');
  ${q('#sel-smaller')} ${nap}
  if (snap() !== placed || a.selection.region.l !== l0) throw new Error('Smaller did not give the placed Cat back exactly');
  ${q('#undo')} ${nap}
  if (snap() !== big || a.selection.region.l !== l0 - 1) throw new Error('Undo did not bring back the big Cat and its marquee');
  ${q('#undo')} ${nap}
  if (snap() !== placed || a.selection.region.l !== l0) throw new Error('a second Undo did not bring back the placed Cat and its marquee');
  ${q('#redo')} ${nap}
  if (snap() !== big || a.selection.region.l !== l0 - 1) throw new Error('Redo did not grow the Cat and its marquee again');` };
// A placed stamp stays live to be sized (owner, 2026-10-19, docs/spec-stamp-size-turn.md):
// a Cat placed shows the stamp bar at 1× and the handle on screen; + twice makes it 1½×,
// three times as many cells each way at one level finer, still one undo step; the handle
// dragged half a size toward the Cat's middle gives it back exactly, unturned; ✓ keeps it, and the
// next tap places a Cat at the size in use; Undo takes the second away whole. Ends with the
// third Cat live at 1¼×.
VIEWS['stamp-size'] = { fresh: true, js: `${STAMPS_OPEN} ${SECTION('animals')} ${TILE('animals', 'Cat')}
  window.isopix.view.zoom /= 2; // room for the Cat at 1½× and its handle, even 320 px tall
  ${TAP('innerWidth * 0.5', 'innerHeight * 0.5')} ${nap}
  const a = window.isopix, n = a.drawing.cells.size;
  const snap = () => JSON.stringify([...a.drawing.cells].map(([k, v]) => [k, v.c, v.f || null]).sort()), placed = snap();
  const bar = document.querySelector('#stampbar'), h = document.querySelector('#stamp-handle'), size = () => document.querySelector('#stamp-size').textContent;
  const catN = (await import('./stampbook.js')).STARTER.find((x) => x.id === 'cat').stamp.cells.length;
  if (n !== catN || bar.hidden || size() !== '1×') throw new Error('placing the Cat (' + n + ' of ' + catN + ' cells) did not show the stamp bar at 1× (' + size() + ')');
  const hr = h.getBoundingClientRect();
  if (h.hidden || hr.left < 0 || hr.right > innerWidth || hr.top < 0 || hr.bottom > innerHeight) throw new Error('the size handle is hidden or off the screen');
  ${q('#stamp-bigger')} ${nap} ${q('#stamp-bigger')} ${nap}
  if (a.drawing.cells.size !== 9 * n || size() !== '1½×' || a.drawing.undoStack.length !== 1) throw new Error('+ twice gave ' + a.drawing.cells.size + ' cells at ' + size() + ' in ' + a.drawing.undoStack.length + ' undo steps, not ' + 9 * n + ' at 1½× in 1');
  if ([...a.drawing.cells.keys()].some((k) => +k.split(',')[0] !== a.level + 1)) throw new Error('1½× is not made of cells one level finer');
  // The handle dragged half a size straight toward the Cat's middle (one size is half the
  // 1× outline's diagonal), from wherever it sits.
  const v = a.live, r = document.querySelector('#stage').getBoundingClientRect(), LB = (await import('./ui/livestamp.js')).liveBox();
  const [fx, fy] = a.view.toScreen((LB.x0 + LB.x1) / 2, (LB.y0 + LB.y1) / 2).map((n, i) => n + (i ? r.top : r.left)), half = Math.hypot(v.box.x1 - v.box.x0, v.box.y1 - v.box.y0) / 2;
  const fh = (type, x, y) => h.dispatchEvent(new PointerEvent(type, { clientX: x, clientY: y, pointerId: 3, pointerType: 'touch', isPrimary: true, bubbles: true, buttons: type === 'pointerup' ? 0 : 1 }));
  const h0 = h.getBoundingClientRect(), x0 = h0.x + 22, y0 = h0.y + 22, len = Math.hypot(fx - x0, fy - y0), step = 0.5 * half * a.view.zoom;
  const dx = (fx - x0) / len * step, dy = (fy - y0) / len * step;
  fh('pointerdown', x0, y0); fh('pointermove', x0 + dx / 2, y0 + dy / 2); fh('pointermove', x0 + dx, y0 + dy); fh('pointerup', x0 + dx, y0 + dy); ${nap}
  if (a.stampSpin !== 0) throw new Error('dragging the handle toward the middle turned the Cat');
  if (snap() !== placed || size() !== '1×' || a.drawing.undoStack.length !== 1) throw new Error('dragging the handle half a size in did not give the Cat back exactly (' + size() + ')');
  ${q('#stamp-bigger')} ${nap} ${q('#stamp-check')} ${nap}
  ${TAP('innerWidth * 0.25', 'innerHeight * 0.3')} ${nap}
  if (a.drawing.undoStack.length !== 2) throw new Error('the next tap after ✓ did not place a second Cat');
  if (a.live.A === v.A || size() !== '1¼×') throw new Error('the second Cat is not the live one, at 1¼×');
  const both = snap(); ${q('#undo')} ${nap}
  if (a.drawing.undoStack.length !== 1 || !bar.hidden) throw new Error('Undo did not take the second Cat away whole, or left the stamp bar up');
  ${q('#redo')} ${nap} if (snap() !== both) throw new Error('Redo did not bring the second Cat back');
  ${TAP('innerWidth * 0.6', 'innerHeight * 0.4')} ${nap}` };
// Moving a stamp before its ✓ (owner, 2026-10-20): a Cat placed has the handle on its
// dashed outline's top-right corner and the ✓ on its bottom-right, apart; dragging the
// Cat moves it, a tap elsewhere brings it there, each in its one undo step with no cell
// lost; ✓ keeps it and hides both; the next tap places a second Cat. A grid size picked
// keeps that one too, so a tap places a third (the Stamps lesson's last step). Ends with
// the third Cat live, its handle and ✓ showing.
VIEWS['stamp-move'] = { fresh: true, js: `${STAMPS_OPEN} ${SECTION('animals')} ${TILE('animals', 'Cat')}
  const a = window.isopix; a.view.zoom /= 2;
  ${TAP('innerWidth * 0.5', 'innerHeight * 0.45')} ${nap}
  const LS = await import('./ui/livestamp.js'), st = document.querySelector('#stage'), r = st.getBoundingClientRect();
  const h = document.querySelector('#stamp-handle'), ok = document.querySelector('#stamp-check'), mid = (el) => { const b = el.getBoundingClientRect(); return [b.x + b.width / 2, b.y + b.height / 2]; };
  const corner = (x, y) => a.view.toScreen(x, y).map((n, i) => n + (i ? r.top : r.left));
  const b = LS.liveBox(), [tx, ty] = corner(b.x1, b.y0), [, by] = corner(b.x1, b.y1), [hx, hy] = mid(h), [cx, cy] = mid(ok);
  if (h.hidden || ok.hidden) throw new Error('the handle or the ✓ is hidden');
  // On the corner, unless a control covers the corner (the handle is kept off the rails) or the
  // corner is off the screen or below the bars (a short landscape phone: the handle is kept on it).
  const under = (x, y) => ['.topleft', '.topright', '#levels', '#zoom'].some((sel) => { const R = document.querySelector(sel)?.getBoundingClientRect(); return R && R.width && x + 26 > R.left && x - 26 < R.right && y + 26 > R.top && y - 26 < R.bottom; });
  const floor = Math.min(...['#stampbar', '#update-bar', '#protect-note', '#save-note', '#move-note'].map((sel) => document.querySelector(sel).getBoundingClientRect()).filter((R) => R.height).map((R) => R.top), innerHeight) - 30;
  const off = (x, y) => x < 30 || x > innerWidth - 30 || y < 30 || y > floor;
  if (Math.hypot(hx - tx - 6, hy - ty + 6) > 2 && !under(tx + 6, ty - 6) && !off(tx + 6, ty - 6)) throw new Error("the handle is not on the outline's top-right corner");
  if (Math.hypot(cx - tx - 6, cy - by - 6) > 2 && Math.hypot(cx - hx, cy - hy) < 50) throw new Error('the ✓ is not on the bottom-right corner, or sits on the handle');
  if (Math.hypot(cx - hx, cy - hy) < 44) throw new Error('the ✓ and the handle overlap');
  const n = a.drawing.cells.size, A0 = { ...a.live.A }, fire = (t, x, y) => st.dispatchEvent(new PointerEvent(t, { clientX: x, clientY: y, pointerId: 8, pointerType: 'touch', isPrimary: true, bubbles: true, button: 0, buttons: t === 'pointerup' ? 0 : 1 }));
  // Drag the Cat by its middle, 60 px right and 40 down.
  const [mx, my] = corner((b.x0 + b.x1) / 2, (b.y0 + b.y1) / 2);
  fire('pointerdown', mx, my); for (let i = 1; i <= 6; i++) fire('pointermove', mx + 10 * i, my + 6.67 * i); fire('pointerup', mx + 60, my + 40); ${nap}
  if (!a.live || (a.live.A.p === A0.p && a.live.A.q === A0.q)) throw new Error('dragging the Cat did not move it');
  if (a.drawing.cells.size !== n || a.drawing.undoStack.length !== 1) throw new Error('the moved Cat has ' + a.drawing.cells.size + ' of ' + n + ' cells in ' + a.drawing.undoStack.length + ' undo steps, not 1');
  // A tap elsewhere brings its foot there.
  ${TAP('innerWidth * 0.3', 'innerHeight * 0.35')} ${nap}
  const there = (await import('./engine/lattice.js')).nearestVertex(a.live.A.l, ...a.view.toWorld(innerWidth * 0.3 - r.left, innerHeight * 0.35 - r.top));
  if (a.live.A.p !== there.p || a.live.A.q !== there.q) throw new Error('a tap elsewhere did not bring the Cat there');
  if (a.drawing.cells.size !== n || a.drawing.undoStack.length !== 1) throw new Error('a tap elsewhere made a second Cat');
  ${q('#stamp-check')} ${nap}
  if (a.live || !ok.hidden || !h.hidden || !document.querySelector('#stampbar').hidden) throw new Error('✓ did not keep the Cat and put the handle, ✓ and bar away');
  ${TAP('innerWidth * 0.6', 'innerHeight * 0.5')} ${nap}
  if (a.drawing.undoStack.length !== 2 || !a.live || ok.hidden) throw new Error('the tap after ✓ did not place a second Cat, live with its ✓');
  const other = document.querySelector('#notches .notch:not([aria-checked="true"])');
  other.dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 0 })); ${nap}
  if (a.live) throw new Error('picking a grid size left the second Cat waiting for its ✓');
  ${TAP('innerWidth * 0.45', 'innerHeight * 0.4')} ${nap}
  if (a.drawing.undoStack.length !== 3) throw new Error('the tap after picking a grid size did not place a third Cat');
  // Both knobs can be tapped: nothing is drawn over either (on a short landscape phone the
  // third Cat runs off the screen and a notice is up, 2026-10-20).
  ${nap} for (const el of [h, ok]) { const k = el.getBoundingClientRect(), top = document.elementFromPoint(k.x + k.width / 2, k.y + k.height / 2); if (!el.contains(top)) throw new Error('#' + el.id + ' is covered by ' + (top?.id || top?.className)); }` };
// A stamp waiting for its ✓ when a time-lapse video is made (2026-10-20): it is kept as it
// is, and its bar and knobs go, or at 320 px they sat on Save video and ✕.
VIEWS['stamp-video'] = { fresh: true, js: `${STAMPS_OPEN} ${SECTION('animals')} ${TILE('animals', 'Cat')}
  ${TAP('innerWidth * 0.5', 'innerHeight * 0.4')} ${nap}
  const a = window.isopix, n = a.drawing.cells.size;
  if (!a.live) throw new Error('the Cat is not waiting for its ✓');
  ${q('#drawing-open')} ${nap} ${q('#file-video')}
  for (let i = 0; i < 150 && document.querySelector('#replay-bar').dataset.mode !== 'ready'; i++) await new Promise((r) => setTimeout(r, 100));
  if (document.querySelector('#replay-bar').dataset.mode !== 'ready') throw new Error('the video was not made');
  if (a.live || !document.querySelector('#stampbar').hidden || !document.querySelector('#stamp-check').hidden || !document.querySelector('#stamp-handle').hidden) throw new Error('the stamp bar or its knobs stayed up over the video bar');
  if (a.drawing.cells.size !== n) throw new Error('making the video changed the Cat');` };
// Floor or wall (owner, 2026-10-19, spec step 2): a Moon placed shows the plane button,
// standing up; a tap lays it on the floor (every cell a top face), another on the left
// wall, in the same undo step; + twice draws it anew at 1½×. Then an A, which goes
// on the left wall too (the plane in use), and a tap stands it on the right wall.
// Ends with the A live on the right wall.
VIEWS['stamp-plane'] = { fresh: true, js: `${STAMPS_OPEN} ${SECTION('space')} ${TILE('space', 'Moon')}
  ${TAP('innerWidth * 0.5', 'innerHeight * 0.5')} ${nap}
  const a = window.isopix, pb = document.querySelector('#stamp-plane'), faces = () => [...new Set([...a.drawing.cells.values()].map((v) => v.f || '-'))].sort().join();
  if (pb.hidden || !pb.getAttribute('aria-label').startsWith('On standing up') || faces() !== '-') throw new Error('the Moon did not show the plane button standing up (' + pb.getAttribute('aria-label') + ', faces ' + faces() + ')');
  ${q('#stamp-plane')} ${nap}
  if (faces() !== 'T' || !pb.getAttribute('aria-label').startsWith('On the floor')) throw new Error('one tap did not lay the Moon on the floor: faces ' + faces());
  ${q('#stamp-plane')} ${nap}
  if (faces() !== 'L' || a.drawing.undoStack.length !== 1) throw new Error('a second tap did not stand it on the left wall in one undo step: faces ' + faces());
  const at1 = a.drawing.cells.size; ${q('#stamp-bigger')} ${nap} ${q('#stamp-bigger')} ${nap}
  if (document.querySelector('#stamp-size').textContent !== '1½×' || a.drawing.cells.size < 2 * at1 * 4) throw new Error('+ twice gave ' + a.drawing.cells.size + ' cells at ' + document.querySelector('#stamp-size').textContent);
  ${q('#stamp-done')} ${nap} ${q('#undo')} ${nap} a.stampSize = 1; if (a.drawing.cells.size) throw new Error('Undo did not take the Moon');
  ${STAMPS_OPEN} ${SECTION('letters')} ${TILE('letters', 'A')}
  ${TAP('innerWidth * 0.3', 'innerHeight * 0.35')} ${nap}
  const mine = () => a.live.diff.cells.map((e) => e[2] && e[2].f).filter(Boolean), most = () => { const m = {}; for (const f of mine()) m[f] = (m[f] || 0) + 1; return Object.entries(m).sort((x, y) => y[1] - x[1])[0][0]; };
  if (pb.hidden || most() !== 'L') throw new Error('the A did not go on the left wall, the plane in use (' + most() + ', ' + JSON.stringify({ plane: a.stampPlane, choice: a.stampChoice, live: !!a.live, n: mine().length }) + ')');
  ${q('#stamp-plane')} ${nap}
  if (most() !== 'R') throw new Error('a tap did not stand the A on the right wall (' + most() + ')');` };
// Spin (owner, 2026-10-19, spec step 3): a Cat placed shows Spin (and no plane button);
// a tap turns it to face left, in the same undo step, its other eye showing; three
// more give the placed Cat back exactly. A Moon shows the plane button, not Spin. Ends
// with a Cat live, facing away to the left.
VIEWS['stamp-spin'] = { fresh: true, js: `${STAMPS_OPEN} ${SECTION('animals')} ${TILE('animals', 'Cat')}
  ${TAP('innerWidth * 0.5', 'innerHeight * 0.5')} ${nap}
  const a = window.isopix, sb = document.querySelector('#stamp-spin'), pb = document.querySelector('#stamp-plane');
  const snap = () => JSON.stringify([...a.drawing.cells].map(([k, v]) => [k, v.c, v.f || null]).sort()), placed = snap();
  const dark = () => [...a.drawing.cells.values()].some((v) => v.c === '#2b2d42' || v.c === '#070819' || v.c === '#4a4c63'); // the eye, any side
  if (sb.hidden || !pb.hidden || !sb.getAttribute('aria-label').includes('facing right') || !dark()) throw new Error('the Cat did not show Spin facing right, with its eye');
  ${q('#stamp-spin')} ${nap}
  if (snap() === placed || a.drawing.undoStack.length !== 1 || !dark() || !sb.getAttribute('aria-label').includes('facing left')) throw new Error('a tap did not turn the Cat to face left, its other eye showing, in one undo step');
  ${q('#stamp-spin')} ${nap} ${q('#stamp-spin')} ${nap} ${q('#stamp-spin')} ${nap}
  if (snap() !== placed) throw new Error('four quarter turns did not give the placed Cat back');
  ${q('#stamp-spin')} ${nap} ${q('#stamp-spin')} ${nap} ${q('#stamp-done')} ${nap} ${q('#undo')} ${nap} a.stampSpin = 0;
  ${STAMPS_OPEN} ${SECTION('space')} ${TILE('space', 'Moon')} ${TAP('innerWidth * 0.5', 'innerHeight * 0.5')} ${nap}
  if (!sb.hidden || pb.hidden) throw new Error('the Moon showed Spin, or no plane button');
  ${q('#undo')} ${nap} ${STAMPS_OPEN} ${TILE('animals', 'Cat')} a.stampSpin = 2; ${TAP('innerWidth * 0.5', 'innerHeight * 0.5')} ${nap}` };
// Turning by the handle, like Drag a face (owner, 2026-10-19): the Cat's handle dragged
// round its middle to down-left faces it left, to up-left away to the left, in one undo
// step; a Moon's handle dragged sideways lays it on the floor, down-right on the left
// wall, down-left on the right wall, straight up stands it again. Ends with the Moon
// on the right wall.
const ROUND = `const rr = document.querySelector('#stage').getBoundingClientRect(), hh = document.querySelector('#stamp-handle'), LS2 = await import('./ui/livestamp.js');
  // The middle the handle turns the stamp round (the outline's center).
  const mid2 = () => { const b = LS2.liveBox(); return a.view.toScreen((b.x0 + b.x1) / 2, (b.y0 + b.y1) / 2).map((n, i) => n + (i ? rr.top : rr.left)); };
  const fire2 = (type, x, y) => hh.dispatchEvent(new PointerEvent(type, { clientX: x, clientY: y, pointerId: 4, pointerType: 'touch', isPrimary: true, bubbles: true, buttons: type === 'pointerup' ? 0 : 1 }));
  // Turn the stamp to face the angle deg: the finger goes round the middle from where it
  // grabs the handle by deg less the pose's own angle (turning counts from the grab, so a
  // handle kept on screen away from its pose's line turns the same), as far out as it is.
  const poseDeg = () => { const live = a.live, id = a.stampChoice.id, plane = a.stampPlane;
    if (['moon', 'smiley', 'sun'].includes(id) || /^letter-|^number-/.test(id)) return ({ upright: 270, floor: 0, left: 60, right: 120 })[plane || (/^letter-|^number-/.test(id) ? 'left' : 'upright')] + 180 * (plane && plane !== 'upright' ? live.side || 0 : 0);
    return [30, 150, 210, 330][a.stampSpin % 4]; };
  const swing = async (deg) => {
    const b = hh.getBoundingClientRect(), x0 = b.x + 22, y0 = b.y + 22, [fx, fy] = mid2(), R = Math.hypot(x0 - fx, y0 - fy);
    const t = (Math.atan2(y0 - fy, x0 - fx) * 180 / Math.PI + (deg - poseDeg())) * Math.PI / 180;
    fire2('pointerdown', x0, y0); fire2('pointermove', fx + R * Math.cos(t), fy + R * Math.sin(t)); fire2('pointerup', fx + R * Math.cos(t), fy + R * Math.sin(t));
    await new Promise((res) => setTimeout(res, 150));
  };`;
VIEWS['stamp-turn'] = { fresh: true, js: `${STAMPS_OPEN} ${SECTION('animals')} ${TILE('animals', 'Cat')}
  const a = window.isopix; a.view.zoom /= 2;
  ${TAP('innerWidth * 0.5', 'innerHeight * 0.45')} ${nap}
  ${ROUND}
  await swing(150);
  if (a.stampSpin !== 1 || a.drawing.undoStack.length !== 1) throw new Error('dragging round to down-left did not face the Cat left in one undo step (spin ' + a.stampSpin + ')');
  await swing(215);
  if (a.stampSpin !== 2) throw new Error('dragging round to up-left did not face it away to the left (spin ' + a.stampSpin + ')');
  ${q('#stamp-done')} ${nap} ${q('#undo')} ${nap} a.stampSpin = 0;
  ${STAMPS_OPEN} ${SECTION('space')} ${TILE('space', 'Moon')} ${TAP('innerWidth * 0.5', 'innerHeight * 0.45')} ${nap}
  const faces = () => [...new Set([...a.drawing.cells.values()].map((v) => v.f || '-'))].sort().join();
  if (faces() !== '-') throw new Error('the Moon did not start upright');
  await swing(0); if (faces() !== 'T') throw new Error('dragging sideways did not lay it on the floor: ' + faces());
  await swing(60); if (faces() !== 'L') throw new Error('dragging down-right did not stand it on the left wall: ' + faces());
  await swing(270); if (faces() !== '-') throw new Error('dragging straight up did not stand it upright: ' + faces());
  await swing(120); if (faces() !== 'R') throw new Error('dragging down-left did not stand it on the right wall: ' + faces());
  if (a.drawing.undoStack.length !== 1) throw new Error('turning took more than one undo step');` };
// A stamp of one's own goes in Mine and stays there in a new drawing.
// Palettes (owner, 2026-10-18): a preset is copied into Mine on the first
// eyedropper pick, a second pick keeps the first, Mine is stored; ⋯ takes a
// color out and renames. Ends with the drawer open on Mine.
const PICK_ANY = `const pick = (c) => { const i = document.querySelector('#pick-any input'); i.value = c; i.dispatchEvent(new Event('change', { bubbles: true })); };
  const inks = () => document.querySelectorAll('#palette .swatch:not(.tool)').length;`;
VIEWS.palettes = { fresh: true, js: `const a = window.isopix; ${PICK_ANY}
  for (const i of document.querySelectorAll('#palettes-open i')) if (i.getBoundingClientRect().height < 10) throw new Error('the palette tile shows no colors');
  ${q('#palettes-open')} ${nap}
  if (!document.querySelector('#palettes').open) throw new Error('the palette tile did not open Palettes');
  const fold = (id) => document.querySelector('#' + id + '-body');
  if (!fold('pal-mine').hidden || !fold('pal-presets').hidden) throw new Error('Mine and Presets should start folded');
  if (document.querySelector('#pal-presets-chip').textContent !== 'using Isopix') throw new Error('the Presets chip should name the palette in use');
  ${q('#pal-mine .set-head')} ${q('#pal-presets .set-head')} ${nap}
  if (fold('pal-mine').hidden || fold('pal-presets').hidden) throw new Error('tapping a head did not unfold it');
  if (document.querySelector('#palettes-empty').hidden) throw new Error('an empty Mine should say so');
  [...document.querySelectorAll('#palettes-presets .pal-pick')].find((b) => b.textContent.includes('Sunset')).click(); ${nap}
  if (document.querySelector('#palettes').open || a.settings.palette !== 'sunset' || inks() !== 8) throw new Error('picking Sunset did not close Palettes and show its 8 colors');
  pick('#00ff00'); ${nap}
  if (a.palettes.length !== 1 || a.palettes[0].name !== 'My Sunset' || a.settings.palette !== a.palettes[0].id || inks() !== 9) throw new Error('a pick on Sunset did not make My Sunset with it: ' + JSON.stringify(a.palettes));
  pick('#0000ff'); ${nap}
  if (inks() !== 10 || a.palettes.length !== 1) throw new Error('the second pick did not keep the first: ' + JSON.stringify(a.palettes));
  const saved = await (await import('./storage.js')).idbGet('palettes');
  if (!saved || saved[0].colors.slice(-2).join() !== '#00ff00,#0000ff') throw new Error('Mine was not stored: ' + JSON.stringify(saved));
  ${q('#palettes-open')} ${nap} document.querySelector('#palettes-mine .pal-card .btn').click(); ${nap}
  if (!document.querySelector('#palette-edit').open) throw new Error('⋯ did not open Change palette');
  document.querySelector('#palette-edit-colors .swatch').click(); ${nap}
  document.querySelector('#palette-edit-name').value = 'Embers';
  document.querySelector('#palette-edit').close('ok'); ${nap}
  if (a.palettes[0].colors.length !== 9 || a.palettes[0].name !== 'Embers' || inks() !== 9) throw new Error('taking a color out or renaming failed: ' + JSON.stringify(a.palettes));
  if (!document.querySelector('#palettes-mine').textContent.includes('Embers')) throw new Error('the drawer did not show the new name');
  if (document.querySelector('#pal-mine-chip').textContent !== 'using Embers') throw new Error('the Mine chip should name the palette in use');
  document.querySelector('#palettes').close(); ${nap} ${q('#palettes-open')} ${nap}
  if (fold('pal-mine').hidden || fold('pal-presets').hidden) throw new Error('the open folds were not remembered');` };
// Delete asks for a second tap; deleting the palette in use goes back to Isopix.
VIEWS['palette-delete'] = { fresh: true, js: `const a = window.isopix; ${PICK_ANY}
  pick('#123456'); ${nap}
  if (a.palettes[0]?.name !== 'My colors' || inks() !== 13) throw new Error('a pick on Isopix did not make My colors with all 13: ' + JSON.stringify(a.palettes));
  ${q('#palettes-open')} ${nap} ${q('#pal-mine .set-head')} ${nap} document.querySelector('#palettes-mine .pal-card .btn').click(); ${nap}
  ${q('#palette-delete')} ${nap}
  if (a.palettes.length !== 1 || !/again/.test(document.querySelector('#palette-delete').textContent)) throw new Error('one tap deleted, or did not ask again');
  ${q('#palette-delete')} ${nap}
  if (a.palettes.length || a.settings.palette !== 'isopix' || inks() !== 12 || document.querySelector('#palette-edit').open) throw new Error('delete did not go back to Isopix');
  if (!document.querySelector('#palettes').open || document.querySelector('#palettes-empty').hidden) throw new Error('Palettes should stay open, Mine empty');` };
VIEWS['stamps-mine'] = { fresh: true, js: `${VIEWS.select.js} ${nap} ${q('#sel-stamp')} ${nap}
  ${q('#drawing-open')} ${q('#file-new')} await new Promise((r) => setTimeout(r, 1100));
  ${STAMPS_OPEN}
  if (document.querySelector('#st-mine .set-head').children[2].textContent !== 'using Stamp 1') throw new Error('Mine does not say it holds the stamp in use');
  ${SECTION('mine')}
  const mine = [...document.querySelectorAll('#st-mine .stamp-tile')].map((t) => t.textContent);
  if (mine.join() !== 'Stamp 1') throw new Error('Mine in a new drawing shows ' + JSON.stringify(mine));` };
VIEWS.rail = { js: `const n = document.querySelector('.notch[aria-checked="true"]'); const r = n.getBoundingClientRect();
  n.dispatchEvent(new PointerEvent('pointerdown', { clientX: r.x + 22, clientY: r.y + 22, pointerId: 5, pointerType: 'touch', bubbles: true, buttons: 1 }));` };

// The zoom rail, slid by a finger from the middle toward the top (or, on a screen
// too short to show the track, its + pressed): the view must zoom in.
VIEWS.zoom = { js: `${DRAW} const t = document.querySelector('#zoom-track'); const r = t.getBoundingClientRect(); const z0 = window.isopix.view.zoom;
  const f = (type, y) => t.dispatchEvent(new PointerEvent(type, { clientX: r.x + 22, clientY: y, pointerId: 6, pointerType: 'touch', bubbles: true, buttons: type === 'pointerup' ? 0 : 1 }));
  if (t.offsetParent) { f('pointerdown', r.y + r.height / 2); f('pointermove', r.y + r.height * 0.3); f('pointerup', r.y + r.height * 0.3); }
  else document.querySelector('#zoom-in').click();
  if (!(window.isopix.view.zoom > z0 * 1.5)) throw new Error('the zoom slider did not zoom in');
  if (!/Zoom/.test(document.querySelector('#level-readout').textContent)) throw new Error('no zoom readout');` };

// ⌖ Fit drawing after zooming far in: the drawing must land in the area the
// controls leave clear (caught a fit that ignored every fixed control).
VIEWS.fit = { js: `${DRAW} const app = window.isopix; app.view.zoomAt(app.view.w / 2, app.view.h / 2, 64);
  document.querySelector('#fit-view').click();
  const { bounds } = await import(new URL('engine/svg.js', location.href)); const b = bounds(app.drawing);
  const [x0, y0] = app.view.toScreen(b.x0, b.y0), [x1, y1] = app.view.toScreen(b.x1, b.y1);
  const box = (s) => document.querySelector(s).getBoundingClientRect();
  const lv = box('#levels'), top = Math.max(box('.topleft').bottom, lv.height < lv.width ? lv.bottom : 0);
  const right = lv.height > lv.width ? lv.left : innerWidth, bottom = Math.min(box('#palette').top, box('.tools').top);
  if (x0 < box('#zoom').right - 1 || x1 > right + 1 || y0 < top - 1 || y1 > bottom + 1) throw new Error('fit left the drawing under the controls: ' + [x0, y0, x1, y1].map(Math.round));` };
// The update notice: the page loads as version look-a, then look-b goes "live".
VIEWS.update = { live: ['look-a', 'look-b'], js: `${DRAW} ${SETTLE} await window.isopix.update.ask();
  if (document.querySelector('#update-bar').hidden) throw new Error('the update bar did not appear');
  const bar = document.querySelector('#update-bar');
  if (!/Drawing saved/.test(bar.textContent)) throw new Error('the update bar does not say the drawing is saved');
  const [words, reload] = [bar.querySelector('.update-text'), bar.querySelector('#update-reload')].map((e) => e.getBoundingClientRect());
  if (reload.top >= words.bottom - 1) throw new Error('the update bar wrapped onto a second row');` };
// A replay in progress: its bar sits above the palette and tools, clear of everything.
VIEWS.replay = { js: `${DRAW} document.querySelector('#replay').click(); ${nap}
  if (document.querySelector('#replay-bar').hidden) throw new Error('the replay bar did not appear');` };
// With a selection open, the bar must sit above the selection bar; where it
// and the handle cannot both fit there (More open at 320 px tall), it waits for Done.
VIEWS.updatesel = { live: ['look-a', 'look-b'], js: `${VIEWS.select.js} ${nap} await window.isopix.update.ask(); ${nap}
  const crowded = window.isopix.updateBarCrowded(), hidden = document.querySelector('#update-bar').hidden;
  if (hidden && !crowded) throw new Error('the update bar did not appear');
  if (!hidden && crowded) throw new Error('the update bar showed with no room above the selection');` };
// After Done the waiting bar shows (on the next tick).
VIEWS.updatedone = { live: ['look-a', 'look-b'], js: `${VIEWS.updatesel.js}
  document.querySelector('#sel-done').click(); ${nap} window.isopix.update.tick(); ${nap}
  if (document.querySelector('#update-bar').hidden) throw new Error('the update bar did not appear after Done');` };

// Keep fine detail made visible: fine detail, then a bigger tile clicked on it (the
// skipped cells hatch and the once-a-session notice shows), then hovered.
const PROTECT = `
  const a = window.isopix, c = document.querySelector('#stage');
  const f = (type, x, y, buttons = 1) => c.dispatchEvent(new PointerEvent(type, { clientX: x, clientY: y, pointerId: 3, pointerType: 'mouse', isPrimary: true, bubbles: true, button: 0, buttons }));
  document.querySelector('[data-tool="pencil"]').click();
  Object.assign(a.settings, { protect: 'protect', locked: true, lockedLevel: 5, brush: 'triangle' }); a.level = 5;
  const x = innerWidth * 0.45, y = innerHeight * 0.4;
  f('pointerdown', x, y); for (let i = 1; i < 8; i++) f('pointermove', x + i * 4, y + i); f('pointerup', x + 28, y + 7, 0);
  a.settings.lockedLevel = 2; a.level = 2; a.settings.brush = 'hexagon';
  f('pointerdown', x + 10, y + 3); f('pointerup', x + 10, y + 3, 0);
  if (document.querySelector('#protect-note').hidden) throw new Error('the skip notice did not show');`;
// The welcome card: from the bottom of Settings; Show me around starts Basics in a practice drawing.
const TOUR = `if (!document.querySelector('#welcome-tour')) throw new Error('the card has no Show me around');`;
VIEWS.welcome = { js: `${q('#settings-open')} ${nap} ${q('#welcome-again')} ${nap}
  if (!document.querySelector('#welcome').open) throw new Error('Show the welcome again did not open it');
  if (document.querySelector('#settings').open) throw new Error('Settings stayed open under the welcome');
  ${TOUR}` };
// Feedback (web/ui/feedback.js): Settings → About → Feedback opens the grown-up
// check; a wrong answer says so and keeps it open; the right one opens the box.
// Both are centered at every width, and Esc (requestClose, as the key does)
// closes each with focus back on the button.
const CENTERED = (sel) => `{ const r = document.querySelector('${sel}').getBoundingClientRect();
  if (Math.abs(r.left - (innerWidth - r.right)) > 2 || Math.abs(r.top - (innerHeight - r.bottom)) > 2) throw new Error('${sel} is not centered: ' + JSON.stringify([r.left, r.top, innerWidth - r.right, innerHeight - r.bottom].map(Math.round))); }`;
const GATE = `${q('#settings-open')} ${nap} ${q('#feedback-open')} ${nap}
  const gate = document.querySelector('#feedback-gate');
  if (!gate.open || !document.querySelector('#settings').open) throw new Error('Feedback did not open the grown-up check over Settings');
  const [, ga, gb] = document.querySelector('#gate-question').textContent.match(/what is (\\d+) \\+ (\\d+)\\?/) || [];
  if (!ga) throw new Error('the check asks no sum: ' + document.querySelector('#gate-question').textContent);
  const answer = (v) => { const i = document.querySelector('#gate-answer'); i.value = String(v); i.dispatchEvent(new Event('input', { bubbles: true })); ${q('#gate-ok')} };`;
const ESC = (sel) => `{ const d = document.querySelector('${sel}'); if (!d.requestClose) throw new Error('no requestClose in this Chrome'); d.requestClose(); await new Promise((r) => setTimeout(r, 50));
  if (d.open) throw new Error('Esc did not close ${sel}');
  if (document.activeElement !== document.querySelector('#feedback-open')) throw new Error('focus went to ' + (document.activeElement.id || document.activeElement.tagName) + ', not Feedback'); }`;
VIEWS['feedback-gate'] = { js: `${GATE} ${CENTERED('#feedback-gate')}
  answer(+ga + +gb + 1); ${nap}
  if (!gate.open || document.querySelector('#gate-wrong').hidden) throw new Error('a wrong answer did not say so, or closed the check');
  if (document.querySelector('#feedback').open) throw new Error('a wrong answer opened Feedback');` };
VIEWS.feedback = { js: `const ev = window.isopix.events; ${SHARE_ON} ${GATE} ${ESC('#feedback-gate')}
  ${q('#feedback-open')} ${nap} { const [, a, b] = document.querySelector('#gate-question').textContent.match(/(\\d+) \\+ (\\d+)/); answer(+a + +b); } ${nap}
  const box = document.querySelector('#feedback'), text = document.querySelector('#feedback-text'), send = document.querySelector('#feedback-send');
  if (gate.open || !box.open) throw new Error('the right answer did not open Feedback');
  ${CENTERED('#feedback')} ${ESC('#feedback')}
  ${q('#feedback-open')} ${nap} { const [, a, b] = document.querySelector('#gate-question').textContent.match(/(\\d+) \\+ (\\d+)/); answer(+a + +b); } ${nap}
  if (document.activeElement !== text) throw new Error('the box does not have focus');
  if (!send.disabled) throw new Error('Send is on with nothing typed');
  const type = (v) => { text.value = v; text.dispatchEvent(new Event('input', { bubbles: true })); };
  type('   '); if (!send.disabled) throw new Error('Send is on with only spaces');
  const said = 'Zebra crossing idea from a look run';
  type(said); if (send.disabled) throw new Error('Send is off with something typed');
  const sent = [], realFetch = window.fetch;
  const reply = (status) => { window.fetch = async (url, init) => { sent.push({ url, init }); return new Response(null, { status }); }; };
  const status = () => document.querySelector('#feedback-status').textContent;
  reply(503); send.click(); await new Promise((r) => setTimeout(r, 100));
  if (status() !== "Couldn't send. Please try again." || text.value !== said) throw new Error('a failed send said ' + status() + ' and left ' + text.value);
  reply(204); send.click(); await new Promise((r) => setTimeout(r, 100));
  window.fetch = realFetch;
  if (status() !== 'Thanks! Sent. 💌' || text.value !== '') throw new Error('a sent message said ' + status() + ' and left ' + text.value);
  const [one, two] = sent, h = one.init.headers;
  if (sent.length !== 2 || one.url !== '/api/feedback' || one.init.body !== said || one.init.credentials !== 'omit' || h['content-type'] !== 'text/plain;charset=UTF-8'
    || h['x-app-version'] !== window.ISOPIX_VERSION || !/^[0-9a-f-]{36}$/.test(h['x-feedback']) || two.init.headers['x-feedback'] !== h['x-feedback']) throw new Error('the requests were ' + JSON.stringify(sent));
  if (!ev.queued().records.length) throw new Error('nothing was recorded, so this proves nothing');
  if (JSON.stringify(ev.queued()).includes('Zebra')) throw new Error('the feedback text reached a usage event');
  type('The stamps drawer is great. Could the paper be blue?');` };
// A first visit: a fresh profile (storage cleared, never marked welcomed)
// opens on the card by itself, over an empty drawing.
const SILLY = /^([A-Z])[a-z]+ \1[a-z]+$/;
VIEWS['welcome-first'] = { fresh: true, js: `if (!document.querySelector('#welcome').open) throw new Error('a first visit did not open the welcome');
  if (!${SILLY}.test(window.isopix.drawingName)) throw new Error('the first drawing has no silly name: ' + window.isopix.drawingName);
  ${TOUR}` };
// The question about play data (web/ui/share.js): it opens by itself, with nothing recorded,
// queued or coded before an answer; canceling the sum or missing it is no yes.
const NOTHING = `{ const ks = Object.keys(localStorage).filter((k) => /events:isopix:|isopix-usage|isopix-share-/.test(k)), n = window.isopix.events.queued().records.length;
  if (ks.length || n || window.isopix.events.session) throw new Error('before a yes: ' + n + ' records, keys ' + ks); }`;
const ASKED = `const ask = document.querySelector('#share-ask'), said = () => localStorage.getItem('isopix-share');
  if (!ask.open || said() !== null) throw new Error('the question did not open, or was answered: ' + said()); ${NOTHING}`;
VIEWS['share-ask'] = { fresh: true, js: `${ASKED} ${CENTERED('#share-ask')}
  if (document.activeElement.id !== 'share-title') throw new Error('an answer is preselected: ' + document.activeElement.id);
  const [no, yes] = ['#share-no', '#share-yes'].map((s) => document.querySelector(s).getBoundingClientRect());
  if (Math.abs(no.width - yes.width) > 0.5 || Math.abs(no.height - yes.height) > 0.5) throw new Error('the buttons are not the same size');
  document.dispatchEvent(new KeyboardEvent('keydown', { key: 'd', bubbles: true })); if (!ask.open) throw new Error('a key closed the question');
  const gate = document.querySelector('#feedback-gate');
  ${q('#share-yes')} ${SUM(1)} if (gate.open || !ask.open || said() !== null) throw new Error('a wrong sum did not go back to the question, or answered');
  ${q('#share-yes')} ${nap} if (!gate.open || !document.querySelector('#gate-wrong').hidden) throw new Error('Yes did not ask a fresh sum');
  gate.requestClose(); ${nap} if (!ask.open || said() !== null) throw new Error('canceling the sum answered, or closed the question'); ${NOTHING}
  document.querySelector('#share-title').focus();` };
VIEWS['share-sum'] = { fresh: true, js: `${ASKED} ${q('#share-yes')} ${nap} if (!document.querySelector('#feedback-gate').open) throw new Error('Yes did not open the sum');` };
// Yes, with something drawn before it: what follows is recorded, nothing from before.
VIEWS['share-yes'] = { fresh: true, js: `{ ${DRAW} } ${ASKED} ${q('#share-yes')} ${SUM()} ${nap}
  if (ask.open || said() !== 'yes') throw new Error('the right sum did not say yes');
  const recs = () => { const { records, batches } = window.isopix.events.queued(); return [...batches.flatMap((b) => b.body.trim().split('\\n')), ...records].map((l) => JSON.parse(l)); };
  if (recs().length) throw new Error('recorded from before the yes: ' + JSON.stringify(recs()));
  ${q('[data-tool="eraser"]')} dispatchEvent(new PageTransitionEvent('pagehide'));
  const got = recs(), close = got.find((r) => r.event === 'app.close');
  if (got[0].event !== 'control.use' || got[0].seq !== 0 || got.some((r) => /^(app.open|perf.load|isopix.strokes)$/.test(r.event)) || !(close.details.shown_ms < 2000)) throw new Error('not only what came after the yes: ' + JSON.stringify(got));` };
// No, and Esc: off, saved, never asked again; an old release's queue is gone.
VIEWS['share-no'] = { fresh: true, js: `${ASKED} ${q('#share-no')} ${nap} if (ask.open || said() !== 'no') throw new Error('No thanks did not save a no');
  ${q('[data-tool="eraser"]')} ${NOTHING}
  localStorage.removeItem('isopix-share'); ask.showModal(); ask.requestClose(); ${nap} if (said() !== 'no') throw new Error('Esc did not save a no'); ${NOTHING}` };
// After the welcome, never on top of it; into a lesson, only once the lesson is over.
VIEWS['share-first'] = { fresh: true, js: `const w = document.querySelector('#welcome'), ask = document.querySelector('#share-ask');
  if (ask.open) { ask.remove(); throw new Error('the question opened on top of the welcome'); }
  if (!w.open) throw new Error('no welcome'); ${q('#welcome-tour')} ${nap}
  if (!window.isopix.tour.active() || ask.open) throw new Error('the question opened over the lesson');
  window.isopix.tour.stop(); [...document.querySelectorAll('button')].find((b) => b.textContent === 'Back to my drawing').click(); await new Promise((r) => setTimeout(r, 300));
  if (!ask.open) throw new Error('the question did not follow the lesson'); ${NOTHING}` };
// Lessons (web/lessons.js, web/tour.js). A stroke on the paper, through the real handlers.
const STROKE = `const st = document.querySelector('#stage');
  const fp = (type, x, y) => st.dispatchEvent(new PointerEvent(type, { clientX: x, clientY: y, pointerId: 7, pointerType: 'touch', isPrimary: true, bubbles: true, button: 0, buttons: type === 'pointerup' ? 0 : 1 }));
  const stroke = async (x, y) => { fp('pointerdown', x, y); for (let i = 1; i <= 8; i++) fp('pointermove', x + i * 9, y + i * 3); fp('pointerup', x + 72, y + 24); await new Promise((r) => setTimeout(r, 120)); };`;
const STEP = `const tour = () => window.isopix.tour.state(); const say = () => document.querySelector('#tour .tour-say').textContent;
  const at = (i) => { if (tour()?.index !== i) throw new Error('lesson at step ' + (tour()?.index) + ', not ' + i + ': ' + say()); };`;
// Show me around: Basics starts in a practice drawing; a stroke moves it to the cube step.
// The lesson views start fresh. A lesson used to keep the size and view it started in,
// so after a view that left a coarser one their short first stroke made fewer than
// the 3 cells Basics asks for (found when `--shards 4` changed the order, 2026-10-20).
// Lessons now start at the default size and a fresh view (lesson-size, below).
VIEWS.lesson = { fresh: true, js: `${q('#settings-open')} ${nap} ${q('#welcome-again')} ${nap} ${q('#welcome-tour')} ${nap} ${STROKE} ${STEP}
  if (window.isopix.drawingName !== 'Practice') throw new Error('not a practice drawing: ' + window.isopix.drawingName);
  at(0); await stroke(innerWidth * 0.4, innerHeight * 0.4); at(1);
  if (window.isopix.settings.brush !== 'hexagon') throw new Error('the cube step did not pick the Hexagon brush');
  if (!document.querySelector('#options').classList.contains('tour-target')) throw new Error('the cube step does not point at the shapes button');` };
// All of Basics over a drawing of one's own: Back to my drawing gives it back
// untouched; a second run, kept, asks first (that drawing is in no file).
// Fresh, like `lesson`: see there.
VIEWS['lesson-end'] = { fresh: true, js: `${DRAW} ${STROKE} ${STEP} const a = window.isopix; const mine = a.drawing.cells.size, name = a.drawingName;
  const run = async () => {
    a.tour.start('basics'); await new Promise((r) => setTimeout(r, 150)); at(0);
    await stroke(innerWidth * 0.4, innerHeight * 0.45); at(1);
    await stroke(innerWidth * 0.5, innerHeight * 0.5); at(2);
    document.querySelector('#notches .notch[data-n="1"]').dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 0 }));
    await stroke(innerWidth * 0.45, innerHeight * 0.55); at(3);
    ${q('#undo')} at(4); ${q('#redo')} at(5); ${q('#zoom-in')} at(6); ${q('#fit-view')}
    await new Promise((r) => setTimeout(r, 150));
    if (!tour()?.ending) throw new Error('Basics did not end: ' + say());
  };
  await run();
  const btn = (t) => [...document.querySelectorAll('#tour button')].find((b) => b.textContent === t);
  btn('Back to my drawing').click(); await new Promise((r) => setTimeout(r, 150));
  if (a.drawing.cells.size !== mine || a.drawingName !== name) throw new Error('Back did not bring the drawing back: ' + a.drawing.cells.size + ' cells, ' + a.drawingName);
  if (a.tour.active()) throw new Error('the lesson is still on');
  // Keep it adds the practice drawing as another drawing; theirs stays in Drawings, as it was.
  const mineId = a.drawingId;
  await run(); const practice = a.drawing.cells.size;
  btn('Keep it').click(); await new Promise((r) => setTimeout(r, 600));
  if (a.drawing.cells.size !== practice || a.drawingName === 'Practice' || a.tour.active()) throw new Error('Keep it did not keep the practice drawing');
  if (a.drawingId === mineId || !a.gallery.some((e) => e.id === mineId && e.name === name)) throw new Error('Keep it took the place of their drawing');` };
// A lesson starts at the default grid size and a fresh view, and gives the person's
// back at the end (owner, 2026-10-21, questions.md card 17): from the coarsest size,
// locked, zoomed out, Basics starts at size 2, unlocked, at the home zoom; its short
// first stroke finishes step 1; Stop lesson, Back to my drawing gives back size 0,
// the lock and the zoom.
VIEWS['lesson-size'] = { fresh: true, js: `${STROKE} ${STEP} const a = window.isopix, { HOME_ZOOM } = await import('./engine/view.js');
  a.settings.notch = 0; a.settings.locked = true; a.settings.lockedLevel = 0; a.view.zoom = HOME_ZOOM / 4; window.dispatchEvent(new Event('resize')); ${nap}
  const z0 = a.view.zoom;
  a.tour.start('basics'); ${nap} at(0);
  if (a.settings.notch !== 2 || a.settings.locked || Math.abs(a.view.zoom - HOME_ZOOM) > 1e-6) throw new Error('Basics did not start at size 2, unlocked, at the home zoom: notch ' + a.settings.notch + ', locked ' + a.settings.locked + ', zoom ' + a.view.zoom);
  await stroke(innerWidth * 0.4, innerHeight * 0.4); at(1);
  const btn = (t) => [...document.querySelectorAll('#tour button')].find((b) => b.textContent === t);
  btn('Stop lesson').click(); ${nap} btn('Back to my drawing').click(); ${nap}
  if (a.tour.active()) throw new Error('the lesson is still on');
  if (a.settings.notch !== 0 || !a.settings.locked || a.settings.lockedLevel !== 0 || Math.abs(a.view.zoom - z0) > 1e-6) throw new Error('the size, lock or zoom did not come back: notch ' + a.settings.notch + ', locked ' + a.settings.locked + ', zoom ' + a.view.zoom + ' not ' + z0);` };
// Help lists the lessons first, each folded with its step count and Start inside.
VIEWS['help-lessons'] = { js: `${q('#settings-open')} ${nap} ${q('#settings-help')} ${nap}
  const head = document.querySelector('#help-body .set-head[aria-controls="lesson-basics"]');
  if (!head) throw new Error('Help has no Basics lesson'); if (head.getAttribute('aria-expanded') !== 'true') head.click(); // folds are remembered
  if (!document.querySelector('[data-lesson="basics"]').getClientRects().length) throw new Error('Start Basics is not shown');` };
// The loading screen, shown again over the app: mid-sweep, and after 10 s.
const LOADING = (p, slow) => `const l = document.getElementById('loading'), s = l.querySelector('.loading-sweep');
  l.className = 'loading${slow ? ' slow' : ''}'; l.hidden = false; l.querySelector('.loading-slow').hidden = ${!slow};
  for (const e of [s, l.querySelector('.loading-bar')]) { e.style.animation = 'none'; e.style.opacity = '1'; }
  s.style.setProperty('--p', '${p}');
  if (getComputedStyle(l).display === 'none') throw new Error('the loading screen did not show');`;
VIEWS.loading = { js: LOADING('220deg', false) };
VIEWS['loading-slow'] = { js: LOADING('324deg', true) };
// The Drawing sheet after 🎲: a different silly name, in the field too.
VIEWS['name-roll'] = { js: `${q('#drawing-open')} ${nap}
  const before = window.isopix.drawingName; ${q('#name-roll')} ${nap}
  const after = window.isopix.drawingName;
  if (after === before || !${SILLY}.test(after) || document.querySelector('#drawing-name').value !== after) throw new Error('🎲 gave ' + after + ' after ' + before);` };
VIEWS.help = { js: `document.dispatchEvent(new KeyboardEvent('keydown', { key: '?', bubbles: true }));
  if (!document.querySelector('#help').open) throw new Error('? did not open Help');` };
VIEWS.protect = { js: `${PROTECT} window.isopix.settings.locked = false;` };
VIEWS.hoverskip = { js: `${PROTECT}
  document.querySelector('#protect-close').click();
  f('pointermove', x + 12, y + 3, 0);
  if (!window.isopix.ghostSkip) throw new Error('the hover preview shows no skipped cells');
  window.isopix.settings.locked = false;` };

// Move mode: the hand on the zoom rail makes one finger pan and draw nothing;
// tapping a tool draws again.
VIEWS.move = { js: `${DRAW} const a = window.isopix, n = a.drawing.cells.size, cx = a.view.cx;
  ${q('#move-mode')} if (!a.moveMode) throw new Error('the hand did not turn Move on');
  fire('pointerdown', w * 0.5, h * 0.5, 7); for (let i = 1; i <= 6; i++) fire('pointermove', w * 0.5 - i * 20, h * 0.5, 7); fire('pointerup', w * 0.5 - 120, h * 0.5, 7);
  if (a.drawing.cells.size !== n) throw new Error('a drag in Move mode drew cells');
  if (!(a.view.cx > cx)) throw new Error('a drag in Move mode did not move the view');
  ${q('[data-tool="pencil"]')} if (a.moveMode) throw new Error('tapping a tool left Move on');
  ${q('#move-mode')}` };
// Two fingers: a first finger held still is not a stroke, and the finger left
// after the pinch pans instead of drawing.
VIEWS.pinchpan = { js: `${q('[data-tool="pencil"]')} const a = window.isopix, c = document.querySelector('#stage');
  const f = (type, x, y, id) => c.dispatchEvent(new PointerEvent(type, { clientX: x, clientY: y, pointerId: id, pointerType: 'touch', isPrimary: id === 11, bubbles: true, button: 0, buttons: type === 'pointerup' ? 0 : 1 }));
  const x = innerWidth * 0.5, y = innerHeight * 0.45;
  f('pointerdown', x, y, 11); await new Promise((r) => setTimeout(r, 650)); f('pointermove', x + 3, y, 11);
  f('pointerdown', x + 80, y, 12); f('pointermove', x + 100, y, 12); f('pointerup', x + 100, y, 12);
  const cx = a.view.cx; for (let i = 1; i <= 5; i++) f('pointermove', x + 3 + i * 20, y, 11); f('pointerup', x + 103, y, 11);
  if (a.drawing.cells.size) throw new Error('two fingers left ' + a.drawing.cells.size + ' cells drawn');
  if (!(a.view.cx < cx)) throw new Error('the finger left after a pinch did not pan');` };
// Save drawing with the browser's Save dialog (stubbed: headless has no dialog):
// the first Save asks, the next writes the same file, and the dot follows
// changes, but only once there is a file (never before the first save).
VIEWS['save-file'] = { js: `window.isopix.file = { name: null, at: null, via: null, dirty: false, handle: null }; // each width starts with no file
  ${DRAW} const a = window.isopix; let asked = 0, writes = 0;
  const handle = { name: 'look.isopix.png', queryPermission: async () => 'granted', createWritable: async () => ({ write: async () => { writes++; }, close: async () => {} }) };
  window.showSaveFilePicker = async () => { asked++; return handle; };
  const dot = () => document.querySelector('#file-save').classList.contains('unsaved');
  // Save makes a PNG with the drawing inside, which takes longer on a busy machine: wait for the write, up to 3 s.
  const wrote = async (n) => { for (let i = 0; i < 60 && writes < n; i++) await new Promise((r) => setTimeout(r, 50)); await new Promise((r) => setTimeout(r, 50)); };
  ${q('#drawing-open')} if (dot()) throw new Error('a Save dot before the drawing was ever saved to a file');
  ${q('#file-save')} await wrote(1);
  if (asked !== 1 || writes !== 1 || dot()) throw new Error('first Save: asked ' + asked + ', wrote ' + writes + ', dot ' + dot());
  ${q('#file-save')} await wrote(2);
  if (asked !== 1 || writes !== 2) throw new Error('second Save asked again or did not write: asked ' + asked + ', wrote ' + writes);
  if (document.querySelector('#file-saveas').hidden) throw new Error('Save a copy is hidden with a file to write to');
  document.querySelector('#drawing').close(); { ${DRAW} }
  if (!dot()) throw new Error('no dot after a change');
  ${q('#drawing-open')} if (!/Changed since/.test(document.querySelector('#file-status').textContent)) throw new Error('file line: ' + document.querySelector('#file-status').textContent);` };

function usage(msg) {
  if (msg) console.error(`❌ ${msg}`);
  // Built from VIEWS, so the list cannot fall behind the views (test/docs.test.mjs reads it).
  console.error(`usage: just look [${Object.keys(VIEWS).join('|')} ...] [--all] [--js CODE] [--url URL] [--out DIR] [--widths 320,375] [--height PX] [--light|--dark] [--shards N | --shard I/N] [--list]`);
  process.exit(msg ? 2 : 0);
}
const opts = { screens: [], widths: [320, 375, 700, 900, 1100], js: '', url: null, out: null, height: 800, scheme: null, shard: null, shards: 1, list: false };
const argv = process.argv.slice(2);
const pass = []; // the arguments each shard of --shards gets, besides its own --shard and --out
for (let i = 0; i < argv.length; i++) {
  const a = argv[i], at = i;
  if (a === '--help' || a === '-h') usage();
  else if (a === '--out') { opts.out = argv[++i]; continue; }
  else if (a === '--list') { opts.list = true; continue; }
  else if (a === '--shard') { try { opts.shard = parseShard(argv[++i]); } catch (e) { usage(e.message); } continue; }
  else if (a === '--shards') {
    opts.shards = Number(argv[++i]);
    if (!(Number.isInteger(opts.shards) && opts.shards >= 1)) usage(`--shards takes a count, like 4, not '${argv[i]}'`);
    continue;
  }
  else if (a === '--all') opts.screens.push(...Object.keys(VIEWS)); // every view, as CI runs it
  else if (a === '--js') opts.js = argv[++i];
  else if (a === '--url') opts.url = argv[++i];
  else if (a === '--height') opts.height = Number(argv[++i]);
  else if (a === '--widths') opts.widths = argv[++i].split(',').map(Number);
  else if (a === '--light' || a === '--dark') opts.scheme = a.slice(2);
  else if (VIEWS[a]) opts.screens.push(a);
  else usage(`unknown argument: ${a}`);
  pass.push(...argv.slice(at, i + 1));
}
if (!opts.screens.length) opts.screens = ['draw'];
if (opts.shard && opts.shards > 1) usage('--shard and --shards do not go together');
if (opts.shard) opts.screens = shard(opts.screens, opts.shard.i, opts.shard.n);
if (opts.list) { for (const v of opts.screens) console.log(v); process.exit(0); }
if (opts.shard && !opts.screens.length) { console.log(`no views in shard ${opts.shard.i}/${opts.shard.n}`); process.exit(0); }

const children = [];
process.on('exit', () => { for (const c of children) try { c.kill(); } catch { /* gone */ } });
process.on('SIGINT', () => process.exit(130));
process.on('SIGTERM', () => process.exit(143)); // --shards stops its shards this way: each then stops its own server and Chrome

// --shards N: this process runs none itself. Each shard is a whole `just look`
// (its own dev server, Chrome profile and screenshot folder); the output of
// every shard is printed in shard order once all have finished.
if (opts.shards > 1) {
  const n = opts.shards, t0 = Date.now();
  const runs = await Promise.all(Array.from({ length: n }, (_, k) => new Promise((resolve) => {
    const out = opts.out ? ['--out', path.join(opts.out, String(k + 1))] : [];
    const c = spawn(process.execPath, [new URL(import.meta.url).pathname, ...pass, '--shard', `${k + 1}/${n}`, ...out], { stdio: ['ignore', 'pipe', 'pipe'] });
    children.push(c);
    let text = '';
    c.stdout.on('data', (d) => { text += d; });
    c.stderr.on('data', (d) => { text += d; });
    c.on('close', (code, signal) => {
      const s = Math.round((Date.now() - t0) / 1000);
      console.log(`${code === 0 ? '✅' : '❌'} shard ${k + 1}/${n} ${code === 0 ? 'passed' : `failed (${signal || `exit ${code}`})`} in ${s} s`);
      resolve({ code, text });
    });
  })));
  runs.forEach((r, k) => console.log(`\n━━ shard ${k + 1}/${n}: ${shard(opts.screens, k + 1, n).join(' ')}\n${r.text.trimEnd()}`));
  const bad = runs.map((r, k) => r.code === 0 ? null : k + 1).filter(Boolean);
  const took = Math.round((Date.now() - t0) / 1000);
  console.log(bad.length ? `\n❌ shard${bad.length > 1 ? 's' : ''} ${bad.map((k) => `${k}/${n}`).join(', ')} failed (${took} s); each one's failures are under its heading above`
    : `\n✅ all ${n} shards passed in ${took} s (${opts.screens.length} views)`);
  process.exit(bad.length ? 1 : 0);
}

let base = opts.url;
const liveFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'look-live-')), 'version.json');
const setLive = (v) => fs.writeFileSync(liveFile, v ? JSON.stringify({ version: v, date: 'look' }) : JSON.stringify({ version: 'dev' }));
if (!base) {
  // Shards start their servers at once: a port another one took between
  // freePort() and the bind would leave this run talking to that server (and its
  // live version). So this server must answer with this run's own token.
  const token = path.basename(path.dirname(liveFile));
  for (let tries = 1; ; tries++) {
    fs.writeFileSync(liveFile, JSON.stringify({ version: 'dev', token }));
    const port = await freePort();
    const server = spawn('python3', [path.join(ROOT, 'tools/serve.py'), String(port), '--quiet'], { stdio: 'ignore', env: { ...process.env, ISOPIX_LIVE_VERSION: liveFile } });
    children.push(server);
    let gone = false;
    server.on('exit', () => { gone = true; });
    base = `http://localhost:${port}/`;
    const who = await waitFor('the dev server', async () => gone ? 'gone' : (await (await fetch(`${base}version.json`)).json()).token === token ? 'ours' : 'theirs').catch(() => 'none');
    if (who === 'ours') break;
    server.kill();
    if (tries === 5) { console.error(`🛑 the dev server did not start (5 ports tried; python3 tools/serve.py ${port} shows why)`); process.exit(1); }
  }
}
setLive(null);

const chrome = await launchChrome();
const { send, listeners } = await connect(await chrome.page());
const evaluate = (expression) => evaluateIn(send, expression);
let errors = [], csp = [], logs = [];
listeners.push((m) => {
  if (m.method === 'Runtime.consoleAPICalled' && m.params.type === 'log') logs.push(m.params.args.map((a) => a.value ?? a.description ?? '').join(' '));
  else if (m.method === 'Runtime.consoleAPICalled' && m.params.type === 'error') errors.push(m.params.args.map((a) => a.value ?? a.description ?? '').join(' '));
  else if (m.method === 'Runtime.exceptionThrown') { const d = m.params.exceptionDetails; errors.push(d.exception?.description?.split('\n')[0] || d.text); }
  else if (m.method === 'Log.entryAdded' && m.params.entry.level === 'error') {
    const { text, url } = m.params.entry;
    if (/Content Security Policy/i.test(text)) csp.push(text); else errors.push(`${text}${url ? ` (${url})` : ''}`);
  }
});
await send('Page.enable');
await skipWelcome(send);
await send('Runtime.enable');
await send('Log.enable');
// Without --light or --dark, Chrome follows this Mac's appearance.
if (opts.scheme) await send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: opts.scheme }] });

const MEASURE = (width) => `(() => {
  const reachable = (el) => {
    if (el.closest('[hidden], [inert], [aria-hidden="true"], dialog:not([open])')) return false;
    if (!el.getClientRects().length) return false;
    const s = getComputedStyle(el);
    return s.visibility !== 'hidden' && Number(s.opacity) > 0 && s.pointerEvents !== 'none';
  };
  const name = (el) => el.id ? '#' + el.id : JSON.stringify(el.getAttribute('aria-label') || el.textContent.trim().slice(0, 24) || el.className);
  const small = [], boxes = [], cut = [];
  let checked = 0;
  const scope = [...document.querySelectorAll('dialog[open]')].at(-1) || document;
  for (const el of scope.querySelectorAll('button, [role="button"], [role="slider"], select, input[type="range"], input[type="checkbox"], input[type="radio"], label.swatch')) {
    if (!reachable(el)) continue;
    const box = el.matches('input[type="checkbox"], input[type="radio"]') ? (el.closest('label') || el) : el;
    checked++;
    const r = box.getBoundingClientRect();
    const miss = [];
    if (r.height < ${MIN_TAP} - 0.5) miss.push(Math.round(r.height) + 'px tall');
    if (r.width < ${MIN_TAP} - 0.5) miss.push(Math.round(r.width) + 'px wide');
    if (miss.length) small.push(name(box) + ' ' + miss.join(' '));
    // Clip to scrolling parents (the palette row scrolls sideways inside itself).
    let v = { left: r.left, top: r.top, right: r.right, bottom: r.bottom };
    for (let e = box.parentElement; e; e = e.parentElement) {
      const cs = getComputedStyle(e);
      if (cs.overflowX === 'visible' && cs.overflowY === 'visible') continue;
      const c = e.getBoundingClientRect();
      v = { left: Math.max(v.left, c.left), top: Math.max(v.top, c.top), right: Math.min(v.right, c.right), bottom: Math.min(v.bottom, c.bottom) };
    }
    if (v.right - v.left > 2 && v.bottom - v.top > 2) boxes.push([box, v]);
    // Cut off by the side of the screen (a row of buttons wider than a phone: the page does not
    // scroll, so they are lost). Its own box, since the page clips it; a row that scrolls is fine,
    // and so is one a parent hides on purpose (the closed level rail clips the notches it is not on).
    let rolls = false;
    for (let e = box.parentElement; e && !rolls; e = e.parentElement) rolls = /auto|scroll/.test(getComputedStyle(e).overflowX);
    const clipped = v.right - v.left <= 0 || v.bottom - v.top <= 0;
    if (!rolls && !clipped && (r.left < -1 || r.right > innerWidth + 1)) cut.push(name(box) + ' (' + Math.round(r.left) + '–' + Math.round(r.right) + 'px)');
  }
  // A control pinned with position: sticky (the palette's add-color and auto-shade)
  // is meant to cover what scrolls under it in the same scroll box.
  const up = (el, test) => { for (let e = el.parentElement; e; e = e.parentElement) if (test(getComputedStyle(e))) return e; return null; };
  const pin = (el) => (getComputedStyle(el).position === 'sticky' ? el : up(el, (cs) => cs.position === 'sticky'));
  const scroller = (el) => up(el, (cs) => /auto|scroll/.test(cs.overflowX + cs.overflowY));
  const pinnedOver = (a, b) => !!pin(a) !== !!pin(b) && scroller(a) && scroller(a) === scroller(b);
  // An open menu (the ⋯ on a drawing, role="menu") floats over the sheet under it.
  const menuOver = (a, b) => !!a.closest('[role="menu"]') !== !!b.closest('[role="menu"]');
  // Two SVG shapes (the welcome cube's triangles) can share a box and not
  // touch: they overlap only if one sampled point of the shared box lies in both.
  const inFill = (el, px, py) => { const m = el.getScreenCTM(); if (!m) return false;
    const p = new DOMPoint(px, py).matrixTransform(m.inverse()); return el.isPointInFill(p); };
  const shapesApart = (a, b, ra, rb) => {
    if (!(a instanceof SVGGeometryElement && b instanceof SVGGeometryElement)) return false;
    const l = Math.max(ra.left, rb.left), r = Math.min(ra.right, rb.right), t = Math.max(ra.top, rb.top), btm = Math.min(ra.bottom, rb.bottom);
    for (let i = 0; i < 8; i++) for (let j = 0; j < 8; j++) {
      // Uneven offsets, so no sample lands on an edge two shapes share (a box diagonal).
      const px = l + (r - l) * (i + 0.37) / 8, py = t + (btm - t) * (j + 0.61) / 8;
      if (inFill(a, px, py) && inFill(b, px, py)) return false;
    }
    return true;
  };
  const overlaps = [];
  for (let i = 0; i < boxes.length; i++) for (let j = i + 1; j < boxes.length; j++) {
    const [a, ra] = boxes[i], [b, rb] = boxes[j];
    if (a.contains(b) || b.contains(a) || pinnedOver(a, b) || menuOver(a, b)) continue;
    const x = Math.min(ra.right, rb.right) - Math.max(ra.left, rb.left);
    const y = Math.min(ra.bottom, rb.bottom) - Math.max(ra.top, rb.top);
    if (x > 2 && y > 2 && !shapesApart(a, b, ra, rb)) overlaps.push(name(a) + ' ↔ ' + name(b) + ' (' + Math.round(Math.min(x, y)) + 'px)');
  }
  // The two top clusters sit in one row: Drawing, Undo, Redo on the left; the
  // Keep chip and Settings on the right. They must keep 8 px clear (in CI's Chrome
  // a long drawing name once pushed Redo 4 px into the chip, below the overlap check's 2 px).
  const edge = (sel, side) => { const rs = [...document.querySelectorAll(sel + ' > *')].filter(reachable).map((e) => e.getBoundingClientRect());
    return rs.length ? (side === 'right' ? Math.max(...rs.map((r) => r.right)) : Math.min(...rs.map((r) => r.left))) : null; };
  const tlRight = edge('.topleft', 'right'), trLeft = edge('.topright', 'left');
  const topGap = tlRight !== null && trLeft !== null && trLeft - tlRight < 8 ? Math.round(trLeft - tlRight) : null;
  // A dialog's header buttons keep 4 px clear of the header's bottom edge, where the
  // first section's line sits (Settings' ✕ once sat on it).
  const headClear = [...document.querySelectorAll('dialog[open] .menu > header')].flatMap((h) => {
    const btns = [...h.querySelectorAll('button')].filter(reachable);
    if (!btns.length) return [];
    const gap = h.getBoundingClientRect().bottom - Math.max(...btns.map((b) => b.getBoundingClientRect().bottom));
    return gap < 4 ? [{ dialog: '#' + h.closest('dialog').id, gap: Math.round(gap) }] : [];
  });
  return {
    sideways: Math.max(document.documentElement.scrollWidth, innerWidth) > ${width},
    scrollWidth: Math.max(document.documentElement.scrollWidth, innerWidth),
    small, overlaps, checked, topGap, headClear, cut,
    dialogSideways: [...document.querySelectorAll('dialog[open]')].filter((d) => d.scrollWidth > d.clientWidth).map((d) => '#' + d.id),
  };
})()`;

const out = opts.out ? path.resolve(opts.out) : fs.mkdtempSync(path.join(os.tmpdir(), 'look-'));
fs.mkdirSync(out, { recursive: true });
const rows = [];
for (const screen of opts.screens) {
  for (const w of opts.widths) {
    errors = []; csp = []; logs = [];
    await send('Emulation.setDeviceMetricsOverride', { width: w, height: opts.height, deviceScaleFactor: 1, mobile: w < 768 });
    // A fresh view first leaves the last page, which saves as it goes and would
    // undo the clear. It comes before `loaded`, so about:blank's load does not count.
    if (VIEWS[screen].fresh) {
      await send('Page.navigate', { url: 'about:blank' }); await sleep(300);
      await send('Storage.clearDataForOrigin', { origin: new URL(base).origin, storageTypes: 'all' });
    }
    const loaded = new Promise((r) => listeners.push(function once(m) {
      if (m.method === 'Page.loadEventFired') { listeners.splice(listeners.indexOf(once), 1); r(); }
    }));
    const live = VIEWS[screen].live;
    setLive(live ? live[0] : null);
    await send('Page.navigate', { url: `${base}?look=${screen}-${w}` });
    await loaded;
    await sleep(500);
    // The loading screen finishes its turn and fades once the app is ready.
    await waitFor('the loading screen to go', () => evaluate(`document.getElementById('loading')?.hidden !== false`), 8000).catch(() => {});
    if (live) setLive(live[1]);
    const row = { screen, w, extra: [] };
    try {
      // Each width starts from a blank drawing, not the last width's autosave: no cells, lit
      // from the left (light flips it), at the home view (zoom zooms in).
      if (!VIEWS[screen].fresh) await evaluate(`(async () => { const a = window.isopix; a.drawing.clear(); a.drawing.light = 'left'; a.view.reset(); a.selection = null; })()`);
      if (VIEWS[screen].js) await evaluate(`(async () => { ${VIEWS[screen].js} })()`);
      if (opts.js) await evaluate(`(async () => { ${opts.js} })()`);
    } catch (err) { row.extra.push(`script failed: ${err.message.split('\n')[0]}`); }
    await sleep(400);
    const m = await evaluate(MEASURE(w));
    const shot = path.join(out, `${screen}-${w}.png`);
    const r = await send('Page.captureScreenshot', { format: 'png' });
    fs.writeFileSync(shot, Buffer.from(r.data, 'base64'));
    // Save now, so what this row leaves always reaches the next one. Left to the 800 ms
    // autosave and the save on leaving the page, it got there only when the runner was
    // slow (4 shards at once on CI), and a leak failed there and nowhere else (2026-10-21).
    await evaluate(`(async () => { await (await import('./app.js')).flushSave(); })()`).catch(() => {});
    Object.assign(row, m, { errors: [...new Set(errors)], csp: [...new Set(csp)], logs: [...logs], shot });
    for (const d of m.dialogSideways) row.extra.push(`${d} scrolls sideways`);
    for (const o of m.overlaps) row.extra.push(`overlap: ${o}`);
    for (const h of m.headClear) row.extra.push(`${h.dialog} header: buttons end ${h.gap}px above the line under it (need 4)`);
    for (const c of m.cut) row.extra.push(`cut off by the side of the screen: ${c}`);
    if (m.topGap !== null) row.extra.push(`top bar: the left cluster ends ${m.topGap}px from the right one (need 8)`);
    if (!m.checked) row.extra.push('no buttons found: the page did not render');
    row.ok = !m.sideways && !row.errors.length && !row.csp.length && !m.small.length && !row.extra.length;
    rows.push(row);
  }
}

const pad = (s, n) => String(s).padEnd(n);
const VW = Math.max(11, ...opts.screens.map((v) => v.length + 2)); // the view column fits the longest name
console.log(`${pad('view', VW)}${pad('width', 6)}${pad('sideways', 10)}${pad('errors', 7)}${pad('csp', 5)}${pad('<44px', 6)}${pad('controls', 9)}result`);
for (const r of rows) {
  console.log(pad(r.screen, VW) + pad(r.w, 6) + pad(r.sideways ? `yes ${r.scrollWidth}` : 'no', 10)
    + pad(r.errors.length, 7) + pad(r.csp.length, 5) + pad(r.small.length, 6) + pad(r.checked, 9) + (r.ok ? '✅' : '❌'));
}
for (const r of rows.filter((x) => !x.ok)) {
  console.log(`\n${r.screen} @ ${r.w}px:`);
  for (const e of r.extra) console.log(`  ⚠️  ${e}`);
  if (r.sideways) console.log(`  ↔️  page is ${r.scrollWidth}px wide in a ${r.w}px window`);
  for (const e of r.errors) console.log(`  💥 ${e}`);
  for (const e of r.csp) console.log(`  🚫 ${e}`);
  if (r.small.length) console.log(`  👆 under ${MIN_TAP}px: ${r.small.join(', ')}`);
}
for (const r of rows.filter((x) => x.logs?.length)) for (const l of r.logs) console.log(`📝 ${r.screen} ${r.w}: ${l}`);
console.log(`\n📸 screenshots: ${out}`);
process.exit(rows.every((r) => r.ok) ? 0 : 1);
