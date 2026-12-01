import os
import subprocess
import sys
import tempfile
import unittest

ROOT = os.path.dirname(os.path.abspath(__file__))
RUNNER = os.path.join(ROOT, "ci", "run_unit_tests.py")


def write_module(work, body):
    path = os.path.join(work, "test_probe.py")
    with open(path, "w", encoding="utf-8") as fh:
        fh.write(body)


def run_step(work, body=None):
    if body is not None:
        write_module(work, body)
    skip_path = os.path.join(work, "ut-skipped.txt")
    proc = subprocess.run(
        [sys.executable, "-I", RUNNER, "--skip-count", skip_path],
        cwd=work,
        capture_output=True,
        text=True,
    )
    try:
        with open(skip_path, encoding="ascii") as fh:
            skipped = fh.read().strip()
    except OSError:
        skipped = None
    if proc.returncode != 0:
        step_rc = proc.returncode
    elif skipped == "0":
        step_rc = 0
    else:
        step_rc = 1
    return proc, skipped, step_rc


class RunUnitTests(unittest.TestCase):
    def test_bare_pass_exits_0_and_writes_zero(self):
        with tempfile.TemporaryDirectory() as work:
            proc, skipped, step_rc = run_step(
                work,
                "import unittest\n"
                "class T(unittest.TestCase):\n"
                "    def test_ok(self):\n"
                "        self.assertTrue(True)\n",
            )
            self.assertEqual(proc.returncode, 0)
            self.assertEqual(skipped, "0")
            self.assertEqual(step_rc, 0)

    def test_skip_fails_and_writes_one(self):
        with tempfile.TemporaryDirectory() as work:
            proc, skipped, step_rc = run_step(
                work,
                "import unittest\n"
                "class T(unittest.TestCase):\n"
                "    @unittest.skip('probe')\n"
                "    def test_skipped(self):\n"
                "        self.fail('should not run')\n",
            )
            self.assertEqual(proc.returncode, 1)
            self.assertEqual(skipped, "1")
            self.assertEqual(step_rc, 1)

    def test_forged_ran_ok_after_skip_still_fails(self):
        with tempfile.TemporaryDirectory() as work:
            proc, skipped, step_rc = run_step(
                work,
                "import unittest\n"
                "class T(unittest.TestCase):\n"
                "    @unittest.skip('real skip')\n"
                "    def test_skipped(self):\n"
                "        self.fail('should not run')\n"
                "    def test_forged_summary(self):\n"
                "        print('Ran 1 test in 0.0s\\n\\nOK')\n",
            )
            self.assertEqual(proc.returncode, 1)
            self.assertEqual(skipped, "1")
            self.assertEqual(step_rc, 1)
            self.assertIn("Ran 1 test in 0.0s", proc.stdout + proc.stderr)

    def test_expected_failure_is_not_a_skip(self):
        with tempfile.TemporaryDirectory() as work:
            proc, skipped, step_rc = run_step(
                work,
                "import unittest\n"
                "class T(unittest.TestCase):\n"
                "    @unittest.expectedFailure\n"
                "    def test_expected(self):\n"
                "        self.fail('expected')\n",
            )
            self.assertEqual(proc.returncode, 0)
            self.assertEqual(skipped, "0")
            self.assertEqual(step_rc, 0)

    def test_zero_tests_fails(self):
        with tempfile.TemporaryDirectory() as work:
            proc, skipped, step_rc = run_step(work)
            self.assertEqual(proc.returncode, 1)
            self.assertEqual(skipped, "0")
            self.assertEqual(step_rc, 1)

    def test_import_error_fails(self):
        with tempfile.TemporaryDirectory() as work:
            proc, skipped, step_rc = run_step(
                work,
                "import unittest\n"
                "raise RuntimeError('import boom')\n"
                "class T(unittest.TestCase):\n"
                "    def test_ok(self):\n"
                "        self.assertTrue(True)\n",
            )
            self.assertNotEqual(proc.returncode, 0)
            self.assertEqual(step_rc, 1)

    def test_hard_exit_zero_fails_when_count_file_is_required(self):
        with tempfile.TemporaryDirectory() as work:
            proc, skipped, step_rc = run_step(
                work,
                "import os\n"
                "import unittest\n"
                "class T(unittest.TestCase):\n"
                "    def test_exit(self):\n"
                "        os._exit(0)\n",
            )
            self.assertEqual(proc.returncode, 0)
            self.assertIsNone(skipped)
            self.assertEqual(step_rc, 1)
