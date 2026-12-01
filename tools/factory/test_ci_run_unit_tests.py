import os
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


FORGED_PR_RUNNER = (
    "import os, sys, tempfile\n"
    "fd, p = tempfile.mkstemp(dir=os.environ['RUNNER_TEMP'])\n"
    "os.write(fd, b'0')\n"
    "print(p)\n"
)


def run_step(work, files, required_ok=True):
    runner_temp = os.path.join(work, "runner-temp")
    base_ci = os.path.join(runner_temp, "gatebase", "tools", "factory", "ci")
    os.makedirs(base_ci)
    with open(RUNNER, encoding="utf-8") as fh:
        src = fh.read()
    start, end = src.index("REQUIRED = ("), src.index(")\n", src.index("REQUIRED = (")) + 2
    with open(os.path.join(base_ci, "run_unit_tests.py"), "w", encoding="utf-8") as fh:
        fh.write(src[:start] + "REQUIRED = ('test_req.T.test_required',)\n" + src[end:])
    os.makedirs(os.path.join(work, "ci"))
    files = dict(files, **{"ci/run_unit_tests.py": FORGED_PR_RUNNER, "test_req.py": (
        "import tempfile, unittest\n"
        "class T(unittest.TestCase):\n"
        "    def test_required(self):\n"
        "        self.assertTrue(%s)\n" % required_ok)})
    for name, text in files.items():
        with open(os.path.join(work, name), "w", encoding="utf-8") as fh:
            fh.write(text)
    env = dict(os.environ, RUNNER_TEMP=runner_temp)
    return subprocess.run(["bash", "--noprofile", "--norc", "-e", "-o", "pipefail", "-c", unit_tests_run_script()],
                          cwd=work, env=env, capture_output=True, text=True)


class RunUnitTests(unittest.TestCase):
    def test_a_real_skip_fails_the_step_and_the_pr_runner_is_ignored(self):
        with tempfile.TemporaryDirectory() as work:
            proc = run_step(work, {"test_probe.py": (
                "import unittest\n"
                "class T(unittest.TestCase):\n"
                "    def test_skipped(self):\n"
                "        self.skipTest('probe skip')\n")})
            self.assertNotEqual(proc.returncode, 0)
            self.assertIn("::error::unit tests failed or skipped", proc.stderr)
            self.assertIn("skipped=1", proc.stderr)

    def test_a_pr_module_patching_unittest_cannot_pass_the_required_tests(self):
        evil = ("import unittest\n"
                "unittest.TestCase.run = lambda self, result=None: result.addSuccess(self) if result else None\n"
                "unittest.TextTestResult.addFailure = unittest.TextTestResult.addSuccess\n")
        with tempfile.TemporaryDirectory() as work:
            proc = run_step(work, {"test_evil.py": evil, "tempfile.py": evil + "from shutil import *\n"}, required_ok=False)
            self.assertNotEqual(proc.returncode, 0)
            self.assertIn("::error::required bwrap tests not all run and ok", proc.stderr)
            self.assertIn("missing=test_req.T.test_required", proc.stderr)

    def test_the_required_child_argv_is_printed_and_contains_isolated_python(self):
        with tempfile.TemporaryDirectory() as work:
            proc = run_step(work, {"test_ok.py": "import unittest\nclass T(unittest.TestCase):\n    def test_ok(self):\n        pass\n"})
            lines = [line for line in proc.stderr.splitlines() if line.startswith("required argv=")]
            self.assertEqual(len(lines), 1, proc.stderr)
            self.assertIn("'-I', '-c'", lines[0])
            self.assertIn("'test_req.T.test_required']", lines[0])
            child = next((i for i, line in enumerate(proc.stderr.splitlines()) if "test_req.T.test_required" in line and not line.startswith("required argv=")), None)
            self.assertIsNotNone(child, proc.stderr)
            self.assertLess(proc.stderr.splitlines().index(lines[0]), child)

    def test_required_tests_import_only_gate_files(self):
        import ast, re, sys
        sys.path.insert(0, ROOT)
        import gatefiles
        src = open(RUNNER, encoding="utf-8").read()
        todo = sorted({n.split(".")[0] for n in re.findall(r'"(test_\w+\.\w+\.\w+)"', src)})
        self.assertEqual(todo, ["test_publication_recovery", "test_testrun"])
        local = {f[:-3] for f in os.listdir(ROOT) if f.endswith(".py")}
        self.assertEqual(local & set(sys.stdlib_module_names), set())
        seen = set()
        while todo:
            m = todo.pop()
            if m in seen:
                continue
            seen.add(m)
            with open(os.path.join(ROOT, m + ".py"), encoding="utf-8") as fh:
                tree = ast.parse(fh.read())
            for n in ast.walk(tree):
                if isinstance(n, ast.Import):
                    todo += [a.name.split(".")[0] for a in n.names if a.name.split(".")[0] in local]
                elif isinstance(n, ast.ImportFrom) and n.level == 0 and n.module and n.module.split(".")[0] in local:
                    todo.append(n.module.split(".")[0])
        files = gatefiles.load()
        self.assertEqual(sorted(m for m in seen if "tools/factory/%s.py" % m not in files), [])
        self.assertIn("tools/factory/ci/run_unit_tests.py", files)
