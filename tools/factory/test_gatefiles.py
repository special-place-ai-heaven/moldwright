import json, os, subprocess, sys, tempfile, unittest
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import gatecover

REPO = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "..")


GATE_PY = "GATE_CHECKS = (('a', 'w1.yml'), ('b', 'w2.yml'), ('c', 'w2.yml'))\nGATEBASE_REQUIRED = ('w2.yml', 'w1.yml')\n"


def tree(td, edits, unlisted=("tools/factory/helper.py",)):
    files = {rel: "" for rel in gatecover.SEEDS + gatecover.EXTRAS}
    files["tools/factory/gate.py"] = GATE_PY
    files.update(edits)
    for rel, text in files.items():
        os.makedirs(os.path.dirname(os.path.join(td, rel)), exist_ok=True)
        with open(os.path.join(td, rel), "w") as f:
            f.write(text)
    listed = sorted(set(gatecover.SEEDS + gatecover.EXTRAS) | set(edits))
    with open(os.path.join(td, "tools/factory/gatefiles.json"), "w") as f:
        json.dump({"files": [r for r in listed if r not in unlisted]}, f)
    return gatecover.check(td, base=os.path.join(td, "tools/factory"))


class GateCover(unittest.TestCase):
    def fails(self, edits, want, **kw):
        with tempfile.TemporaryDirectory() as td:
            got = tree(td, edits, **kw)
        self.assertTrue(any(want in p for p in got), (want, got))

    def test_this_repo_lists_every_gate_file(self):
        self.assertEqual(gatecover.check(REPO), [])

    def test_removal_fails(self):
        with tempfile.TemporaryDirectory() as td:
            self.assertEqual(tree(td, {}), [])
            os.remove(os.path.join(td, "scripts/strip-comments/strip-ts.mjs"))
            self.assertIn("scripts/strip-comments/strip-ts.mjs: listed in gatefiles.json but missing", gatecover.check(td, base=os.path.join(td, "tools/factory")))
        self.fails({}, "tools/factory/ledger.py: in the gate closure but not in gatefiles.json", unlisted=("tools/factory/ledger.py",))
        with tempfile.TemporaryDirectory() as td:
            tree(td, {})
            path = os.path.join(td, "tools/factory/gatefiles.json")
            with open(path) as f:
                data = json.load(f)
            with open(path, "w") as f:
                json.dump({"files": data["files"] + ["tools/factory/ledger.py"]}, f)
            self.assertIn("tools/factory/ledger.py: listed in gatefiles.json 2 times", gatecover.check(td, base=os.path.join(td, "tools/factory")))

    def test_an_unlisted_gate_import_fails(self):
        helper = {"tools/factory/helper.py": ""}
        self.fails(dict(helper, **{"tools/factory/gate.py": GATE_PY + "import helper\n"}), "tools/factory/helper.py: in the gate closure but not in gatefiles.json")
        self.fails(dict(helper, **{"tools/factory/ledger.py": "x = 'helper'\n__import__(x)\n"}), "non-literal dynamic import")
        self.fails({"tools/factory/redgreen.py": "import sys\nimport gate\nsys.path.insert(0, '.')\n"}, "before sys.path.insert")
        self.fails({"tools/factory/ledger.py": "open('helper.json')\n", "tools/factory/helper.json": "{}"}, "tools/factory/helper.json: in the gate closure", unlisted=("tools/factory/helper.json",))

    def test_absolute_imports_and_subdir_data_are_followed(self):
        helper = {"tools/factory/helper.py": ""}
        for src in ("import tools.factory.helper\n", "from tools.factory import helper\n", "import importlib\nimportlib.import_module('tools.factory.helper')\n"):
            with self.subTest(src):
                self.fails(dict(helper, **{"tools/factory/gate.py": GATE_PY + src}), "tools/factory/helper.py: in the gate closure but not in gatefiles.json")
        self.fails({"tools/factory/gate.py": GATE_PY + "import tools.factory.nothere\n"}, "absolute import tools.factory.nothere does not resolve")
        self.fails({"tools/factory/ledger.py": "open('ci/rules.yml')\n", "tools/factory/ci/rules.yml": ""}, "tools/factory/ci/rules.yml: in the gate closure", unlisted=("tools/factory/ci/rules.yml",))

    def test_unfollowable_dynamic_code_fails_closed(self):
        for src in ("exec(open('x').read())\n", "import runpy\nrunpy.run_path('x.py')\n", "from importlib.util import spec_from_file_location\n",
                    "import importlib\ngetattr(importlib, 'import_module')('x')\n", "eval('1')\n"):
            with self.subTest(src):
                self.fails({"tools/factory/ledger.py": src}, "cannot be followed")

    def test_the_lists_are_add_only(self):
        extra = {"tools/factory/extra.json": "{}"}
        heads = (
            ({"tools/factory/gate.py": GATE_PY.replace(", ('c', 'w2.yml')", "")}, (), "add-only: ('c', 'w2.yml') in the base GATE_CHECKS is missing at head"),
            ({"tools/factory/gate.py": "GATE_CHECKS = (('a', 'w1.yml'),)\nGATEBASE_REQUIRED = ('w1.yml',)\n"}, (), "add-only: w2.yml in the base GATEBASE_REQUIRED is missing at head"),
            (extra, ("tools/factory/extra.json",), "add-only: tools/factory/extra.json in the base gatefiles.json is missing at head"),
        )
        with tempfile.TemporaryDirectory() as bd, tempfile.TemporaryDirectory() as empty:
            base = os.path.join(bd, "tools/factory")
            self.assertEqual(tree(bd, extra), [])
            for edits, unlisted, want in heads:
                with tempfile.TemporaryDirectory() as hd, self.subTest(want):
                    tree(hd, edits, unlisted=unlisted)
                    self.assertIn(want, gatecover.check(hd, base=base))
            with tempfile.TemporaryDirectory() as hd:
                self.assertEqual(tree(hd, {}), [])
                self.assertEqual(gatecover.check(hd, base=base), [])
                self.assertTrue(any(p.startswith("add-only: the base or head lists are unreadable") for p in gatecover.check(hd, base=empty)))
                with open(os.path.join(hd, "tools/factory/gate.py"), "w") as f:
                    f.write("GATE_CHECKS = ()\n")
                self.assertTrue(any(p.startswith("add-only: the base or head lists are unreadable") for p in gatecover.addonly(hd, base, [])))
                tree(hd, extra, unlisted=("tools/factory/extra.json",))
                with open(os.path.join(base, "gatecover.py"), "w") as f, open(gatecover.__file__) as src:
                    f.write(src.read())
                run = subprocess.run([sys.executable, "-I", os.path.join(base, "gatecover.py"), hd], capture_output=True, text=True)
                self.assertEqual(run.returncode, 1)
                self.assertIn("add-only: tools/factory/extra.json in the base gatefiles.json is missing at head", run.stdout)
                os.remove(os.path.join(hd, "tools/factory/extra.json"))
                self.assertEqual(gatecover.check(hd, base=base), [])

    def test_a_symlinked_gate_file_fails(self):
        for rel in ("tools/factory/ledger.py", "scripts/strip-comments/strip-ts.mjs", "scripts/no-stubs"):
            with tempfile.TemporaryDirectory() as td, self.subTest(rel):
                tree(td, {})
                real = os.path.join(td, "elsewhere")
                os.rename(os.path.join(td, rel), real)
                os.symlink(real, os.path.join(td, rel))
                link = rel if rel != "scripts/no-stubs" else "scripts/no-stubs/check.py"
                self.assertIn("%s: is a symlink; gate files must be regular files" % link, gatecover.check(td, base=os.path.join(td, "tools/factory")))

    def test_the_lists_are_consistent(self):
        self.fails({"tools/factory/gate.py": GATE_PY.replace("('w2.yml', 'w1.yml')", "('w2.yml',)")}, "GATEBASE_REQUIRED ['w2.yml'] != GATE_CHECKS workflows ['w1.yml', 'w2.yml']")
        self.fails({"tools/factory/gate.py": "GATE_CHECKS = ()\n"}, "unreadable")
        for extra in ("GATEBASE_REQUIRED += ('w3.yml',)\n", "GATE_CHECKS: tuple = ()\n", "GATE_CHECKS = ()\n", "GATE_CHECKS.append(1)\n",
                      "def f():\n    global GATEBASE_REQUIRED\n    GATEBASE_REQUIRED = ()\n", "globals()['GATE_CHECKS'] = ()\n",
                      "for GATE_CHECKS in ():\n    pass\n", "import os as GATEBASE_REQUIRED\n", "GATE_CHECKS[0] = 1\n"):
            with self.subTest(extra):
                self.fails({"tools/factory/gate.py": GATE_PY + extra}, "unreadable")


if __name__ == "__main__":
    unittest.main()
