// How Save reaches a file on each kind of device (web/storage.js saveMethod).
import test from 'node:test';
import assert from 'node:assert/strict';
import { saveMethod, offersIsopixFile, pickerAccept, loadSettings, savedUsage } from '../web/storage.js';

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

test('Share play data: on at a first visit, as saved after that, and off when what is saved cannot be read', (t) => {
  const had = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  t.after(() => (had ? Object.defineProperty(globalThis, 'localStorage', had) : delete globalThis.localStorage));
  const load = (get) => {
    Object.defineProperty(globalThis, 'localStorage', { configurable: true, get });
    return [loadSettings({ usage: true, gray: false }).usage, savedUsage()];
  };
  const holding = (raw) => () => ({ getItem: () => raw });
  assert.deepEqual(load(holding(null)), [true, null], 'a first visit');
  assert.deepEqual(load(holding('{"gray":true}')), [true, null], 'settings from before the switch');
  assert.deepEqual(load(holding('{"usage":true}')), [true, true]);
  assert.deepEqual(load(holding('{"usage":false}')), [false, false]);
  for (const raw of ['{oops', '', 'null', '[]', '7', '"x"', '{"usage":"no"}', '{"usage":null}']) {
    assert.deepEqual(load(holding(raw)), [false, undefined], `saved as ${raw}`);
  }
  assert.deepEqual(load(() => { throw new Error('SecurityError'); }), [false, undefined], 'storage blocked');
});
