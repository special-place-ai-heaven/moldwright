import sys
import unittest


def main(argv):
    if len(argv) != 2 or argv[0] != "--skip-count":
        sys.stderr.write("usage: run_unit_tests.py --skip-count PATH\n")
        return 2
    path = argv[1]
    prog = unittest.main(
        module=None,
        argv=["unittest", "discover", "-s", ".", "-p", "test_*.py", "-v"],
        exit=False,
    )
    result = prog.result
    skipped = len(result.skipped)
    with open(path, "w", encoding="ascii") as fh:
        fh.write("%d\n" % skipped)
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
    sys.exit(main(sys.argv[1:]))
