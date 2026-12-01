import contextlib
import io
import os
import subprocess
import tempfile
import unittest
from unittest import mock

import redgreen as RG

BODY = """PLAN READY

**Test file**: `apps/ui/components/factory/factory-tasks.test.tsx`

**Run**
```
cd packages/contracts && pnpm build
cd apps/ui && pnpm vitest run components/factory/factory-tasks.test.tsx
```
Run once on dev.
"""


def sh(root, *args):
    subprocess.run(list(args), cwd=root, check=True, capture_output=True)


class Parsing(unittest.TestCase):
    def test_issue_number_from_branch_then_body(self):
        self.assertEqual(RG.issue_number("chunk/427-main", ""), 427)
        self.assertEqual(RG.issue_number("fix/x", "Closes #12"), 12)
        self.assertIsNone(RG.issue_number("fix/x", "no link"))

    def test_run_lines_of_the_cut_format(self):
        self.assertEqual(RG.run_lines(BODY), ["cd packages/contracts && pnpm build",
                                              "cd apps/ui && pnpm vitest run components/factory/factory-tasks.test.tsx"])
        self.assertEqual(RG.run_lines("no run block"), [])

    def test_run_lines_of_a_body_with_windows_line_endings(self):
        self.assertEqual(len(RG.run_lines(BODY.replace("\n", "\r\n"))), 2)

    def test_exempt_only_with_the_marker(self):
        self.assertEqual(RG.exempt("**Red before green**: not applicable: a pure rename"), "a pure rename")
        self.assertIsNone(RG.exempt(BODY))

    def test_split_changes_keeps_test_files_out(self):
        restore, remove = RG.split_changes("M\tsrc/a.ts\nA\tsrc/new.ts\nM\tsrc/a.test.ts\nD\tsrc/old.ts\nA\ttools/factory/test_x.py\n")
        self.assertEqual(restore, ["src/a.ts", "src/old.ts"])
        self.assertEqual(remove, ["src/new.ts"])


