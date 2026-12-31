// How Save reaches a file on each kind of device (web/storage.js saveMethod).
import test from 'node:test';
import assert from 'node:assert/strict';
import { saveMethod, offersIsopixFile, pickerAccept, loadSettings, saveSettings, savedShare, saveShare, shareAtStart } from '../web/storage.js';

test('the Save dialog where the browser has one; the share sheet on iPhone and iPad; else a download', () => {
  assert.equal(saveMethod({ picker: true }), 'picker', 'Chrome or Edge on a computer');
  assert.equal(saveMethod({ picker: true, shareFiles: true, ios: true }), 'picker');
  assert.equal(saveMethod({ ios: true, shareFiles: true }), 'share', 'iPhone, iPad: Save to Files');
  assert.equal(saveMethod({ ios: true, shareFiles: false }), 'download', 'an old iPhone without file sharing');
  assert.equal(saveMethod({ shareFiles: true }), 'download', 'Android: a download, not the share sheet');
  assert.equal(saveMethod({}), 'download', 'Firefox, Safari on a Mac');
  assert.equal(saveMethod(), 'download');
});

test('the .isopix file is offered everywhere except iPhone and iPad, where Save always makes the PNG', () => {
  assert.equal(offersIsopixFile({ ios: true }), false);
  assert.equal(offersIsopixFile({ ios: false }), true);
  assert.equal(offersIsopixFile(), true);
});

test('Open filters by type, except on iPhone and iPad, where an .isopix from a computer must not be greyed out', () => {
  const accept = { 'image/png': ['.png'], 'application/x-isopix': ['.isopix'] };
  assert.equal(pickerAccept(accept), '.png,.isopix,image/png,application/x-isopix');
  assert.equal(pickerAccept(accept, { ios: true }), '');
});

// A stand-in localStorage for one test, holding `init`.
function hold(t, init) {
  const had = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  t.after(() => (had ? Object.defineProperty(globalThis, 'localStorage', had) : delete globalThis.localStorage));
  return (items) => {
    const m = new Map(Object.entries(items ?? init ?? {}));
    Object.defineProperty(globalThis, 'localStorage', { configurable: true, get: () => ({ getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)) }) });
    return m;
  };
}

test('Share play data: only a yes to the question is a yes; an old off is a no; an old on is no answer', (t) => {
  const set = hold(t);
  const start = (settings, share) => { set({ ...(settings === null ? {} : { 'isopix-settings': settings }), ...(share === undefined ? {} : { 'isopix-share': share }) }); return [shareAtStart(), savedShare()]; };
  assert.deepEqual(start(null), [null, null], 'a first visit: ask');
  assert.deepEqual(start('{"gray":true}'), [null, null], 'settings with no old switch: ask');
  assert.deepEqual(start('{"usage":true}'), [null, null], 'on by default was never a yes: ask');
  assert.deepEqual(start('{"usage":false}'), ['no', 'no'], 'turned off: stays off, not asked');
  assert.deepEqual(start('{"usage":false}', 'yes'), ['yes', 'yes'], 'the answer wins over the old switch');
  assert.deepEqual(start('{"usage":true}', 'no'), ['no', 'no']);
  assert.deepEqual(start('{"usage":true}', 'maybe'), [undefined, undefined], 'an answer that cannot be read: off, not asked');
  for (const raw of ['{oops', '', 'null', '[]', '7', '"x"', '{"usage":"no"}', '{"usage":null}']) {
    assert.deepEqual(start(raw), [undefined, null], `settings saved as ${raw} may have held an off: off for this run, not asked`);
  }
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, get: () => { throw new Error('SecurityError'); } });
  assert.deepEqual([shareAtStart(), savedShare()], [undefined, undefined], 'storage blocked');
});

test('Share play data: saving the settings never touches the answer, and a no reaches tabs of an older release', (t) => {
  const m = hold(t)({ 'isopix-settings': '{"usage":true,"gray":true}' });
  saveShare('yes');
  saveSettings(loadSettings({ gray: false }));
  assert.equal(savedShare(), 'yes');
  assert.deepEqual(JSON.parse(m.get('isopix-settings')), { gray: true }, 'the old switch is gone from the settings');
  saveShare('no');
  assert.equal(savedShare(), 'no');
  assert.deepEqual(JSON.parse(m.get('isopix-settings')), { gray: true, usage: false });
});
