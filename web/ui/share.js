// Sharing play data: off until a grown-up says yes. The question comes once
// per browser, the first time the app opens, never on top of the welcome or a
// lesson; the switch is at the bottom of Settings. A yes, in either place,
// needs the grown-up sum (feedback.js); a wrong answer or closing the sum
// decides nothing. A no needs none. The answer is kept by
// storage.js (SHARE_KEY), one for every tab; events.js reads it before every
// record and every send.

import * as store from '../storage.js';
import { $, app } from '../app.js';
import { openGate } from './feedback.js';

let due = false; // this opening may ask

export const sharing = () => store.savedShare() === 'yes';

// The answer changed, here or in another tab.
function changed() {
  app.events?.check(); // off: the queue is emptied now
  $('#opt-usage').checked = sharing();
  if (store.savedShare() !== null && $('#share-ask').open) $('#share-ask').close();
}
function answer(a) {
  due = false;
  store.saveShare(a);
  changed();
}

export function startShare() {
  due = store.shareAtStart() === null;
}
export function askShare() {
  if (!due || store.savedShare() !== null || app.tour?.active()) return;
  const open = document.querySelector('dialog[open]');
  if (open) { open.addEventListener('close', askShare, { once: true }); return; } // wait for it
  due = false;
  $('#share-ask').showModal();
}

export function wireShare() {
  $('#share-yes').addEventListener('click', () => openGate($('#share-yes'), () => answer('yes'), { once: true }));
  // No thanks, Esc or the back button: a no. A right sum answered before this closes.
  $('#share-ask').addEventListener('close', () => { if (store.savedShare() === null) answer('no'); });
  $('#opt-usage').addEventListener('change', (e) => {
    if (!e.target.checked) return answer('no');
    e.target.checked = false; // on only once the sum is right
    openGate(e.target, () => answer('yes'), { once: true });
  });
  // Fires only for another tab's save (key null: everything was cleared).
  addEventListener('storage', (e) => { if (e.key === store.SHARE_KEY || e.key === null) changed(); });
}
