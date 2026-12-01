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
    "tools/factory/launch.py",
    "tools/factory/reviewpacket.py",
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
DYNAMIC_MODULES = ("runpy", "imp", "importlib.util", "importlib.machinery", "zipimport", "pkgutil", "builtins", "ctypes")
DYNAMIC_HOSTS = ("importlib", "builtins", "__builtins__", "sys.modules")
DATA = re.compile(r"[\w.-]+(?:/[\w.-]+)*\.(?:json|ya?ml|toml|txt|cfg|ini|mjs|cjs|js|sh|py)")
OWN_DIR = ("os.path.dirname(os.path.abspath(__file__))", "os.path.dirname(__file__)", "os.path.dirname(os.path.realpath(__file__))")
LOADERS = ("__import__", "import_module", "exec", "eval", "compile", "builtins", "__builtins__", "globals", "vars", "locals", "importlib", "open")
LOADER_ATTRS = ("__builtins__", "__import__", "__globals__", "__dict__")
BOUND = ("exec", "eval", "compile", "__import__", "open")
HIDDEN_ATTRS = LOADER_ATTRS + ("modules", "path")
GUARDED = ("importlib", "sys", "os", "subprocess")
PROCESS = re.compile(r"os\.(?:system|popen|spawn\w*|exec\w*|posix_spawn\w*)")
MODULE_NAME = re.compile(r"[A-Za-z_][\w.]*")


def _bindings(tree):
    for n in ast.walk(tree):
        if isinstance(n, ast.Name) and not isinstance(n.ctx, ast.Load):
            yield n.id, n
        elif isinstance(n, (ast.Global, ast.Nonlocal)):
            yield from ((x, n) for x in n.names)
        elif isinstance(n, ast.alias):
            yield n.asname or n.name.split(".")[0], n
        elif isinstance(n, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef, ast.ExceptHandler, ast.MatchAs, ast.MatchStar)) and n.name:
            yield n.name, n
        elif isinstance(n, ast.MatchMapping) and n.rest:
            yield n.rest, n
        elif isinstance(n, ast.arg):
            yield n.arg, n


def _own(tree):
    bound = [x for x, _ in _bindings(tree)]
    if "__file__" in bound:
        return set()
    return set(OWN_DIR) | {st.targets[0].id for st in tree.body if isinstance(st, ast.Assign) and len(st.targets) == 1 and
                           isinstance(st.targets[0], ast.Name) and ast.unparse(st.value) in OWN_DIR and bound.count(st.targets[0].id) == 1}


def _fold(node, d, own):
    if isinstance(node, ast.Constant):
        return node.value if isinstance(node.value, str) else None
    if ast.unparse(node) in own:
        return d
    if isinstance(node, ast.BinOp) and isinstance(node.op, ast.Add):
        parts = [_fold(node.left, d, own), _fold(node.right, d, own)]
        return None if None in parts else parts[0] + parts[1]
    if isinstance(node, ast.Call) and ast.unparse(node.func) == "os.path.join" and node.args and not node.keywords:
        parts = [_fold(a, d, own) for a in node.args]
        return None if None in parts else os.path.join(*parts)
    return None


def _pkg(d):
    return d.replace("/", ".") + "." if d else ""


def _machinery(dotted, names, asnames, call):
    top = dotted.split(".")[0]
    return any(dotted == m or dotted.startswith(m + ".") for m in DYNAMIC_MODULES) or dotted.startswith("importlib.") or \
        (top in GUARDED and (call or any(asnames))) or dotted == "importlib" or \
        (dotted == "sys" and bool({"path", "modules"} & set(names))) or (dotted == "subprocess" and bool(names)) or \
        (dotted == "os" and any(PROCESS.fullmatch("os." + x) for x in names))


def _resolve(root, dotted, names=()):
    parts = dotted.split(".")
    out = [p for p in ("/".join(parts[:i]) + "/__init__.py" for i in range(1, len(parts) + 1)) if os.path.isfile(os.path.join(root, p))]
    base = "/".join(parts)
    hits = [p for p in (base + ".py",) + tuple(base + "/" + n + ".py" for n in names) if os.path.isfile(os.path.join(root, p))]
    if not hits and not (os.path.isdir(os.path.join(root, base)) and (not names or out)):
        return None
    return out + hits


