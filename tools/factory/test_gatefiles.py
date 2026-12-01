import json, os, sys, tempfile, unittest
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
    return gatecover.check(td)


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
            self.assertIn("scripts/strip-comments/strip-ts.mjs: listed in gatefiles.json but missing", gatecover.check(td))
        self.fails({}, "tools/factory/ledger.py: in the gate closure but not in gatefiles.json", unlisted=("tools/factory/ledger.py",))

    def test_an_unlisted_gate_import_fails(self):
        helper = {"tools/factory/helper.py": ""}
        self.fails(dict(helper, **{"tools/factory/gate.py": GATE_PY + "import helper\n"}), "tools/factory/helper.py: in the gate closure but not in gatefiles.json")
        self.fails(dict(helper, **{"tools/factory/ledger.py": "x = 'helper'\n__import__(x)\n"}), "non-literal dynamic import")
        self.fails({"tools/factory/redgreen.py": "import sys\nimport gate\nsys.path.insert(0, '.')\n"}, "before sys.path.insert")
        self.fails({"tools/factory/ledger.py": "open('helper.json')\n", "tools/factory/helper.json": "{}"}, "tools/factory/helper.json: in the gate closure", unlisted=("tools/factory/helper.json",))

    def test_a_symlinked_gate_file_fails(self):
        for rel in ("tools/factory/ledger.py", "scripts/strip-comments/strip-ts.mjs", "scripts/no-stubs"):
            with tempfile.TemporaryDirectory() as td, self.subTest(rel):
                tree(td, {})
                real = os.path.join(td, "elsewhere")
                os.rename(os.path.join(td, rel), real)
                os.symlink(real, os.path.join(td, rel))
                link = rel if rel != "scripts/no-stubs" else "scripts/no-stubs/check.py"
                self.assertIn("%s: is a symlink; gate files must be regular files" % link, gatecover.check(td))

    def test_the_lists_are_consistent(self):
        self.fails({"tools/factory/gate.py": GATE_PY.replace("('w2.yml', 'w1.yml')", "('w2.yml',)")}, "GATEBASE_REQUIRED ['w2.yml'] != GATE_CHECKS workflows ['w1.yml', 'w2.yml']")
        self.fails({"tools/factory/gate.py": "GATE_CHECKS = ()\n"}, "unreadable")


if __name__ == "__main__":
    unittest.main()
