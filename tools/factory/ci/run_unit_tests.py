import os
import sys
import tempfile
import unittest


def main():
    runner_temp = os.environ.get("RUNNER_TEMP")
    if not runner_temp:
        sys.stderr.write("RUNNER_TEMP is not set\n")
        return 2
    saved_stdout = sys.stdout
    sys.stdout = sys.stderr
    try:
        prog = unittest.main(
            module=None,
            argv=["unittest", "discover", "-s", ".", "-p", "test_*.py", "-v"],
            exit=False,
        )
    finally:
        sys.stdout = saved_stdout
    result = prog.result
    skipped = len(result.skipped)
    fd, path = tempfile.mkstemp(prefix="ut-skipped-", dir=runner_temp, text=True)
    with os.fdopen(fd, "w", encoding="ascii") as fh:
        fh.write("%d\n" % skipped)
    saved_stdout.write(path + "\n")
    saved_stdout.flush()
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


if __name__ == "__main__":
    sys.exit(main())
