import os
import shutil
import subprocess
import tempfile
import unittest

ROOT = os.path.dirname(os.path.abspath(__file__))
RUNNER = os.path.join(ROOT, "ci", "run_unit_tests.py")
WORKFLOW = os.path.join(ROOT, "..", "..", ".github", "workflows", "factory-tools.yml")


def unit_tests_run_script():
    with open(WORKFLOW, encoding="utf-8") as fh:
        lines = fh.read().splitlines()
    start = None
    for i, line in enumerate(lines):
        if line.strip() == "- name: Unit tests":
            start = i
            break
    if start is None:
        raise AssertionError("Unit tests step not found")
    run_at = None
    run_indent = None
    for i in range(start, len(lines)):
        stripped = lines[i].lstrip(" ")
        if stripped.startswith("run:"):
            run_at = i
            run_indent = len(lines[i]) - len(stripped)
            if stripped not in ("run: |", "run: |-"):
                raise AssertionError("Unit tests run: is not a block scalar")
            break
        if i > start and lines[i].strip().startswith("- name:"):
            break
    if run_at is None:
        raise AssertionError("Unit tests run: not found")
    body = []
    for i in range(run_at + 1, len(lines)):
        line = lines[i]
        if line.strip() == "":
            body.append(line)
            continue
        indent = len(line) - len(line.lstrip(" "))
        if indent <= run_indent:
            break
        body.append(line)
    while body and body[-1].strip() == "":
        body.pop()
    if not body:
        raise AssertionError("Unit tests run: block is empty")
    first = next(line for line in body if line.strip())
    body_indent = len(first) - len(first.lstrip(" "))
    return "\n".join(line[body_indent:] if line.strip() else "" for line in body) + "\n"


class RunUnitTests(unittest.TestCase):
    def test_a_real_skip_fails_the_step(self):
        script = unit_tests_run_script()
        with tempfile.TemporaryDirectory() as work:
            os.makedirs(os.path.join(work, "ci"))
            shutil.copy(RUNNER, os.path.join(work, "ci", "run_unit_tests.py"))
            with open(os.path.join(work, "test_probe.py"), "w", encoding="utf-8") as fh:
                fh.write(
                    "import unittest\n"
                    "class T(unittest.TestCase):\n"
                    "    def test_skipped(self):\n"
                    "        self.skipTest('probe skip')\n"
                )
            runner_temp = os.path.join(work, "runner-temp")
            os.makedirs(runner_temp)
            env = os.environ.copy()
            env["RUNNER_TEMP"] = runner_temp
            proc = subprocess.run(
                ["bash", "--noprofile", "--norc", "-e", "-o", "pipefail", "-c", script],
                cwd=work,
                env=env,
                capture_output=True,
                text=True,
            )
            self.assertNotEqual(proc.returncode, 0)
            self.assertIn("::error::unit tests failed or skipped", proc.stderr)
            self.assertIn("skipped=1", proc.stderr)
