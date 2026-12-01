import json, os, subprocess, sys, tempfile, unittest
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import gatecover

REPO = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "..")


GATE_PY = "GATE_CHECKS = (('a', 'w1.yml'), ('b', 'w2.yml'), ('c', 'w2.yml'))\nGATEBASE_REQUIRED = ('w2.yml', 'w1.yml')\n"
HELPERS = {"tools/factory/helper.py": "import helper2\n", "tools/factory/helper2.py": ""}
PKG = {"tools/factory/pkg/__init__.py": "", "tools/factory/pkg/helper.py": ""}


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
        self.fails({}, "tools/factory/launch.py: in the gate closure but not in gatefiles.json", unlisted=("tools/factory/launch.py", "tools/factory/reviewpacket.py"))
        self.fails({}, "tools/factory/reviewpacket.py: in the gate closure but not in gatefiles.json", unlisted=("tools/factory/launch.py", "tools/factory/reviewpacket.py"))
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

    def test_absolute_imports_data_and_dynamic_code(self):
        helper = {"tools/factory/helper.py": ""}
        for src in ("import tools.factory.helper\n", "from tools.factory import helper\n", "import importlib\nimportlib.import_module('tools.factory.helper')\n"):
            with self.subTest(src):
                self.fails(dict(helper, **{"tools/factory/gate.py": GATE_PY + src}), "tools/factory/helper.py: in the gate closure but not in gatefiles.json")
        self.fails({"tools/factory/gate.py": GATE_PY + "import tools.factory.nothere\n"}, "absolute import tools.factory.nothere does not resolve")
        self.fails({"tools/factory/ledger.py": "open('ci/rules.yml')\n", "tools/factory/ci/rules.yml": ""}, "tools/factory/ci/rules.yml: in the gate closure", unlisted=("tools/factory/ci/rules.yml",))
        for src in ("exec(open('x').read())\n", "import runpy\nrunpy.run_path('x.py')\n", "from importlib.util import spec_from_file_location\n",
                    "import importlib\ngetattr(importlib, 'import_module')('x')\n", "eval('1')\n"):
            with self.subTest(src):
                self.fails({"tools/factory/ledger.py": src}, "cannot be followed")

    def test_every_loader_form_is_followed_or_fails(self):
        here = "HERE = os.path.dirname(os.path.abspath(__file__))\n"
        followed = (
            ("import pkg.helper\n", PKG, "tools/factory/pkg/helper.py"),
            ("from pkg import helper\n", PKG, "tools/factory/pkg/helper.py"),
            ("import pkg\n", PKG, "tools/factory/pkg/__init__.py"),
            ("subprocess.run([sys.executable, '-m', 'pkg.helper'])\n", PKG, "tools/factory/pkg/helper.py"),
            ("subprocess.run([sys.executable, '-m', 'helper2'])\n", HELPERS, "tools/factory/helper2.py"),
            ("subprocess.run([sys.executable, 'helper.py'])\n", HELPERS, "tools/factory/helper2.py"),
            (here + "subprocess.run([sys.executable, os.path.join(HERE, 'helper.py')])\n", HELPERS, "tools/factory/helper2.py"),
            ("open(os.path.join(os.path.dirname(__file__), 'sub', 'x.json'))\n", {"tools/factory/sub/x.json": ""}, "tools/factory/sub/x.json"),
            ("open(os.path.join('data', 'x.json'))\n", {"tools/factory/data/x.json": ""}, "tools/factory/data/x.json"),
            ("open('helper' + '.json')\n", {"tools/factory/helper.json": "{}"}, "tools/factory/helper.json"),
        )
        for src, extra, target in followed:
            with self.subTest(src):
                self.fails(dict(extra, **{"tools/factory/ledger.py": src}), target + ": in the gate closure but not in gatefiles.json", unlisted=(target,))
        failing = (
            ("import importlib as il\nil.import_module('helper')\n", "dynamic import machinery (importlib)"),
            ("import importlib.abc\n", "dynamic import machinery (importlib.abc)"),
            ("from importlib import import_module as im\n", "dynamic import machinery (importlib)"),
            ("from importlib import reload\n", "dynamic import machinery (importlib)"),
            ("import builtins\n", "dynamic import machinery (builtins)"),
            ("from builtins import open as o\n", "dynamic import machinery (builtins)"),
            ("import sys as s\n", "dynamic import machinery (sys)"),
            ("from sys import path\n", "dynamic import machinery (sys)"),
            ("from subprocess import run\n", "dynamic import machinery (subprocess)"),
            ("__import__('os').system('x')\n", "dynamic import machinery (os)"),
            ("f = __import__\n", "dynamic code (__import__)"),
            ("from importlib import import_module\nf = import_module\n", "dynamic code (import_module)"),
            ("import importlib\nf = importlib.import_module\n", "dynamic code (importlib)"),
            ("import importlib\nimportlib.reload(sys)\n", "dynamic code (importlib)"),
            ("vars(builtins)['exec']\n", "dynamic code (vars)"),
            ("builtins.exec('1')\n", "dynamic code (builtins)"),
            ("builtins.__dict__\n", "dynamic code (builtins)"),
            ("__builtins__['__import__']('helper')\n", "dynamic code (__builtins__)"),
            ("os.__builtins__\n", "dynamic code (os.__builtins__)"),
            ("g = globals()\n", "dynamic code (globals)"),
            ("locals\n", "dynamic code (locals)"),
            ("e = eval\n", "dynamic code (eval)"),
            ("c = compile\n", "dynamic code (compile)"),
            ("importlib.import_module('.helper', 'tools')\n", "relative dynamic import"),
            ("__import__('helper', level=1)\n", "relative dynamic import"),
            ("__import__('helper', None, None, (), 1)\n", "relative dynamic import"),
            ("import_module('helper', package='x')\n", "relative dynamic import"),
            ("sys.path.insert(0, '/tmp')\n", "sys.path"),
            ("sys.path.append('x')\n", "sys.path"),
            (here + "sys.path.extend([HERE])\n", "sys.path"),
            ("sys.path[0] = 'x'\n", "sys.path"),
            ("sys.path = []\n", "sys.path"),
            ("sys.path += ['x']\n", "sys.path"),
            ("del sys.path[0]\n", "sys.path"),
            ("p = sys.path\n", "sys.path"),
            ("sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)) + '/x')\n", "sys.path"),
            ("HERE = os.path.dirname(__file__)\nHERE = 'x'\nsys.path.insert(0, HERE)\n", "sys.path"),
            ("__file__ = '/x/y'\nsys.path.insert(0, os.path.dirname(__file__))\n", "sys.path"),
            ("sys.modules['helper'] = None\n", "sys.modules"),
            ("del sys.modules['x']\n", "sys.modules"),
            ("sys.modules[__name__].X = 1\n", "sys.modules"),
            ("sys.modules[__name__].__dict__\n", "sys.modules"),
            ("sys.modules.update({})\n", "sys.modules"),
            ("sys.modules.setdefault('x', None)\n", "sys.modules"),
            ("sys.modules.pop('x')\n", "sys.modules"),
            ("sys.modules.popitem()\n", "sys.modules"),
            ("sys.modules.clear()\n", "sys.modules"),
            ("sys.modules.__setitem__('x', 1)\n", "sys.modules"),
            ("m = sys.modules\n", "sys.modules"),
            ("sys.modules['builtins'].exec('import helper')\n", "sys.modules"),
            ("e = sys.modules['builtins'].exec\n", "sys.modules"),
            ("getattr(sys.modules['builtins'], 'exec')('1')\n", "sys.modules"),
            ("sys.modules['importlib'].import_module('helper')\n", "sys.modules"),
            ("sys.modules.get('importlib').import_module('helper')\n", "sys.modules"),
            ("sys.modules['os'].system('python3 helper.py')\n", "sys.modules"),
            ("m = sys.modules['gate']\nm.GATE_CHECKS = ()\n", "sys.modules"),
            ("sys.modules.get('gate').GATE_CHECKS = ()\n", "sys.modules"),
            ("setattr(sys.modules[__name__], 'X', 1)\n", "sys.modules"),
            ("os.system('python3 x.py')\n", "process call (os.system)"),
            ("os.popen('x')\n", "process call (os.popen)"),
            ("os.execv('x', [])\n", "process call (os.execv)"),
            ("os.spawnl(0, 'x')\n", "process call (os.spawnl)"),
            ("from os import system\n", "dynamic import machinery (os)"),
            ("subprocess.run([sys.executable, '-m', 'nothere'])\n", "-m nothere does not resolve"),
            ("subprocess.run([sys.executable, '-m', name])\n", "-m name does not resolve"),
            ("import pkg.nothere\n", "package import pkg.nothere does not resolve"),
            ("o = open\n", "dynamic code (open)"),
            ("f = exec\n", "dynamic code (exec)"),
            ("x = __import__\n", "dynamic code (__import__)"),
            ("fn(open)\n", "dynamic code (open)"),
            ("fn(opener=open)\n", "dynamic code (open)"),
            ("from io import open as o\n", "dynamic code (open)"),
            ("import ctypes\n", "dynamic import machinery (ctypes)"),
            ("import ctypes.util\n", "dynamic import machinery (ctypes.util)"),
            ("from ctypes import CDLL\n", "dynamic import machinery (ctypes)"),
            ("__import__('ctypes')\n", "dynamic import machinery (ctypes)"),
            ("importlib.import_module('ctypes')\n", "dynamic import machinery (ctypes)"),
            ("import importlib\n", "dynamic import machinery (importlib)"),
            ("from importlib import import_module\n", "dynamic import machinery (importlib)"),
            ("x.__dict__\n", "dynamic code (x.__dict__)"),
            ("getattr(x, '__dict__')\n", "dynamic code (getattr)"),
            ("getattr(sys, 'modules')['x'] = 1\n", "dynamic code (getattr)"),
            ("getattr(sys, 'path').append('x')\n", "dynamic code (getattr)"),
        )
        for src, want in failing:
            with self.subTest(src):
                self.fails(dict(PKG, **{"tools/factory/ledger.py": src}), want)
        allowed = (here + "sys.path.insert(0, HERE)\nsys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))\n"
                   "__import__('helper2')\nimportlib.import_module('helper2')\n"
                   "subprocess.run([sys.executable, '-I', '-c', 'pass'])\nsubprocess.run(['git', 'commit', '-m', 'a message'])\n"
                   "open('helper.json').read()\ngetattr(args, 'cmd')\n")
        with tempfile.TemporaryDirectory() as td:
            self.assertEqual(tree(td, dict(HELPERS, **{"tools/factory/ledger.py": allowed}), unlisted=()), [])
        keyword_form = "fn(mod=sys.modules[__name__])\n"
        via_ledger = {"tools/factory/ledger.py": "import dispatch\n"}
        with tempfile.TemporaryDirectory() as td:
            self.assertEqual(tree(td, dict(via_ledger, **{"tools/factory/dispatch.py": keyword_form})), [])
        for rel in ("tools/factory/ledger.py", "tools/factory/gate.py"):
            with self.subTest(rel):
                self.fails({rel: (GATE_PY if rel.endswith("gate.py") else "") + keyword_form}, "sys.modules")
        for src in ("m = sys.modules[__name__]\n", "'x' in sys.modules\n", "fn(sys.modules[__name__])\n",
                    "sys.modules[__name__].X = 1\n", "sys.modules.get('x')\n", "fn(mod=sys.modules['builtins'])\n",
                    "fn(**sys.modules[__name__])\n", "class C(metaclass=sys.modules[__name__]):\n    pass\n"):
            with self.subTest("dispatch.py: " + src):
                self.fails(dict(via_ledger, **{"tools/factory/dispatch.py": src}), "sys.modules")

    def test_the_gate_lists_cannot_be_rebound(self):
        for extra in ("def f(GATE_CHECKS):\n    pass\n", "def f(*, GATE_CHECKS):\n    pass\n", "def f(GATE_CHECKS, /):\n    pass\n",
                      "def f(*GATE_CHECKS):\n    pass\n", "def f(**GATEBASE_REQUIRED):\n    pass\n", "f = lambda GATE_CHECKS: 0\n",
                      "match 1:\n    case GATE_CHECKS:\n        pass\n", "match []:\n    case [*GATE_CHECKS]:\n        pass\n",
                      "match {}:\n    case {**GATEBASE_REQUIRED}:\n        pass\n", "match []:\n    case [1] as GATE_CHECKS:\n        pass\n",
                      "import sys\nsys.modules[__name__]\n", "import sys\nm = sys.modules\n", "from sys import modules\n",
                      "def f():\n    pass\nf.__dict__\n", "import sys\nsys.modules[__name__].__dict__['GATE_CHECKS'] = ()\n",
                      "g = globals\n", "vars\n", "locals\n", "s = setattr\n", "delattr\n"):
            with self.subTest(extra):
                self.fails({"tools/factory/gate.py": GATE_PY + extra}, "unreadable")
        for gate in ("GATE_CHECKS = [('a', 'w1.yml')]\nGATEBASE_REQUIRED = ('w1.yml',)\n",
                     "GATE_CHECKS = (['a', 'w1.yml'],)\nGATEBASE_REQUIRED = ('w1.yml',)\n",
                     "GATE_CHECKS = (('a', 'w1.yml'),)\nGATEBASE_REQUIRED = ['w1.yml']\n",
                     "GATE_CHECKS = (('a', 'w1.yml', 'x'),)\nGATEBASE_REQUIRED = ('w1.yml',)\n",
                     "GATE_CHECKS = (('a', 1),)\nGATEBASE_REQUIRED = (1,)\n"):
            with self.subTest(gate):
                self.fails({"tools/factory/gate.py": gate}, "unreadable")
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
