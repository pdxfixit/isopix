// web/agent.js reads a User-Agent as the names of the browser and the system
// for app.open (web/events.js): one of its own lists, never a version, never
// the string (docs/privacy-policy.md, "The kind of device").
import test from 'node:test';
import assert from 'node:assert/strict';
import { parseAgent, BROWSERS, SYSTEMS } from '../web/agent.js';
import { agentOf, cleanDetails } from '../web/events.js';

const MAC = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15';
// [User-Agent, touch points, os, browser]
const CASES = [
  ['Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1', 5, 'iOS', 'safari'],
  ['Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/129.0 Mobile/15E148 Safari/604.1', 5, 'iOS', 'chrome'],
  ['Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) FxiOS/131.0 Mobile/15E148 Safari/605.1.15', 5, 'iOS', 'firefox'],
  [MAC, 5, 'iOS', 'safari'], // an iPad asking for the desktop site
  [MAC, 0, 'macOS', 'safari'],
  ['Mozilla/5.0 (Linux; Android 14; SM-X710) AppleWebKit/537.36 (KHTML, like Gecko) SamsungBrowser/26.0 Chrome/122.0 Safari/537.36', 5, 'Android', 'samsung'],
  ['Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/129.0 Mobile Safari/537.36 OPT/4.5', 5, 'Android', 'opera'],
  ['Mozilla/5.0 (X11; CrOS x86_64 14541.0.0) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/129.0 Safari/537.36', 10, 'ChromeOS', 'chrome'],
  ['Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/129.0 Safari/537.36 Edg/129.0', 0, 'Windows', 'edge'],
  ['Mozilla/5.0 (X11; Linux x86_64; rv:131.0) Gecko/20100101 Firefox/131.0', 0, 'Linux', 'firefox'],
  ['', 0, 'Other', 'other'],
  [undefined, undefined, 'Other', 'other'],
];

test('app.open names the browser (lower case) and the system, an iPad asking for the desktop site included', () => {
  for (const [userAgent, maxTouchPoints, os, browser] of CASES) {
    assert.deepEqual(agentOf({ userAgent, maxTouchPoints }), { os, browser }, String(userAgent));
  }
});

test('the names come from fixed lists and pass the detail filter; no version or string gets through', () => {
  for (const [userAgent, maxTouchPoints] of [...CASES, ['Bob Smith 12.3 at home', 0]]) {
    const { os, browser } = agentOf({ userAgent, maxTouchPoints });
    assert.ok(SYSTEMS.includes(os), os);
    assert.ok(BROWSERS.map((b) => b.toLowerCase()).includes(browser), browser);
    assert.deepEqual(cleanDetails('app.open', { os, browser, ua: userAgent }), { os, browser });
  }
  for (const name of [...BROWSERS, ...SYSTEMS]) assert.doesNotMatch(name, /[\d./]/);
  assert.deepEqual(Object.keys(parseAgent(MAC)), ['browser', 'os']);
});
