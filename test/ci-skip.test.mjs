// What CI may skip, and what it never may. A docs-only push skips the browser
// checks (tools/ci_scope.py, owner 2026-10-20), never `just test` (the docs-drift
// check) or the version checks: those are the `test` job, which has no condition,
// and every browser check is in a job that waits for it and reads its answer.
// Main's runs guard the deploy (tools/deploy.sh), so nothing filters or cancels them.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const yml = readFileSync(new URL('../.github/workflows/test.yml', import.meta.url), 'utf8');
const [head, body] = yml.split(/^jobs:\n/m);
const jobs = Object.fromEntries(body.split(/^ {2}(?=[a-z][\w-]*:\n)/m).slice(1).map((j) => [j.match(/^[\w-]+/)[0], j]));
const steps = (job) => job.split(/^ {6}- /m).slice(1);

test('test.yml always runs just test and the version checks', () => {
  assert.doesNotMatch(jobs.test, /^ {4}(if|needs):/m, 'the test job has a condition');
  for (const run of ['run: just test\n', 'run: tools/version_bumped.sh\n', 'run: python3 tools/bump_version.py --check\n']) {
    const found = Object.values(jobs).flatMap(steps).filter((s) => s.includes(run));
    assert.equal(found.length, 1, `test.yml runs \`${run.trim()}\` ${found.length} times, not once`);
    assert.ok(jobs.test.includes(found[0]), `\`${run.trim()}\` is not in the test job`);
    assert.doesNotMatch(found[0], /^\s+if:/m, `\`${run.trim()}\` has a condition: a docs-only push would skip it`);
  }
});

test('every browser check waits for the test job and its docs-only answer, and for nothing else', () => {
  const browser = /run: just (export-check|move-check|install-check|autosave-check|look-ci|look)\b/;
  let seen = 0;
  for (const [name, job] of Object.entries(jobs)) {
    const found = steps(job).filter((s) => browser.test(s));
    if (!found.length) continue;
    seen += found.length;
    assert.match(job, /^ {4}needs: test\n {4}if: needs\.test\.outputs\.browser == 'true'\n/m, `${name} runs on docs-only pushes too, or never`);
    for (const s of found) assert.doesNotMatch(s, /^\s+if:/m, `a browser check has a condition of its own:\n${s}`);
  }
  assert.equal(seen, 5, `expected 5 browser steps (4 checks and the look matrix), found ${seen}`);
  assert.match(jobs.test, /^ {6}browser: \$\{\{ steps\.scope\.outputs\.browser \}\}$/m, 'the test job does not pass the answer on');
  const scope = steps(jobs.test).find((s) => /^ +id: scope$/m.test(s));
  assert.match(scope, /run: python3 tools\/ci_scope\.py "\$BASE"\n/, 'the scope step does not run tools/ci_scope.py');
  assert.match(scope, /BASE: \$\{\{ github\.event\.pull_request\.base\.sha \|\| github\.event\.before \}\}/, 'the scope step does not compare with the push or pull request base');
});

test('one run per change, and main always gets a whole one', () => {
  assert.match(head, /^name: test$/m, 'tools/ci_wait.sh and the deploy look for "test"');
  // A branch filter only: a paths filter would leave a main commit with no run, and its deploy refused.
  assert.match(head, /^on:\n {2}push:\n {4}branches: \[main\]\n {2}pull_request:\n {2}workflow_dispatch:\npermissions:/m);
  // Only a pull request's runs share a group, so only they cancel each other.
  assert.match(head, /^concurrency:\n {2}group: test-\$\{\{ github\.event\.pull_request\.number \|\| github\.run_id \}\}\n {2}cancel-in-progress: true\n/m);
});
