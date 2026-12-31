# CI (GitHub Actions, `.github/workflows/`)

| Workflow | Runs on | Does |
|---|---|---|
| `test.yml` | a push to `main`; a push to a pull request (cancels that one's older run); by hand on any branch | `test`: `just test` and the version checks. When it passes and more than docs changed, at once: `checks` (`just export-check`, `move-check`, `install-check`, `autosave-check`) and `look` (`just look-ci wide`, `short`). Screenshots are uploaded as artifacts |
| `deploy.yml` | a push to `main` that changes `web/`, `worker/` or `site/`; by hand | `just --yes deploy`, which waits for `test.yml` to be green on that commit of `main`. The only one with secrets that can change anything: `CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID` |
| `live.yml` | daily | `tools/live_check.py`: the live site answers (3 retries). It does not check which version is live |

- **Check locally, push once.** `just test`, and `just look-ci` (or the views you touched) for anything seen, before the push; a push per fix costs a whole run each. A branch with no pull request runs nothing on GitHub.
- **Never skip, rename or cancel `test.yml` on `main`,** or cancel `deploy.yml` partway: deploys and `just ci-wait` wait for the first by name, and the second is the release. `test/ci-skip.test.mjs` and `test/ci-limits.test.mjs` hold the rules.
- **Node and `just` are set up in one place,** `.github/actions/setup/action.yml`; a job that runs `just` uses it.
- `contents: read` everywhere; actions float on their major tags (docs/decisions.md, CI).
- pdxfixit/telemetry's ci-watch follows `live.yml`'s name and schedule: tell that project before changing either.
