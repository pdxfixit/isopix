// The deploy waits for GitHub's test run, so its limits must outlast CI's.
// 2026-10-19: the test job took 18m49s of its 20, GitHub marked the run done
// 5 minutes after the job ended, and the deploy, which waited 20 minutes,
// gave up on a green run and shipped nothing.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), 'utf8');
const minutes = (p) => Number(read(p).match(/^\s+timeout-minutes: (\d+)$/m)?.[1]);
// test.yml runs `test`, then the jobs that need it, at once: the run ends with the longest of those.
const runLimit = (p) => {
  const jobs = read(p).split(/^ {2}(?=[a-z][\w-]*:\n)/m).map((j) => ({ min: Number(j.match(/^ {4}timeout-minutes: (\d+)$/m)?.[1]), after: /^ {4}needs: test$/m.test(j) })).filter((j) => j.min);
  const longest = (after) => Math.max(0, ...jobs.filter((j) => j.after === after).map((j) => j.min));
  return longest(false) + longest(true);
};

test("the deploy's wait for CI outlasts CI's own limit, and the deploy job outlasts its wait", () => {
  const ci = runLimit('.github/workflows/test.yml');
  const deployJob = minutes('.github/workflows/deploy.yml');
  const wait = Number(read('tools/deploy.sh').match(/^CI_WAIT_MIN=(\d+)$/m)?.[1]);
  assert.ok(ci > 0 && deployJob > 0 && wait > 0, `read ci=${ci} wait=${wait} deploy=${deployJob}`);
  assert.ok(wait >= ci + 10, `deploy.sh waits ${wait} min for a CI run allowed ${ci}: GitHub can finish a run minutes after its job`);
  assert.ok(deployJob >= wait + 10, `deploy.yml allows ${deployJob} min, but the CI wait alone can take ${wait}, and the deploy and checks follow`);
  // just ci-wait reports on the deploy run too, so its default must outlast that job.
  const ciWait = Number(read('tools/ci_wait.sh').match(/^ref=origin\/main timeout=(\d+)$/m)?.[1]);
  assert.ok(ciWait >= deployJob, `just ci-wait gives up after ${ciWait} min, before a deploy allowed ${deployJob} can end`);
});

test("the deploy reads main's test run, not a pull request's", () => {
  // Both run on the same commit after a fast-forward; the pull request's tests another tree and can be canceled.
  const sh = read('tools/deploy.sh');
  assert.match(sh, /gh run list --workflow test\.yml --branch main --commit /);
  assert.match(sh, /workflows\/test\.yml\/runs\?branch=main&head_sha=/);
});