def _absolute(tree, root, d, problems, rel):
    out = []
    for n in ast.walk(tree):
        found = []
        if isinstance(n, ast.Import):
            found = [(a.name, (), (a.asname,), False) for a in n.names]
        elif isinstance(n, ast.ImportFrom) and not n.level and n.module:
            found = [(n.module, tuple(a.name for a in n.names), tuple(a.asname for a in n.names), False)]
        elif isinstance(n, ast.Call) and ast.unparse(n.func) in ("__import__", "importlib.import_module", "import_module") \
                and n.args and isinstance(n.args[0], ast.Constant) and isinstance(n.args[0].value, str):
            found = [(n.args[0].value, (), (), True)]
        for dotted, names, asnames, call in found:
            top = dotted.split(".")[0]
            sibling = top and top != "__pycache__" and os.path.isdir(os.path.join(root, d, top))
            if top in ABS_ROOTS or sibling:
                hit = _resolve(root, dotted if top in ABS_ROOTS else _pkg(d) + dotted, names)
                if not hit:
                    problems.append("%s:%d: %s import %s does not resolve to a repo file" % (rel, n.lineno, "absolute" if top in ABS_ROOTS else "package", dotted))
                else:
                    out += hit
            if _machinery(dotted, names, asnames, call):
                problems.append("%s:%d: dynamic import machinery (%s) cannot be followed" % (rel, n.lineno, dotted))
    return out


def _modules_ok(n, parent, rel):
    p = parent.get(id(n))
    k = parent.get(id(p))
    return rel == "tools/factory/dispatch.py" and isinstance(p, ast.Subscript) and p.value is n and isinstance(p.ctx, ast.Load) and \
        ast.unparse(p.slice) == "__name__" and isinstance(k, ast.keyword) and k.arg is not None and k.value is p and isinstance(parent.get(id(k)), ast.Call)


def _path_ok(n, parent, own):
    p = parent.get(id(n))
    g = parent.get(id(p))
    return isinstance(p, ast.Attribute) and p.attr in ("insert", "append") and isinstance(g, ast.Call) and g.func is p and \
        not g.keywords and len(g.args) == (2 if p.attr == "insert" else 1) and ast.unparse(g.args[-1]) in own


def _dash_m(n, root, d, problems, rel):
    out = []
    for seq in [a for a in n.args + [k.value for k in n.keywords] if isinstance(a, (ast.List, ast.Tuple))]:
        for i, e in enumerate(seq.elts):
            if not (isinstance(e, ast.Constant) and e.value == "-m"):
                continue
            nxt = seq.elts[i + 1] if i + 1 < len(seq.elts) else None
            if isinstance(nxt, ast.Constant) and isinstance(nxt.value, str) and not MODULE_NAME.fullmatch(nxt.value):
                continue
            name = nxt.value if isinstance(nxt, ast.Constant) else None
            hit = name and _resolve(root, name if name.split(".")[0] in ABS_ROOTS else _pkg(d) + name, ("__main__",))
            if hit:
                out += hit
            else:
                problems.append("%s:%d: -m %s does not resolve to a repo file" % (rel, n.lineno, name or ast.unparse(nxt) if nxt else ""))
    return out