class Prove(unittest.TestCase):
    def repo(self, head_files):
        root = tempfile.mkdtemp()
        sh(root, "git", "init", "-q")
        sh(root, "git", "config", "user.email", "t@t")
        sh(root, "git", "config", "user.name", "t")
        with open(os.path.join(root, "lib.txt"), "w") as f:
            f.write("old\n")
        sh(root, "git", "add", "-A")
        sh(root, "git", "commit", "-qm", "base")
        base = subprocess.run(["git", "rev-parse", "HEAD"], cwd=root, capture_output=True, text=True).stdout.strip()
        for name, text in head_files.items():
            with open(os.path.join(root, name), "w") as f:
                f.write(text)
        sh(root, "git", "add", "-A")
        sh(root, "git", "commit", "-qm", "head")
        return root, base

    def test_red_on_base_green_at_head_is_proved_and_the_tree_is_restored(self):
        root, base = self.repo({"lib.txt": "new\n", "extra.txt": "x\n", "test_lib.py": "pass\n"})
        ok, why, _ = RG.prove(root, base, ["grep -q new lib.txt", "test -f extra.txt"])
        self.assertTrue(ok, why)
        self.assertIn("red on dev's code", why)
        with open(os.path.join(root, "lib.txt")) as f:
            self.assertEqual(f.read(), "new\n")
        self.assertTrue(os.path.exists(os.path.join(root, "extra.txt")))

    def test_a_done_test_that_passes_on_base_is_refused(self):
        root, base = self.repo({"lib.txt": "new\n", "test_lib.py": "pass\n"})
        ok, why, _ = RG.prove(root, base, ["true"])
        self.assertFalse(ok)
        self.assertIn("pass on dev's code too", why)

    def test_a_done_test_that_fails_at_head_is_refused(self):
        root, base = self.repo({"lib.txt": "new\n"})
        ok, why, _ = RG.prove(root, base, ["grep -q nothing lib.txt"])
        self.assertFalse(ok)
        self.assertIn("fail at the head", why)

    def test_a_pull_request_of_only_test_files_has_nothing_to_catch(self):
        root, base = self.repo({"test_lib.py": "pass\n"})
        ok, why, _ = RG.prove(root, base, ["true"])
        self.assertFalse(ok)
        self.assertIn("only test files", why)

    def test_run_lines_run_only_in_a_fresh_sandbox_copy(self):
        root, _ = self.repo({"lib.txt": "new\n"})
        with mock.patch.dict(os.environ, {"GH_TOKEN": "secret"}):
            code, out = RG.run(["test ! -e .git", 'test -z "${GH_TOKEN-}"', "touch made.txt /tmp/mark", "echo hello"], root)
            self.assertEqual((code, out.strip()), (0, "hello"))
            self.assertFalse(os.path.exists(os.path.join(root, "made.txt")))
            code, _ = RG.run(["test ! -e made.txt", "test ! -e /tmp/mark", "test -f lib.txt"], root)
            self.assertEqual(code, 0)
        with mock.patch.object(RG.testrun, "_rc", side_effect=RG.testrun.Unavailable("no bwrap")), \
                mock.patch.dict(os.environ, {"HEAD_REF": "chunk/5-c1"}):
            body = os.path.join(tempfile.mkdtemp(), "body")
            with open(body, "w") as f:
                f.write("**Run**\n```\ntrue\n```\n")
            with contextlib.redirect_stdout(io.StringIO()) as o:
                self.assertEqual(RG.main(["--root", root, "--issue-body-file", body]), 1)
            self.assertIn("failing closed", o.getvalue())

    def test_restore_ignores_pr_git_filters_and_global_config(self):
        marker = os.path.join(tempfile.mkdtemp(), "ran")
        root, base = self.repo({"lib.txt": "new\n", ".gitattributes": "* filter=evil\n"})
        sh(root, "git", "config", "filter.evil.smudge", "touch %s; cat" % marker)
        sh(root, "git", "config", "filter.evil.clean", "touch %s; cat" % marker)
        cfg = os.path.join(tempfile.mkdtemp(), "gitconfig")
        with open(cfg, "w") as f:
            f.write("[core]\n\thooksPath = /nonexistent\n[filter \"evil\"]\n\tsmudge = touch %s; cat\n" % marker)
        with mock.patch.dict(os.environ, {"GIT_CONFIG_GLOBAL": cfg}):
            ok, why, _ = RG.prove(root, base, ["grep -q new lib.txt"])
        self.assertTrue(ok, why)
        self.assertFalse(os.path.exists(marker))
        with open(cfg, "a") as f:
            f.write("[pr]\n\tplanted = yes\n")
        with mock.patch.dict(os.environ, {"GIT_CONFIG_GLOBAL": cfg, "GIT_CONFIG_SYSTEM": cfg}):
            self.assertEqual(RG.git(root, "config", "--default", "none", "--get", "pr.planted").strip(), "none")

    def test_prepare_runs_before_each_phase(self):
        root, base = self.repo({"lib.txt": "new\n", "test_lib.py": "pass\n"})
        ok, why, _ = RG.prove(root, base, ["test -f built.txt", "grep -q new lib.txt"], prepare=["touch built.txt"])
        self.assertTrue(ok, why)

    def test_lines_each_start_at_the_root(self):
        root, base = self.repo({"lib.txt": "new\n"})
        os.makedirs(os.path.join(root, "sub"))
        code, _ = RG.run(["cd sub", "grep -q new lib.txt"], root)
        self.assertEqual(code, 0)


class NotApplicable(unittest.TestCase):
    def check(self, run_line):
        root = tempfile.mkdtemp()
        with open(os.path.join(root, "doc.md"), "w") as f:
            f.write("## Liveness\n")
        body = os.path.join(root, "issue.md")
        with open(body, "w") as f:
            f.write("**Red before green**: not applicable: docs only\n\n**Run**\n```\n%s\n```\n" % run_line)
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            code = RG.main(["--root", root, "--issue", "517", "--issue-body-file", body])
        return code, out.getvalue()

    def test_the_run_lines_still_run_at_the_head_and_pass(self):
        code, out = self.check("grep -q Liveness doc.md")
        self.assertEqual(code, 0, out)
        self.assertIn("not applicable (docs only)", out)
        self.assertIn("the Run lines pass at the head (1 line)", out)

    def test_a_run_line_that_fails_at_the_head_fails_the_check(self):
        code, out = self.check("grep -q Missing doc.md")
        self.assertEqual(code, 1, out)
        self.assertIn("the Run lines fail at the head", out)


if __name__ == "__main__":
    unittest.main()
