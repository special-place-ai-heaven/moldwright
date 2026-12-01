import ast
import json
import os
import re
import sys

SEEDS = (
    "tools/factory/gate.py",
    "tools/factory/redgreen.py",
    "tools/factory/ledger.py",
    "tools/factory/refactorcheck.py",
    "tools/factory/gatecover.py",
    "tools/factory/ci/run_unit_tests.py",
    "tools/factory/test_testrun.py",
    "tools/factory/test_publication_recovery.py",
    "scripts/no-stubs/check.py",
    "scripts/strip-comments/strip.py",
)
EXTRAS = (
    "scripts/strip-comments/strip-ts.mjs",
    "tools/factory/gatefiles.json",
    "tools/factory/test_gatefiles.py",
    ".github/workflows/factory-tools.yml",
    ".github/workflows/red-green.yml",
    ".github/workflows/no-stubs.yml",
    ".github/workflows/no-comments.yml",
    ".github/workflows/refactor-frozen.yml",
    ".github/workflows/route.yml",
)
PATH_FIRST = ("tools/factory/redgreen.py", "tools/factory/refactorcheck.py")
JSON = re.compile(r"[\w.-]+\.json")


def _linked(root, rel):
    path = root
    for part in rel.split("/"):
        path = os.path.join(path, part)
        if os.path.islink(path):
            return True
    return False


def _local(root, rel):
    d = os.path.dirname(rel)
    return d, {f[:-3] for f in os.listdir(os.path.join(root, d)) if f.endswith(".py")}


def _is_path_insert(node):
    c = node.value if isinstance(node, ast.Expr) else None
    f = c.func if isinstance(c, ast.Call) else None
    return isinstance(f, ast.Attribute) and f.attr == "insert" and ast.unparse(f.value) == "sys.path"


def _imports(tree, local, problems, rel):
    out = []
    for n in ast.walk(tree):
        if isinstance(n, ast.Import):
            out += [a.name.split(".")[0] for a in n.names]
        elif isinstance(n, ast.ImportFrom):
            if n.level:
                problems.append("%s:%d: relative import" % (rel, n.lineno))
            elif n.module:
                out.append(n.module.split(".")[0])
        elif isinstance(n, ast.Call):
            name = ast.unparse(n.func)
            if name in ("__import__", "importlib.import_module", "import_module"):
                arg = n.args[0] if n.args else None
                if isinstance(arg, ast.Constant) and isinstance(arg.value, str):
                    out.append(arg.value.split(".")[0])
                else:
                    problems.append("%s:%d: non-literal dynamic import" % (rel, n.lineno))
    return [m for m in out if m in local]


ABS_ROOTS = ("tools", "scripts")
DYNAMIC_CALLS = ("exec", "eval", "compile", "importlib.__import__", "builtins.__import__")
DYNAMIC_MODULES = ("runpy", "imp", "importlib.util", "importlib.machinery", "zipimport", "pkgutil")
DYNAMIC_HOSTS = ("importlib", "builtins", "__builtins__", "sys.modules")
DATA = re.compile(r"[\w.-]+(?:/[\w.-]+)*\.(?:json|ya?ml|toml|txt|cfg|ini|mjs|cjs|js|sh)")


def _resolve(root, dotted, names=()):
    parts = dotted.split(".")
    out = [p for p in ("/".join(parts[:i]) + "/__init__.py" for i in range(1, len(parts) + 1)) if os.path.isfile(os.path.join(root, p))]
    base = "/".join(parts)
    hits = [p for p in (base + ".py",) + tuple(base + "/" + n + ".py" for n in names) if os.path.isfile(os.path.join(root, p))]
    if not hits and not (os.path.isdir(os.path.join(root, base)) and (not names or out)):
        return None
    return out + hits