def _dynamic(tree, root, d, own, problems, rel):
    parent = {id(c): p for p in ast.walk(tree) for c in ast.iter_child_nodes(p)}
    out = []
    for n in ast.walk(tree):
        p = parent.get(id(n))
        if isinstance(n, ast.Name) and n.id in LOADERS and not (
                (n.id in ("__import__", "import_module", "open") and isinstance(p, ast.Call) and p.func is n) or
                (n.id == "importlib" and isinstance(p, ast.Attribute) and p.attr == "import_module" and
                 isinstance(parent.get(id(p)), ast.Call) and parent[id(p)].func is p)):
            problems.append("%s:%d: dynamic code (%s) cannot be followed" % (rel, n.lineno, n.id))
        elif isinstance(n, ast.alias) and n.name in BOUND:
            problems.append("%s:%d: dynamic code (%s) cannot be followed" % (rel, n.lineno, n.name))
        elif isinstance(n, ast.Attribute) and n.attr in LOADER_ATTRS:
            problems.append("%s:%d: dynamic code (%s) cannot be followed" % (rel, n.lineno, ast.unparse(n)))
        elif isinstance(n, ast.Attribute) and ast.unparse(n) == "sys.path" and not _path_ok(n, parent, own):
            problems.append("%s:%d: sys.path is changed or read other than inserting the module's own dir" % (rel, n.lineno))
        elif isinstance(n, ast.Attribute) and ast.unparse(n) == "sys.modules" and not _modules_ok(n, parent, rel):
            problems.append("%s:%d: sys.modules is written or escapes a plain read" % (rel, n.lineno))
        if not isinstance(n, ast.Call):
            continue
        name = ast.unparse(n.func)
        host = ast.unparse(n.args[0]) if n.args else ""
        if name in DYNAMIC_CALLS or name.startswith(tuple(m + "." for m in DYNAMIC_MODULES)) or (name == "getattr" and host in DYNAMIC_HOSTS) or \
                (name in ("getattr", "setattr", "delattr", "hasattr") and len(n.args) > 1 and isinstance(n.args[1], ast.Constant) and n.args[1].value in HIDDEN_ATTRS):
            problems.append("%s:%d: dynamic code (%s) cannot be followed" % (rel, n.lineno, name))
        if name in ("__import__", "importlib.import_module", "import_module") and (
                (n.args and isinstance(n.args[0], ast.Constant) and str(n.args[0].value).startswith(".")) or
                any(k.arg in ("package", "level") for k in n.keywords) or len(n.args) > (4 if name == "__import__" else 1)):
            problems.append("%s:%d: relative dynamic import cannot be followed" % (rel, n.lineno))
        if PROCESS.fullmatch(name):
            problems.append("%s:%d: process call (%s) cannot be followed" % (rel, n.lineno, name))
        if name.startswith("subprocess.") or PROCESS.fullmatch(name):
            out += _dash_m(n, root, d, problems, rel)
    return out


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
        own = _own(tree)
        todo += [os.path.join(d, m + ".py") for m in _imports(tree, local, problems, rel)]
        todo += _absolute(tree, root, d, problems, rel)
        todo += _dynamic(tree, root, d, own, problems, rel)
        for n in ast.walk(tree):
            value = _fold(n, d, own) if isinstance(n, (ast.Constant, ast.BinOp, ast.Call)) else None
            if value and (JSON.fullmatch(value) or DATA.fullmatch(value)):
                for f in _data(root, d, value):
                    (todo.append if f.endswith(".py") else files.add)(f)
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
            if not SHAPES[st.targets[0].id](st.value):
                raise ValueError("%s is not a tuple literal of the expected shape" % st.targets[0].id)
            out[st.targets[0].id] = ast.literal_eval(st.value)
            plain.add(id(st.targets[0]))
    for name, n in _bindings(tree):
        if name in names and id(n) not in plain:
            raise ValueError("%s is bound or mutated outside its one plain assignment (line %d)" % (name, n.lineno))
    for n in ast.walk(tree):
        bound = None
        if isinstance(n, (ast.Attribute, ast.Subscript)) and isinstance(n.value, ast.Name) and n.value.id in names and \
                (isinstance(n, ast.Attribute) or not isinstance(n.ctx, ast.Load)):
            bound = n.value.id
        elif isinstance(n, ast.Name) and n.id in ("globals", "vars", "setattr", "delattr", "locals"):
            bound = n.id
        elif (isinstance(n, ast.Attribute) and n.attr in ("__dict__", "modules")) or (isinstance(n, ast.alias) and n.name == "modules"):
            bound = ast.unparse(n)
        if bound:
            raise ValueError("%s is bound or mutated outside its one plain assignment (line %d)" % (bound, n.lineno))
    return out


def _strs(node, size=None):
    return isinstance(node, ast.Tuple) and size in (None, len(node.elts)) and \
        all(isinstance(e, ast.Constant) and isinstance(e.value, str) for e in node.elts)


SHAPES = {"GATE_CHECKS": lambda v: isinstance(v, ast.Tuple) and all(_strs(e, 2) for e in v.elts), "GATEBASE_REQUIRED": _strs}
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
