import json, os, sys, tempfile, unittest
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import gatecover

REPO = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "..")


GATE_PY = "GATE_CHECKS = (('a', 'w1.yml'), ('b', 'w2.yml'), ('c', 'w2.yml'))\nGATEBASE_REQUIRED = ('w2.yml', 'w1.yml')\n"


def tree(td, edits):
    files = {rel: "" for rel in gatecover.SEEDS + gatecover.EXTRAS}
    files["tools/factory/gate.py"] = GATE_PY
    files.update(edits)
    for rel, text in files.items():
        os.makedirs(os.path.dirname(os.path.join(td, rel)), exist_ok=True)
        with open(os.path.join(td, rel), "w") as f:
            f.write(text)
    listed = sorted(set(gatecover.SEEDS + gatecover.EXTRAS) | {r for r in edits if r.endswith(".py") or r.endswith(".json")})
    with open(os.path.join(td, "tools/factory/gatefiles.json"), "w") as f:
        json.dump({"files": [r for r in listed if r != "tools/factory/helper.py"]}, f)
    return gatecover.check(td)


class GateCover(unittest.TestCase):
    def test_this_repo_lists_every_gate_file(self):
        self.assertEqual(gatecover.check(REPO), [])

    def test_unlisted_import_dynamic_import_and_late_path_insert_fail(self):
        cases = (
            ({"tools/factory/gate.py": GATE_PY + "import helper\n", "tools/factory/helper.py": ""}, "tools/factory/helper.py: in the gate closure but not in gatefiles.json"),
            ({"tools/factory/gate.py": GATE_PY.replace("('w2.yml', 'w1.yml')", "('w2.yml',)")}, "GATEBASE_REQUIRED ['w2.yml'] != GATE_CHECKS workflows ['w1.yml', 'w2.yml']"),
            ({"tools/factory/gate.py": "GATE_CHECKS = ()\n"}, "unreadable"),
            ({"tools/factory/ledger.py": "x = 'helper'\n__import__(x)\n"}, "non-literal dynamic import"),
            ({"tools/factory/redgreen.py": "import sys\nimport gate\nsys.path.insert(0, '.')\n"}, "before sys.path.insert"),
            ({"tools/factory/ledger.py": "import json\nopen('helper.json')\n", "tools/factory/helper.json": "{}"}, None),
        )
        for edits, want in cases:
            with tempfile.TemporaryDirectory() as td, self.subTest(want):
                got = tree(td, edits)
                if want is None:
                    self.assertEqual(got, [])
                else:
                    self.assertTrue(any(want in p for p in got), got)
        with tempfile.TemporaryDirectory() as td:
            tree(td, {})
            os.remove(os.path.join(td, "scripts/strip-comments/strip-ts.mjs"))
            self.assertIn("scripts/strip-comments/strip-ts.mjs: listed in gatefiles.json but missing", gatecover.check(td))


if __name__ == "__main__":
    unittest.main()