def _absolute(tree, root, problems, rel):
    out = []
    for n in ast.walk(tree):
        found = []
        if isinstance(n, ast.Import):
            found = [(a.name, ()) for a in n.names]
        elif isinstance(n, ast.ImportFrom) and not n.level and n.module:
            found = [(n.module, tuple(a.name for a in n.names))]
        elif isinstance(n, ast.Call) and ast.unparse(n.func) in ("__import__", "importlib.import_module", "import_module") \
                and n.args and isinstance(n.args[0], ast.Constant) and isinstance(n.args[0].value, str):
            found = [(n.args[0].value, ())]
        for dotted, names in found:
            if dotted.split(".")[0] in ABS_ROOTS:
                hit = _resolve(root, dotted, names)
                if hit is None:
                    problems.append("%s:%d: absolute import %s does not resolve to a repo file" % (rel, n.lineno, dotted))
                else:
                    out += hit
            if any(dotted == m or dotted.startswith(m + ".") for m in DYNAMIC_MODULES) or (dotted == "importlib" and any(x not in ("import_module",) for x in names)):
                problems.append("%s:%d: dynamic import machinery (%s) cannot be followed" % (rel, n.lineno, dotted))
    return out


def _dynamic(tree, problems, rel):
    for n in ast.walk(tree):
        if not isinstance(n, ast.Call):
            continue
        name = ast.unparse(n.func)
        host = ast.unparse(n.args[0]) if n.args else ""
        if name in DYNAMIC_CALLS or name.startswith(tuple(m + "." for m in DYNAMIC_MODULES)) or (name == "getattr" and host in DYNAMIC_HOSTS):
            problems.append("%s:%d: dynamic code (%s) cannot be followed" % (rel, n.lineno, name))


def _data(root, d, value):
    for cand in (os.path.join(d, value),) + ((value,) if "/" in value else ()):
        cand = os.path.normpath(cand)
        if not cand.startswith("..") and os.path.isfile(os.path.join(root, cand)):
            yield cand


def closure(root):
    seen, files, problems, todo = set(), set(EXTRAS), [], list(SEEDS)
    while todo:
        rel = todo.pop()
        if rel in seen:
            continue
        seen.add(rel)
        files.add(rel)
        path = os.path.join(root, rel)
        if _linked(root, rel):
            continue
        if not os.path.isfile(path):
            problems.append("%s: missing" % rel)
            continue
        with open(path, encoding="utf-8") as fh:
            tree = ast.parse(fh.read(), rel)
        d, local = _local(root, rel)
        todo += [os.path.join(d, m + ".py") for m in _imports(tree, local, problems, rel)]
        todo += _absolute(tree, root, problems, rel)
        _dynamic(tree, problems, rel)
        for n in ast.walk(tree):
            if isinstance(n, ast.Constant) and isinstance(n.value, str) and (JSON.fullmatch(n.value) or DATA.fullmatch(n.value)):
                files.update(_data(root, d, n.value))
        if rel in PATH_FIRST:
            for st in tree.body:
                if _is_path_insert(st):
                    break
                if isinstance(st, (ast.Import, ast.ImportFrom)) and _imports(ast.Module(body=[st], type_ignores=[]), local, problems, rel):
                    problems.append("%s:%d: imports a tools/factory module before sys.path.insert" % (rel, st.lineno))
                    break
    return files, problems


