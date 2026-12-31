"""tools/ci_wait.sh against a pretend GitHub: a `gh` that, like a cloud
session's, refuses everything but `gh api`, and answers one file per read.
`sleep` is a no-op, so a wait is a second read."""
import os
import subprocess
import tempfile
import unittest
from pathlib import Path

CI_WAIT = Path(__file__).resolve().parent / "ci_wait.sh"
GH = """#!/bin/sh
[ "$1" = api ] || { echo "refused: $*" >&2; exit 1; }
echo "$*" >> "$FAKE/asked"
n=$(wc -l < "$FAKE/asked" | tr -d ' ')
cat "$FAKE/answer$n"
"""


class CiWait(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.fake = Path(self.tmp.name)
        for name, body in {"gh": GH, "sleep": "#!/bin/sh\n"}.items():
            (self.fake / name).write_text(body)
            (self.fake / name).chmod(0o755)
        # A git hook runs with GIT_DIR and GIT_INDEX_FILE set; the throwaway repo must not inherit them.
        self.env = {**{k: v for k, v in os.environ.items() if not k.startswith("GIT_")}, "GIT_AUTHOR_NAME": "t",
                    "GIT_AUTHOR_EMAIL": "t@t", "GIT_COMMITTER_NAME": "t", "GIT_COMMITTER_EMAIL": "t@t",
                    "GIT_CONFIG_GLOBAL": os.devnull, "GIT_CONFIG_NOSYSTEM": "1", "FAKE": str(self.fake),
                    "PATH": f"{self.fake}{os.pathsep}{os.environ['PATH']}"}
        self.repo = self.fake / "repo"
        self.repo.mkdir()
        self.git("init", "-q", "-b", "main")
        self.git("commit", "-q", "--allow-empty", "-m", "first")
        self.git("remote", "add", "origin", str(self.repo))
        self.sha = self.git("rev-parse", "HEAD")

    def tearDown(self):
        self.tmp.cleanup()

    def git(self, *args):
        return subprocess.run(["git", *args], cwd=self.repo, env=self.env, capture_output=True, text=True,
                              check=True).stdout.strip()

    def wait(self, *answers, args=()):
        for n, runs in enumerate(answers, 1):
            (self.fake / f"answer{n}").write_text("".join("\t".join(r) + "\n" for r in runs))
        r = subprocess.run(["bash", str(CI_WAIT), *args], cwd=self.repo, env=self.env, capture_output=True,
                           text=True, timeout=20)
        return r.returncode, r.stdout + r.stderr

    def test_green_runs_pass_and_a_short_sha_is_asked_in_full(self):
        code, out = self.wait([("test", "completed", "success", "u1"), ("deploy", "completed", "success", "u2")],
                              args=[self.sha[:7]])
        self.assertEqual(code, 0, out)
        self.assertIn("✅ test", out)
        self.assertIn("✅ deploy", out)
        self.assertIn(f"head_sha={self.sha}", (self.fake / "asked").read_text())

    def test_it_waits_for_the_test_run_to_appear_and_every_run_to_end(self):
        done = ("test", "completed", "success", "u1")
        code, out = self.wait([], [done, ("deploy", "in_progress", "null", "u2")],
                              [done, ("deploy", "completed", "success", "u2")])
        self.assertEqual(code, 0, out)
        self.assertEqual(len((self.fake / "asked").read_text().splitlines()), 3)

    def test_a_failed_run_fails_and_links_to_it(self):
        code, out = self.wait([("test", "completed", "failure", "https://github.com/o/r/actions/runs/7")])
        self.assertEqual(code, 1, out)
        self.assertIn("❌ test: failure (https://github.com/o/r/actions/runs/7)", out)

    def test_a_branch_commit_with_no_run_is_not_waited_for(self):
        self.git("checkout", "-q", "-b", "topic")
        self.git("commit", "-q", "--allow-empty", "-m", "second")
        code, out = self.wait(*[[]] * 6, args=["topic"])
        self.assertEqual(code, 2, out)
        self.assertIn("pull request", out)

    def test_a_main_commit_with_no_run_yet_is_waited_for(self):
        code, out = self.wait(*[[]] * 8, [("test", "completed", "success", "u1")])
        self.assertEqual(code, 0, out)


if __name__ == "__main__":
    unittest.main()
