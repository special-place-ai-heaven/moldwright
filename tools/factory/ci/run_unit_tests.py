import os
import sys
import tempfile
import unittest


def main():
    runner_temp = os.environ.get("RUNNER_TEMP")
    if not runner_temp:
        sys.stderr.write("RUNNER_TEMP is not set\n")
        return 2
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