def _constants(path, names):
    with open(path, encoding="utf-8") as fh:
        tree = ast.parse(fh.read())
    out, plain = {}, set()
    for st in tree.body:
        if isinstance(st, ast.Assign) and len(st.targets) == 1 and isinstance(st.targets[0], ast.Name) and st.targets[0].id in names:
            if st.targets[0].id in out:
                raise ValueError("%s is assigned more than once" % st.targets[0].id)
            out[st.targets[0].id] = ast.literal_eval(st.value)
            plain.add(id(st.targets[0]))
    for n in ast.walk(tree):
        bound = None
        if isinstance(n, ast.Name) and n.id in names and not isinstance(n.ctx, ast.Load) and id(n) not in plain:
            bound = n.id
        elif isinstance(n, (ast.Global, ast.Nonlocal)) and set(n.names) & set(names):
            bound = ", ".join(sorted(set(n.names) & set(names)))
        elif isinstance(n, ast.alias) and (n.asname or n.name) in names:
            bound = n.asname or n.name
        elif isinstance(n, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef, ast.ExceptHandler)) and getattr(n, "name", None) in names:
            bound = n.name
        elif isinstance(n, (ast.Attribute, ast.Subscript)) and isinstance(n.value, ast.Name) and n.value.id in names and \
                (isinstance(n, ast.Attribute) or not isinstance(n.ctx, ast.Load)):
            bound = n.value.id
        elif isinstance(n, ast.Call) and ast.unparse(n.func) in ("globals", "vars", "setattr", "delattr", "locals"):
            bound = ast.unparse(n.func) + "()"
        if bound:
            raise ValueError("%s is bound or mutated outside its one plain assignment (line %d)" % (bound, n.lineno))
    return out


GATE_LISTS = ("GATE_CHECKS", "GATEBASE_REQUIRED")
HERE = os.path.dirname(os.path.abspath(__file__))


def addonly(root, base, entries):
    try:
        old = _constants(os.path.join(base, "gate.py"), GATE_LISTS)
        with open(os.path.join(base, "gatefiles.json"), encoding="utf-8") as fh:
            old["gatefiles.json"] = json.load(fh)["files"]
        new = dict(_constants(os.path.join(root, "tools/factory/gate.py"), GATE_LISTS), **{"gatefiles.json": entries})
        gone = [(k, x) for k in GATE_LISTS + ("gatefiles.json",) for x in old[k]
                if x not in new[k] and (k != "gatefiles.json" or os.path.lexists(os.path.join(root, x)))]
    except Exception as e:
        return ["add-only: the base or head lists are unreadable: %s: %s" % (type(e).__name__, e)]
    return ["add-only: %s in the base %s is missing at head" % (x, k) for k, x in gone]


def ratchet(root):
    try:
        c = _constants(os.path.join(root, "tools/factory/gate.py"), GATE_LISTS)
        want = sorted({wf for _, wf in c["GATE_CHECKS"]})
        got = sorted(c["GATEBASE_REQUIRED"])
    except Exception as e:
        return ["gate.py: GATE_CHECKS / GATEBASE_REQUIRED unreadable: %s: %s" % (type(e).__name__, e)]
    return [] if got == want else ["gate.py: GATEBASE_REQUIRED %s != GATE_CHECKS workflows %s" % (got, want)]


def check(root, base=HERE):
    files, problems = closure(root)
    problems += ratchet(root)
    with open(os.path.join(root, "tools/factory/gatefiles.json"), encoding="utf-8") as fh:
        entries = json.load(fh)["files"]
    listed = set(entries)
    problems += ["%s: listed in gatefiles.json %d times" % (f, entries.count(f)) for f in sorted(listed) if entries.count(f) > 1]
    problems += ["%s: in the gate closure but not in gatefiles.json" % f for f in sorted(files - listed)]
    problems += ["%s: is a symlink; gate files must be regular files" % f for f in sorted(files | listed) if _linked(root, f)]
    problems += ["%s: listed in gatefiles.json but missing" % f for f in sorted(listed) if not os.path.isfile(os.path.join(root, f))]
    if os.path.realpath(base) != os.path.realpath(os.path.join(root, "tools/factory")):
        problems += addonly(root, base, entries)
    return problems


def main(argv):
    root = argv[1] if len(argv) > 1 else "."
    problems = check(root)
    for p in problems:
        print("::error::gatecover: " + p)
    print("gatecover: %s" % ("FAIL, %d problem(s)" % len(problems) if problems else "every gate file is listed"))
    return 1 if problems else 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
