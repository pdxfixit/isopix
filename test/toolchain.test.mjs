// One place for each tool version, so CI, a cloud session and the docs cannot drift:
// Node comes from .node-version, and the `just` CI installs (both in
// .github/actions/setup, which every job that runs `just` uses) is the one tools/cloud_setup.sh pins (as in noodlepads).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';

const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), 'utf8');
const SETUP = '.github/actions/setup/action.yml';
const workflows = readdirSync(new URL('../.github/workflows/', import.meta.url)).filter((f) => f.endsWith('.yml')).map((f) => `.github/workflows/${f}`);

test('CI sets up Node and just in one place, and every job that runs just uses it', () => {
  assert.match(read('.node-version').trim(), /^\d+\.\d+\.\d+$/, 'a full version, so a bump is a decision');
  assert.match(read(SETUP), /uses: actions\/setup-node@v\d+\n\s+with:\n\s+node-version-file: \.node-version\n/, 'the setup action reads .node-version');
  let jobs = 0;
  for (const name of workflows) {
    const wf = read(name);
    assert.doesNotMatch(wf, /actions\/setup-node@|casey\/just\/releases/, `${name} sets up its own Node or just: use ./.github/actions/setup`);
    for (const job of wf.split(/^ {2}(?=[a-z][\w-]*:\n)/m)) {
      const just = job.search(/^ {8}run: just /m);
      if (just < 0) continue;
      jobs++;
      const setup = job.indexOf('- uses: ./.github/actions/setup\n');
      assert.ok(setup >= 0 && setup < just, `${name}: a job runs just before ./.github/actions/setup:\n${job}`);
    }
  }
  assert.equal(jobs, 4, 'test, checks and look in test.yml, and deploy');
});

test('CI installs the just that cloud sessions install, and the docs name it', () => {
  const pinned = read('tools/cloud_setup.sh').match(/^JUST_VERSION=(\d+\.\d+\.\d+)$/m)?.[1];
  assert.ok(pinned, 'cloud_setup.sh pins JUST_VERSION');
  const m = read(SETUP).match(/casey\/just\/releases\/download\/([\d.]+)\/just-([\d.]+)-/);
  assert.deepEqual([m?.[1], m?.[2]], [pinned, pinned], `${SETUP} installs just ${pinned}`);
  assert.match(read('docs/environment.md'), new RegExp(`just ${pinned.replace(/\.\d+$/, '')} or newer`));
});

test('the cloud setup line is the same in the script and the docs, with no absolute path', () => {
  const line = /if \[ -f (\S+) \]; then bash \1; fi/;
  const [script, docs] = ['tools/cloud_setup.sh', 'docs/environment.md'].map((p) => read(p).match(line));
  assert.ok(script && docs, 'both give the setup line');
  assert.equal(docs[0], script[0]);
  assert.equal(script[1], 'isopix/tools/cloud_setup.sh', 'relative: the folder above the clone differs between sessions');
});
