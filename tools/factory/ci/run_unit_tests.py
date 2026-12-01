import json
import os
import subprocess
import sys
import tempfile
import unittest

REQUIRED = (
    "test_testrun.TestRun.test_fail_before_pass_after",
    "test_testrun.TestRun.test_not_failing_on_base_or_failing_on_head",
    "test_testrun.TestRun.test_child_cannot_see_credentials",
    "test_testrun.TestRun.test_child_only_sees_the_exported_source",
    "test_testrun.TestRun.test_child_env_is_the_allowed_list_only",
    "test_publication_recovery.Publication.test_isolated_publication_through_real_gate",
    "test_publication_recovery.Publication.test_standalone_reader_on_ledger_only_mount",
)
CHILD = """
import json, sys, unittest
sys.path.append(".")
out, names = sys.argv[1], sys.argv[2:]
ok = []
class R(unittest.TextTestResult):
    def addSuccess(self, test):
        super().addSuccess(test)
        ok.append(test.id())
r = unittest.TextTestRunner(stream=sys.stderr, verbosity=2, resultclass=R).run(unittest.defaultTestLoader.loadTestsFromNames(names))
with open(out, "w") as f:
    json.dump({"ok": ok, "run": r.testsRun, "skipped": len(r.skipped), "success": r.wasSuccessful()}, f)
"""


def required_run(runner_temp, names=REQUIRED):
    fd, out = tempfile.mkstemp(prefix="ut-required-", dir=runner_temp, text=True)
    os.close(fd)
    argv = [sys.executable, "-I", "-c", CHILD, out] + list(names)
    sys.stderr.write("required argv=%r\n" % (argv,))
    sys.stderr.flush()
    rc = subprocess.run(argv, stdout=sys.stderr).returncode
    try:
        with open(out, encoding="utf-8") as fh:
            got = json.load(fh)
    except (OSError, ValueError):
        got = {}
    missing = sorted(set(names) - set(got.get("ok") or []))
    if rc or missing or got.get("skipped") != 0 or got.get("run") != len(names) or got.get("success") is not True:
        sys.stderr.write("::error::required bwrap tests not all run and ok: rc=%s missing=%s got=%s\n" % (rc, ",".join(missing) or "none", got))
        return False
    return True


def main(required=REQUIRED):
    runner_temp = os.environ.get("RUNNER_TEMP")
    if not runner_temp:
        sys.stderr.write("RUNNER_TEMP is not set\n")
        return 2
    if not required_run(runner_temp, required):
        return 1
    sys.stdout.flush()
    sys.stderr.flush()
    saved_fd = os.dup(1)
    try:
        os.dup2(2, 1)
        try:
            prog = unittest.main(
                module=None,
                argv=["unittest", "discover", "-s", ".", "-p", "test_*.py", "-v"],
                exit=False,
            )
            sys.stdout.flush()
        finally:
            sys.stdout.flush()
            os.dup2(saved_fd, 1)
        result = prog.result
        skipped = len(result.skipped)
        fd, path = tempfile.mkstemp(prefix="ut-skipped-", dir=runner_temp, text=True)
        with os.fdopen(fd, "w", encoding="ascii") as fh:
            fh.write("%d\n" % skipped)
        os.write(saved_fd, (path + "\n").encode("ascii"))
        if skipped or not result.wasSuccessful() or result.testsRun == 0:
            sys.stderr.write(
                "::error::unit tests failed or skipped "
                "testsRun=%d skipped=%d failures=%d errors=%d unexpectedSuccesses=%d\n"
                % (
                    result.testsRun,
                    skipped,
                    len(result.failures),
                    len(result.errors),
                    len(result.unexpectedSuccesses),
                )
            )
            return 1
        return 0
    finally:
        os.close(saved_fd)


if __name__ == "__main__":
    sys.exit(main())
