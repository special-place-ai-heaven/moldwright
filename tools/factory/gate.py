#!/usr/bin/env python3
import fnmatch, json, os, re, sqlite3, subprocess, sys
from contextlib import closing
from pathlib import Path
from urllib.parse import quote
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import publication
import publish
import trigger
import authors
import cutshape
import factory as F
import gatefiles

GH = F.GH
TESTF = cutshape.TESTF
REVIEW_RE = re.compile(r"^\s*Review (ACCEPT|REJECT) @([0-9a-f]{40}): ([A-Za-z][A-Za-z0-9_-]*) (\1) @\2:")
ANSI = re.compile(r"(?:\x1b|\^\[)\[[0-9;]*m")
B006_REPO = "special-place-ai-heaven/moldwright"
B006_CHECK = "Factory tools tests"
B006_WORKFLOW = ".github/workflows/factory-tools.yml"


LAST = {}


class NoAnswer(Exception):
    pass


def reviewer_identity(user, role):
    try:
        principals = json.loads(os.environ.get('FACTORY_REVIEWER_IDS', '{}'))
    except ValueError as e:
        raise NoAnswer('invalid reviewer principal configuration') from e
    if not isinstance(principals, dict) or not all(re.fullmatch('[A-Z][A-Z0-9_-]*', key) and
            type(uid) is int and uid > 0 for key, uid in principals.items()) or len(set(principals.values())) != len(principals):
        raise NoAnswer('invalid reviewer principal configuration')
    return (isinstance(user, dict) and type(user.get('id')) is int and user['id'] == principals.get(role.upper())
            and user.get('type') in ('User', 'Bot') and bool(user.get('login')) and not authors.is_factory({'user': user}))


def authenticated_review(comment, head):
    match = REVIEW_RE.match(comment.get('body') or '')
    if (not match or match[2] != head or not reviewer_identity(comment.get('user'), match[3])
            or not comment.get('created_at') or comment.get('updated_at') != comment['created_at']):
        return None
    return match


def gh_json(path, paginate=False, jq=".[]"):
    cmd = [GH, "api"] + (["--paginate", "--jq", jq] if paginate else []) + [path]
    r = subprocess.run(cmd, capture_output=True, text=True, timeout=300)
    if r.returncode:
        raise NoAnswer("API error on %s: %s" % (path, (r.stderr or r.stdout).strip()[-200:]))
    t = r.stdout.strip()
    if paginate:
        return [json.loads(l) for l in t.splitlines() if l.strip()]
    return json.loads(t) if t else []


def check_row(c):
    return {"name": c["name"], "status": c["status"], "conclusion": c.get("conclusion"), "id": c["id"], "url": c.get("html_url", ""),
            "app_slug": (c.get("app") or {}).get("slug"), "check_suite_id": (c.get("check_suite") or {}).get("id"), "head_sha": c.get("head_sha")}


def head_checks(full, sha):
    return [check_row(c) for c in gh_json("repos/%s/commits/%s/check-runs?per_page=100" % (full, sha), paginate=True, jq=".check_runs[]")]


def named_checks(full, sha, name):
    pages = gh_json("repos/%s/commits/%s/check-runs?check_name=%s&filter=latest&per_page=100" % (full, sha, quote(name)), paginate=True, jq=".")
    if not pages or not all(isinstance(p, dict) and isinstance(p.get("check_runs"), list) for p in pages):
        raise NoAnswer("unreadable check-runs answer for %s" % name)
    total = pages[0].get("total_count")
    if not all(type(p.get("total_count")) is int and p["total_count"] == total for p in pages):
        raise NoAnswer("check-runs total_count missing or inconsistent for %s" % name)
    return [check_row(c) for p in pages for c in p["check_runs"]], total


GATEFILES_REVIEWER = "BRUCE"
B006_ROOTS = ("tools/factory/**", "deploy/vps/**", ".github/workflows/factory-tools.yml")
B006_REPO_ID = 1451408382
B006_PINS = (B006_WORKFLOW, ".github/workflows/route.yml")
SHA40 = re.compile(r"[0-9a-f]{40}")


class InScope(Exception):
    pass


def base_tip(full, ref):
    r = gh_json("repos/%s/git/ref/heads/%s" % (full, quote(ref)))
    o = r.get("object") if isinstance(r, dict) else None
    if not (isinstance(o, dict) and o.get("type") == "commit" and isinstance(o.get("sha"), str) and SHA40.fullmatch(o["sha"])):
        raise NoAnswer("tip of %s is not a 40-hex commit" % ref)
    return o["sha"]


def _root_obj(repo, root, ref):
    if re.search(r"[*?\[\]{}!]", root[:-3] if root.endswith("/**") else root):
        raise InScope("glob %s is not a plain prefix" % root)
    if not root.endswith("/**"):
        c = gh_json("repos/%s/contents/%s?ref=%s" % (repo, root, ref))
        if not isinstance(c, dict) or c.get("type") != "file" or not isinstance(c.get("sha"), str) or not c["sha"]:
            raise InScope("%s at %s is not a file" % (root, ref[:8]))
        return c["sha"]
    parent, _, name = root[:-3].rpartition("/")
    ls = gh_json("repos/%s/contents/%s?ref=%s" % (repo, parent, ref))
    if not isinstance(ls, list):
        raise InScope("%s at %s: parent listing unreadable" % (root, ref[:8]))
    hit = [e for e in ls if isinstance(e, dict) and e.get("name") == name]
    if len(hit) != 1 or hit[0].get("type") != "dir" or not isinstance(hit[0].get("sha"), str) or not hit[0]["sha"]:
        raise InScope("%s at %s is absent or not a dir" % (root, ref[:8]))
    return hit[0]["sha"]


def merge_base(repo, b, h):
    if not (isinstance(b, str) and SHA40.fullmatch(b)):
        raise InScope("base %s is not a 40-hex sha" % str(b)[:8])
    cmp = gh_json("repos/%s/compare/%s...%s" % (repo, b, h))
    m = ((cmp or {}).get("merge_base_commit") or {}).get("sha") if isinstance(cmp, dict) else None
    if not (isinstance(m, str) and SHA40.fullmatch(m)):
        raise InScope("no merge base for %s" % b[:8])
    return m


def roots_changed(repo, roots, bases, h):
    try:
        ms = [merge_base(repo, b, h) for b in bases]
        for m in ms:
            for root in roots:
                if _root_obj(repo, root, m) != _root_obj(repo, root, h):
                    return True, "%s changed vs merge base %s" % (root, m[:8])
    except Exception as e:
        return True, "%s: %s" % (type(e).__name__, e)
    return False, "%s unchanged vs merge base(s) %s" % (", ".join(roots), ", ".join(m[:8] for m in ms))


def run_logs(repo, run_id):
    import io, zipfile
    r = subprocess.run([GH, "api", "repos/%s/actions/runs/%d/logs" % (repo, run_id)], capture_output=True, timeout=300)
    if r.returncode:
        raise NoAnswer("run %d logs unavailable: %s" % (run_id, r.stderr.decode(errors="replace").strip()[-150:]))
    return zipfile.ZipFile(io.BytesIO(r.stdout))


HOSTED_GUARD = "Runner is GitHub-hosted"
GATEBASE_RE = re.compile(r"^\S+ GATEBASE ([0-9a-f]{40})\r?$")


def gatebase(repo, run_id, job):
    steps = sorted((x for x in job.get("steps") or [] if isinstance(x, dict) and type(x.get("number")) is int), key=lambda x: x["number"])
    gb = [x for x in steps if x.get("name") == "Gate base"]
    if len(gb) != 1 or (gb[0].get("status"), gb[0].get("conclusion")) != ("completed", "success"):
        raise InScope("job %s has no successful 'Gate base' step" % job.get("id"))
    if not all(x["name"] in ("Set up job", HOSTED_GUARD) or x["name"].startswith("Run actions/checkout@") for x in steps if x["number"] < gb[0]["number"]):
        raise InScope("job %s runs a step before 'Gate base'" % job.get("id"))
    entry = "%s/%d_Gate base.txt" % (job["name"], gb[0]["number"])
    with run_logs(repo, run_id) as z:
        text = z.read(entry).decode("utf-8", "replace")
    for ln in text.splitlines():
        m = GATEBASE_RE.match(ln)
        if m:
            return m.group(1)
    raise InScope("no GATEBASE line in %s" % entry)


def b006_scope(b, t, h):
    return roots_changed(B006_REPO, B006_ROOTS, (b, t), h)


def b006_factory_tests(full, pr, t):
    def no(why):
        return False, "not passed, needs review: " + why
    try:
        if pr["base"]["repo"]["id"] != B006_REPO_ID:
            if B006_REPO in (full, pr["base"]["repo"].get("full_name")):
                return no("repo named %s has id %s, not %d" % (B006_REPO, pr["base"]["repo"]["id"], B006_REPO_ID))
            return None, "not moldwright"
        h, b = pr["head"]["sha"], pr["base"]["sha"]
        if not all(isinstance(x, str) and SHA40.fullmatch(x) for x in (h, b, t)):
            return no("PR head, base or base tip is not a 40-hex sha")
        scoped, why = b006_scope(b, t, h)
        if not scoped:
            return None, why
        return trusted_check(h, t, pr["base"]["ref"], B006_CHECK, B006_WORKFLOW, B006_PINS)
    except Exception as e:
        return no("%s: %s" % (type(e).__name__, e))


GATEFILE_ROOTS = ("tools/factory/**", "scripts/no-stubs/**", "scripts/strip-comments/**", ".github/workflows/**")


def _file_text(repo, path, ref):
    import base64
    c = gh_json("repos/%s/contents/%s?ref=%s" % (repo, path, ref))
    if not isinstance(c, dict) or c.get("type") != "file" or c.get("encoding") != "base64":
        raise NoAnswer("%s at %s is not a base64 file" % (path, ref[:8]))
    return base64.b64decode(c["content"]).decode("utf-8")


def gate_based(text, check_name):
    blocks = re.split(r"(?m)^  [\w-]+:\s*$", text)
    return any(re.search(r"(?m)^    name: %s\s*$" % re.escape(check_name), b) and re.search(r"(?m)^      - name: Gate base\s*$", b) for b in blocks)


def gate_checks(full, pr, t):
    if pr["base"]["repo"]["id"] != B006_REPO_ID:
        if B006_REPO in (full, pr["base"]["repo"].get("full_name")):
            return False, "not passed, needs review: repo named %s has id %s, not %d" % (B006_REPO, pr["base"]["repo"]["id"], B006_REPO_ID)
        return None, "not moldwright"
    h = pr["head"]["sha"]
    if not all(isinstance(x, str) and SHA40.fullmatch(x) for x in (h, t)):
        return False, "not passed, needs review: PR head or base tip is not a 40-hex sha"
    got, ok = [], True
    for name, wf in GATE_CHECKS:
        try:
            bound = gate_based(_file_text(B006_REPO, wf, t), name)
        except Exception as e:
            got.append("%s FAIL base workflow %s unreadable: %s" % (name, wf, e))
            ok = False
            continue
        if wf in GATEBASE_REQUIRED and not bound:
            got.append("%s FAIL %s is in GATEBASE_REQUIRED but has no Gate base step for it at base tip %s" % (name, wf, t[:8]))
            ok = False
            continue
        r, why = trusted_check(h, t, pr["base"]["ref"], name, wf, (wf, ".github/workflows/route.yml"), bound=bound)
        ok = ok and r is True
        got.append("%s %s %s %s" % (name, "BOUND" if bound else "UNBOUND-REQUIRED", "PASS" if r is True else "FAIL", why))
    return ok, " | ".join(got)


def _tree_blobs(repo, root, ref):
    tree = _root_obj(repo, root, ref)
    t = gh_json("repos/%s/git/trees/%s?recursive=1" % (repo, tree))
    if not isinstance(t, dict) or t.get("truncated") is not False or not isinstance(t.get("tree"), list):
        raise InScope("%s at %s: tree listing truncated or unreadable" % (root, ref[:8]))
    return tree, {root[:-2] + e["path"]: e.get("sha") for e in t["tree"] if isinstance(e, dict) and e.get("type") == "blob"}


def changed_gatefiles(full, bases, h, files=None):
    files = gatefiles.load() if files is None else files
    try:
        ms = [merge_base(full, b, h) for b in bases]
    except Exception as e:
        return ["(no merge base: %s)" % e]
    changed = set()
    for root in GATEFILE_ROOTS:
        under = [f for f in files if f.startswith(root[:-2])]
        try:
            th, bh = _tree_blobs(full, root, h)
            for m in ms:
                tm, bm = _tree_blobs(full, root, m)
                if tm != th:
                    changed.update(f for f in under if bm.get(f) != bh.get(f))
        except Exception:
            changed.update(under or [root])
    changed.update(f for f in files if not any(f.startswith(r[:-2]) for r in GATEFILE_ROOTS))
    return sorted(changed)


def trusted_check(h, t, base_ref, check_name, wf_path, pins, bound=True):
    def no(why):
        return False, "not passed, needs review: " + why
    try:
        rows, total = named_checks(B006_REPO, h, check_name)
        if not rows or total > len(rows):
            return no("%d of %s '%s' row(s) read on %s" % (len(rows), total, check_name, h[:8]))
        runs = []
        for r in rows:
            sid = r["check_suite_id"]
            if (r["name"], r["status"], r["app_slug"], r["head_sha"], r["conclusion"]) != (check_name, "completed", "github-actions", h, "success") or type(sid) is not int:
                return no("check run %s: name %s, status %s, app %s, head %s, conclusion %s, suite %s" % (
                    r["id"], r["name"], r["status"], r["app_slug"], r["head_sha"], r["conclusion"], sid))
            ans = gh_json("repos/%s/actions/runs?check_suite_id=%d" % (B006_REPO, sid))
            wr = ans["workflow_runs"]
            if type(ans["total_count"]) is not int or ans["total_count"] != 1 or not isinstance(wr, list) or len(wr) != 1:
                return no("suite %d has %s workflow run(s), need exactly 1" % (sid, ans["total_count"]))
            run = wr[0]
            if (run["check_suite_id"], run["path"], run["repository"]["id"], run["head_sha"]) != (sid, wf_path, B006_REPO_ID, h) or type(run["id"]) is not int:
                return no("run %s: suite %s, path %s, repo id %s, head %s" % (
                    run.get("id"), run["check_suite_id"], run["path"], run["repository"]["id"], run["head_sha"]))
            jobs = [j for j in gh_json("repos/%s/actions/runs/%d/jobs?per_page=100" % (B006_REPO, run["id"]), paginate=True, jq=".jobs[]")
                    if isinstance(j, dict) and j.get("id") == r["id"] and j.get("head_sha") == h]
            if len(jobs) != 1:
                return no("check run %s is not a job of run %s on %s" % (r["id"], run["id"], h[:8]))
            gb = gatebase(B006_REPO, run["id"], jobs[0]) if bound else t
            if gb != t:
                return no("run %s ran on GATEBASE %s, not the base tip %s: re-run on current %s" % (run["id"], gb[:8], t[:8], base_ref))
            runs.append(str(run["id"]))
        mt = merge_base(B006_REPO, t, h)
        pinned = []
        for path in pins:
            blobs = []
            for ref in (h, mt):
                c = gh_json("repos/%s/contents/%s?ref=%s" % (B006_REPO, path, ref))
                if c["type"] != "file" or not isinstance(c["sha"], str) or not c["sha"]:
                    return no("%s at %s is not a file with a blob sha" % (path, ref[:8]))
                blobs.append(c["sha"])
            if blobs[0] != blobs[1]:
                return no("%s blob %s on head %s differs from %s at merge base %s" % (path, blobs[0][:8], h[:8], blobs[1][:8], mt[:8]))
            pinned.append("%s %s" % (path, blobs[0][:8]))
    except Exception as e:
        return no("%s: %s" % (type(e).__name__, e))
    return True, "%s success on %s: %d row(s), github-actions, job-bound run(s) %s %s; unchanged vs merge base %s: %s" % (
        check_name, h[:8], len(rows), ", ".join(runs), ("on GATEBASE " + t[:8]) if bound else "not yet bound to GATEBASE", mt[:8], ", ".join(pinned))


_logs = {}


def job_log(full, url):
    m = re.search(r"/actions/runs/(\d+)/job/(\d+)", url)
    if not m:
        raise NoAnswer("check has no job url: %s" % url)
    if m.group(2) not in _logs:
        r = subprocess.run([GH, "run", "view", m.group(1), "-R", full, "--log", "--job", m.group(2)], capture_output=True, text=True, timeout=300)
        if r.returncode or not r.stdout.strip():
            raise NoAnswer("job log unavailable (expired?) %s: %s" % (url, r.stderr.strip()[-150:]))
        _logs[m.group(2)] = ANSI.sub("", r.stdout)
    return _logs[m.group(2)]


_PENDING = [None]
UT_RES = {"ok": True, "FAIL": False, "ERROR": False, "FAILED": False}
LINE_TS = re.compile(r"\d{2}:\d{2}:\d{2}(?:\.\d+)?Z (.*)$")
GATE_CHECKS = (
    ("Done-test red before green", ".github/workflows/red-green.yml"),
    ("No stubs or switched-off tests", ".github/workflows/no-stubs.yml"),
    ("No comments in code", ".github/workflows/no-comments.yml"),
    ("Refactor commits leave tests alone", ".github/workflows/refactor-frozen.yml"),
    ("Gate files cover gate code", ".github/workflows/refactor-frozen.yml"),
)
GATEBASE_REQUIRED = (
    ".github/workflows/red-green.yml",
    ".github/workflows/no-stubs.yml",
    ".github/workflows/no-comments.yml",
    ".github/workflows/refactor-frozen.yml",
)


def _ut_name(mod_cls, meth):
    segs = mod_cls.split(".")
    if segs[-1] == meth:
        segs = segs[:-1]
    if segs[:3] == ["unittest", "loader", "_FailedTest"] or segs[-1:] == ["_FailedTest"]:
        segs = [meth, "_FailedTest"]
        return "::".join(segs)
    return "::".join(segs + [meth])


def _py_result(ln, pending):
    m = LINE_TS.search(ln)
    t = (m.group(1) if m else ln).strip()
    if not t:
        return None
    line = t[:120]
    if pending:
        m = re.search(r" \.\.\. (ok|FAIL|ERROR)\b", t)
        if m:
            return ("unittest", pending, UT_RES[m.group(1)], line)
    m = re.match(r"^(test\w*) \(([\w.]+)\)(?: \.\.\. (ok|FAIL|ERROR)\b.*|(?:\n)?)$", t)
    if m:
        if m.group(3):
            return ("unittest", _ut_name(m.group(2), m.group(1)), UT_RES[m.group(3)], line)
        _PENDING[0] = _ut_name(m.group(2), m.group(1))
        return "pending"
    m = re.match(r"^(FAIL|ERROR): (\w+) \(([\w.]+)\)\s*$", t)
    if m:
        return ("unittest", _ut_name(m.group(3), m.group(2)), False, line)
    if re.match(r"^FAILED \((failures|errors|skipped)=", t):
        return ("unittest-run", "unittest::summary", False, line)
    if re.match(r"^OK( \(.*\))?$", t):
        return ("unittest-run", "unittest::summary", True, line)
    m = re.match(r"^(?:\[gw\d+\] \[\s*\d+%\] )?(PASSED|FAILED|ERROR) (\S+::\S+)", t) or None
    if m:
        return ("pytest", m.group(2), m.group(1) == "PASSED", line)
    m = re.match(r"^(\S+::\S+) (PASSED|FAILED|ERROR)\b", t)
    if m:
        return ("pytest", m.group(1), m.group(2) == "PASSED", line)
    return None


def results(log):
    out = []
    binary = None
    pending = None
    ran = False
    for ln in log.splitlines():
        py = _py_result(ln, pending)
        pending = None
        if py == "pending":
            pending = _PENDING[0]
            continue
        if py:
            if py[0] == "unittest-run":
                ran = ran or py[2]
            out.append(py)
            continue
        r = re.search(r"Z\s+Running (unittests )?(\S+?)\.rs \(", ln)
        if r:
            binary = None if r.group(1) else os.path.basename(r.group(2))
            continue
        m = re.search(r"Z\s+(PASS|FAIL|SIGABRT|SIGSEGV|TIMEOUT|LEAK-FAIL)\s+\[\s*[\d.]+s\]\s+(?:\(\s*\d+/\d+\)\s+)?(\S+)\s+(\S+)\s*$", ln)
        if m:
            out.append(("nextest-it" if "::" in m.group(2) else "nextest-unit", m.group(2) + "::" + m.group(3), m.group(1) == "PASS", ln.split("Z ", 1)[1].strip()[:120]))
            continue
        m = re.search(r"Z (PASS|FAIL) (\S+)", ln)
        if m:
            out.append(("jest", m.group(2), m.group(1) == "PASS", ln.split("Z ", 1)[1][:120]))
            continue
        m = re.search(r"Z test (\S+) \.\.\. (ok|FAILED)\b", ln)
        if m:
            nm = m.group(1) if binary is None else binary + "::" + m.group(1)
            out.append(("cargo-unit" if binary is None else "cargo-it", nm, m.group(2) == "ok", ln.split("Z ", 1)[1][:120]))
    return out


def _norm(x):
    return x[2:] if x.startswith("./") else x


def same(a, b):
    a, b = _norm(a), _norm(b)
    if b.endswith(".py") and a.startswith(b + "::"):
        return True
    if re.fullmatch(r"test_\w+", b) and a.startswith(b + "::"):
        return True
    if a == b or a.endswith("::" + b) or b.endswith("::" + a):
        return True
    return ("/" in b and a.endswith("/" + b)) or ("/" in a and b.endswith("/" + a))


def rust_prefix(path):
    parts = _norm(path).split("/")
    if not parts[-1].endswith(".rs"):
        return None
    if len(parts) >= 2 and parts[-2] == "tests":
        return ("bin", parts[-1][:-3])
    if "src" in parts:
        mods = parts[len(parts) - 1 - parts[::-1].index("src") + 1:]
        mods[-1] = mods[-1][:-3]
        if mods[-1] in ("mod", "lib", "main"):
            mods = mods[:-1]
        return ("mod", "::".join(mods))
    return None


def py_hit(tf, name, kind):
    tf = _norm(tf)
    if kind == "pytest":
        return same(name.split("::")[0], tf)
    if kind != "unittest":
        return False
    want = tf[:-3].split("/")
    segs = name.split("::")
    for k in range(1, len(segs)):
        mod = segs[:k]
        if want[-len(mod):] == mod or mod[-len(want):] == want:
            return True
    return False


def test_hit(tf, name, kind=""):
    if _norm(tf).endswith(".py"):
        return py_hit(tf, name, kind)
    rp = rust_prefix(tf)
    if not rp:
        return same(name, tf)
    segs = name.split("::")
    if rp[0] == "bin":
        return (kind == "nextest-it" and len(segs) >= 3 and segs[1] == rp[1]) or (kind == "cargo-it" and len(segs) >= 2 and segs[0] == rp[1])
    want = [x for x in rp[1].split("::") if x] + ["tests"]
    if kind == "nextest-unit":
        segs = segs[1:]
    elif kind != "cargo-unit":
        return False
    return segs[:len(want)] == want and len(segs) > len(want)


def inline_rust_test(f):
    return bool(re.search(r"(^|/)src/.*\.rs$", f["filename"]) and re.search(r"(?m)^\+(?!\+\+).*(#\[(\w+::)?test\]|cfg\(test\)|mod tests)", f.get("patch") or ""))


def clean_glob(g):
    g = g.strip(" `")
    if g.endswith("."):
        g = g[:-1]
    return g.strip(" `")


def parse_issue(full, jobrepo, jobn, chunk):
    body = gh_json("repos/%s/issues/%s" % (F.repo_full(jobrepo), jobn)).get("body") or ""
    line = next((l for l in body.splitlines() if re.match(r"\s*- \[.\] %s\." % re.escape(chunk), l, re.I)), None)
    if not line:
        return None, body, {}
    f = {}
    for part in line.split("|")[1:]:
        k, _, v = part.strip().partition(":")
        f[k.strip().lower()] = v.strip()
    return line, body, f


def chunk_limits(full, n, jobrepo, jobn, ids):
    cm = gh_json("repos/%s/pulls/%s/commits?per_page=100" % (full, n), paginate=True)
    why = []
    for cid in ids:
        mx = int(re.sub(r"\D", "", parse_issue(full, jobrepo, jobn, cid)[2].get("max-lines", "")) or 800)
        shas = [c["sha"] for c in cm if re.match(r"%s( \w+)?:" % re.escape(cid), c["commit"]["message"], re.I)]
        n_l = sum(f["additions"] + f["deletions"] for s in shas for f in gh_json("repos/%s/commits/%s" % (full, s))["files"])
        if not shas:
            why.append("chunk %s: no commit titled '%s: ...'" % (cid, cid))
        elif n_l > mx:
            why.append("chunk %s: %d changed lines > max %d" % (cid, n_l, mx))
    return why


def recorded_receipt(job):
    path = os.environ.get('FACTORY_PUBLICATION_DB')
    if path is None:
        from runner_loop import store_path
        path = store_path(trigger.load_config())
    if not os.path.isabs(path):
        raise NoAnswer('publication receipt requires an absolute runner ledger path')
    with closing(sqlite3.connect(Path(path).as_uri() + '?mode=ro', uri=True)) as db:
        def record(key):
            row = db.execute('SELECT v FROM kv WHERE job=? AND k=?', (job, key)).fetchone()
            if row is None:
                raise NoAnswer('publication receipt missing from runner ledger')
            return row[0]

        db.execute('BEGIN')
        op = publication.load(record(publication.KEY))
        fire = op['fire']
        db.row_factory = sqlite3.Row
        row = db.execute("SELECT * FROM fires WHERE job=? AND id=? AND stage='build' AND status IN ('running','done')",
                         (job, fire['id'])).fetchone()
        if (row is None or not row['dispatch_key'] or not row['run_id'] or type(fire['id']) is not int
                or publication.owner(row) != fire):
            raise NoAnswer('publication receipt does not match its original build fire')
        return op, json.loads(record('receipt:' + fire['chunk']))


def publication_receipt(full, n, pr):
    ref = pr['head']['ref']
    expected = os.environ.get('GATE_PUBLICATION')
    if expected is None and not ref.startswith('factory/job-') and '<!-- factory-publication:' not in (pr.get('body') or ''):
        return None
    branch = re.fullmatch(r'factory/job-([0-9]+)-[0-9a-f]{32}', ref)
    if not branch:
        raise NoAnswer('publication receipt requires the recorded one-shot branch')
    job = branch[1]
    try:
        op, test = recorded_receipt(job)
        if (op['phase'] not in ('published', 'status_attempted', 'gated') or op['fire']['job'] != job
                or not re.fullmatch(r'\w+', op['fire']['chunk']) or not all(publication.oid(op[k]) for k in ('base', 'sha', 'tree'))
                or not all(type(op[k]) is int and op[k] > 0 for k in ('number', 'pr_id', 'actor_id'))
                or (expected is not None and json.loads(expected) != op)
                or op['repo'] != full or str(op['number']) != str(n)):
            raise NoAnswer('publication receipt has no matching journaled operation')
        if (type(pr['user']['id']) is not int or not publication.pr_matches(pr, op)
                or pr['base']['sha'] != op['base'] or pr['state'] != 'open' or pr.get('draft') is not False or pr.get('merged_at')
                or op['body'] != publish.handoff(op)):
            raise NoAnswer('publication receipt does not match the current PR')
        if (type(test['base']) is not int or not 0 < test['base'] < 126 or type(test['head']) is not int or test['head'] != 0
                or test['verdict'] != 'ok' or json.dumps(test, sort_keys=True) != json.dumps(op['test'], sort_keys=True)):
            raise NoAnswer('publication receipt does not confirm the recorded done-test')
    except (sqlite3.Error, OSError, ValueError, KeyError, TypeError, AttributeError) as e:
        raise NoAnswer('unreadable publication receipt in runner ledger') from e
    return op


def _list(x):
    return x if isinstance(x, list) else []


def open_claims(full, n, jobn):
    import ledger as L
    out, same = [], str(jobn) if jobn else None
    for p in _list(gh_json("repos/%s/pulls?state=open&per_page=100" % full, paginate=True)):
        num, ref = p.get("number"), (p.get("head") or {}).get("ref", "")
        if str(num) == str(n) or (same and re.fullmatch(r"chunk/%s-\w+" % same, ref)):
            continue
        fl = _list(gh_json("repos/%s/pulls/%s/files?per_page=100" % (full, num), paginate=True))
        out.append({"ref": "#%s" % num, "files": [f["filename"] for f in fl]})
    for i in _list(gh_json("repos/%s/issues?state=open&per_page=100" % full, paginate=True)):
        if i.get("pull_request") or str(i.get("number")) == same:
            continue
        globs = []
        for l in L.chunk_lines(i.get("body")):
            c = L.chunk(l)
            if c and re.match(r"\s*- \[ \]", l):
                globs += c["paths"]
        if globs:
            out.append({"ref": "#%s" % i["number"], "globs": globs})
    return out


def claims_line(ro, names, builder, others, verdict):
    if not ro:
        return True, "no roster"
    import roster as R
    confl = [(a, r, R.owner(ro, a, builder)) for a, refs in R.overlaps(ro, names, others).items() for r in refs]
    ok, lines = R.claims_check(confl, verdict)
    return ok, "; ".join(lines) or "no shared area with %d open PRs or jobs" % len(others)


def ledger_builders(full, jobrepo, jobn, ids, ref):
    import ledger as L
    if F.folder(F.repo_full(jobrepo)) != F.folder(full):
        return [], "PR body names %s#%s but branch is %s" % (jobrepo, jobn, ref)
    mj = re.fullmatch(r"factory/job-(\d+)", ref)
    if mj and mj.group(1) != str(jobn):
        return [], "PR body names %s#%s but branch is %s" % (jobrepo, jobn, ref)
    text = (gh_json("repos/%s/issues/%s" % (full, jobn)) or {}).get("body") or ""
    chunks = {}
    for ln in L.chunk_lines(text):
        c = L.chunk(ln)
        if c:
            chunks.setdefault(c["id"].lower(), c)
    out = []
    for i in ids:
        c = chunks.get(i.lower())
        b = ((c or {}).get("builder") or "").strip().lower()
        if not b:
            return [], "chunk %s has no builder under ## Chunks of #%s" % (i, jobn)
        out.append(b)
    return out, None


def gate(repo, n, expect_tip=None):
    full = F.repo_full(repo)
    pr = gh_json("repos/%s/pulls/%s" % (full, n))
    if not isinstance(pr, dict):
        raise NoAnswer("unreadable pull request")
    op = publication_receipt(full, n, pr)
    revision = op['base'] if op else None

    head = pr["head"]["sha"]
    s8 = head[:8]
    try:
        tip = base_tip(full, pr["base"]["ref"])
    except Exception:
        tip = None
    stop_hit, stop_why = roots_changed(full, (".github/**",), (pr["base"].get("sha"), tip), head)
    files = gh_json("repos/%s/pulls/%s/files?per_page=100" % (full, n), paginate=True)
    lines = sum(f["additions"] + f["deletions"] for f in files)
    pbody = pr.get("body") or ""
    res = {}

    def put(cid, ok, receipt, na=False):
        res[cid] = {"ok": bool(ok) and not na, "state": "N/A" if na else ("PASS" if ok else "FAIL"), "receipt": receipt, "sha": head}

    m = re.search(r"Job: ([\w./-]+)#(\d+), chunk (\w+)", pbody)
    mb = re.fullmatch(r"chunk/(\d+)-(\w+)", pr["head"]["ref"])
    jobrepo, jobn, chunk = (m.group(1), m.group(2), m.group(3)) if m else ((full, mb.group(1), mb.group(2)) if mb else (full, None, None))
    ids = (re.search(r"Job: [\w./-]+#\d+, chunk ([\w, ]+)", pbody) or [0, ""])[1].replace(" ", "").split(",") if m else []
    idconf = None
    if m and mb and (mb.group(1) != m.group(2) or mb.group(2).lower() != m.group(3).lower()):
        idconf = "PR body says %s#%s chunk %s but branch %s says issue %s chunk %s" % (m.group(1), m.group(2), m.group(3), pr["head"]["ref"], mb.group(1), mb.group(2))
    line, ibody, fld = (None, "", {})
    if jobn:
        line, ibody, fld = parse_issue(full, jobrepo, jobn, chunk)

    cs = head_checks(full, head)
    if not cs and not gh_json("repos/%s/commits/%s" % (full, head)):
        raise NoAnswer("cannot read checks")
    st = F.ci_state(cs)
    put("CI_GREEN", st == "GREEN", "%s: %d check-runs on %s, e.g. %s" % (st, len(cs), s8, cs[0]["url"] if cs else "none"))
    if expect_tip is not None:
        put("BASE_TIP", tip == expect_tip, "base tip %s, expected %s" % (str(tip)[:8], expect_tip[:8]))
    b6, b6r = b006_factory_tests(full, pr, tip)
    put("B006_FACTORY_TESTS", b6 is True, b6r, na=b6 is None)
    try:
        gc, gcr = gate_checks(full, pr, tip)
    except Exception as e:
        gc, gcr = False, "not passed, needs review: %s: %s" % (type(e).__name__, e)
    put("GATE_CHECKS", gc is True, gcr, na=gc is None)
    brepo = pr["base"].get("repo") or {}
    moldwright = brepo.get("id") == B006_REPO_ID or B006_REPO in (full, brepo.get("full_name"))
    touched = changed_gatefiles(full, (pr["base"].get("sha"), tip), head) if moldwright else []

    dt = fld.get("done-test")
    if op:
        put('DONE_TEST', True, 'done-test receipt: head exit 0 for chunk ' + op['fire']['chunk'])
        put('FAIL_BEFORE', True, 'fail-before receipt: base exit %d for chunk %s' % (op['test']['base'], op['fire']['chunk']))
    elif idconf:
        put("DONE_TEST", False, "chunk id mismatch: " + idconf)
    elif not dt:
        put("DONE_TEST", False, "no done-test in work order %s#%s chunk %s" % (jobrepo, jobn, chunk) if jobn else "chunk id not found (branch chunk/<issue>-<cN> or 'Job: <repo>#<n>, chunk <cN>')")
    else:
        seen = None
        for c in cs:
            if c["conclusion"] != "success":
                continue
            for k, name, ok, ln in results(job_log(full, c["url"])):
                if same(name, dt):
                    if not ok:
                        seen = (False, c["url"], ln)
                        break
                    seen = seen if seen and not seen[0] else (True, c["url"], ln)
            if seen and not seen[0]:
                break
        if seen and seen[0]:
            put("DONE_TEST", True, "%s | %s" % (seen[2], seen[1]))
        elif seen:
            put("DONE_TEST", False, "failed on head: %s | %s" % (seen[2], seen[1]))
        else:
            put("DONE_TEST", False, "'%s' not found as passed in any job log on %s" % (dt, s8))

    tfiles = [f["filename"] for f in files if f["status"] in ("added", "modified") and (re.search(TESTF, f["filename"]) or inline_rust_test(f))]
    commits = [c["sha"] for c in gh_json("repos/%s/pulls/%s/commits?per_page=100" % (full, n), paginate=True) if c["sha"] != head]
    if op:
        pass
    elif not tfiles:
        put("FAIL_BEFORE", False, "PR touches no test file: nothing that failed before")
    else:
        missing, rec, nolog = [], [], set()
        red = []
        for sha in commits:
            for c in head_checks(full, sha):
                if c["conclusion"] == "failure":
                    red.append((sha, c))
        for tf in tfiles:
            hit = None
            for sha, c in red:
                try:
                    older = results(job_log(full, c["url"]))
                except NoAnswer:
                    nolog.add(c["url"])
                    continue
                for k, name, ok, ln in older:
                    if not ok and test_hit(tf, name, k):
                        hit = "%s FAILED on %s | %s" % (ln, sha[:8], c["url"])
                        break
                if hit:
                    break
            (rec if hit else missing).append(hit or tf)
        put("FAIL_BEFORE", not missing, ("; ".join(rec)) if not missing else "no failing log on an older commit for: " + ", ".join(missing) + ("; %d older red check(s) had no readable log" % len(nolog) if nolog else ""))

    need, stop = {"LINUS"}, []
    builder = (fld.get("builder") or "").strip().lower() or None
    builders, unbound = ([builder] if builder else []), None
    if m and not mb:
        builders, unbound = ledger_builders(full, jobrepo, jobn, ids, pr['head']['ref'])
        builder = builders[0] if builders else None
    roster_err, ro = None, None
    try:
        ro = F.base_roster(full)
        if revision is not None and F.base_roster(full, revision) != ro:
            raise F.RosterError('target revision and repository review policy differ')
    except F.RosterError as e:
        roster_err = str(e)
    for f in files:
        fn = f["filename"]
        test_only = re.search(r"\.spec\.ts$|\.test\.[jt]sx?$|(^|/)tests?/|__tests__|\.md$", fn)
        for who, pat, why in F.RULES:
            if re.search(pat, fn, re.I) and not (test_only and who != "STOP"):
                if who == "STOP":
                    stop.append(fn)
                else:
                    need.add(who)
    if ro:
        import roster as R
        need = R.required(ro, [f["filename"] for f in files], builder)
    elif not roster_err and F.folder(full) != F.folder(F.home()):
        import roster as R
        need.add(R.GATE_SENSITIVE)
    if len(files) > 25 or lines > 1200:
        need.add("ADA")
    verdict, refused = {}, []
    for cm in sorted(gh_json("repos/%s/issues/%s/comments?per_page=100" % (full, n), paginate=True), key=lambda c: c["created_at"]):
        mm = authenticated_review(cm, head)
        if mm:
            if mm.group(3).lower() in builders and mm.group(4) == "ACCEPT":
                refused.append(mm.group(3).upper())
                continue
            verdict[mm.group(3).upper()] = (mm.group(4), cm["html_url"], (cm.get("body") or "")[mm.end():])
    if touched:
        need.add(GATEFILES_REVIEWER)
    bad = sorted(w for w in need if verdict.get(w, ("", ""))[0] != "ACCEPT")
    accepts = sorted(w for w, v in verdict.items() if v[0] == "ACCEPT")
    if not moldwright:
        put("GATEFILES_TOUCHED", False, "not moldwright", na=True)
    elif not touched:
        put("GATEFILES_TOUCHED", True, "no gate file changed vs merge base(s) of %s" % ", ".join(str(x)[:8] for x in (pr["base"].get("sha"), tip)))
    else:
        put("GATEFILES_TOUCHED", GATEFILES_REVIEWER in accepts and len(accepts) >= 2,
            "%d gate file(s) changed, e.g. %s: need %s plus a second non-builder ACCEPT @%s (have: %s)" % (
                len(touched), ", ".join(touched[:3]), GATEFILES_REVIEWER, s8, ", ".join(accepts) or "none"))
    if roster_err:
        put("REVIEWS", False, "roster unreadable, failing closed: " + roster_err)
    elif unbound:
        put("REVIEWS", False, "builder not bound: " + unbound)
    elif stop or stop_hit:
        put("REVIEWS", False, "STOP: .github or GitHub settings touched (the factory never lands it; the team lands it through the gate: LINUS + BRUCE (+ JEZ) ACCEPT on the head, green CI, GROVE go, JUNIO merges): %s%s" % (stop_why if stop_hit else "file list", "; e.g. " + ", ".join(stop[:3]) if stop else ""))
    else:
      put("REVIEWS", not bad, ("%s ACCEPT @%s | %s" % (", ".join(sorted(need)), s8, " ".join(verdict[w][1] for w in sorted(need)))) if not bad else
        "need ACCEPT @%s from: %s (have: %s)%s" % (s8, ", ".join(bad), ", ".join("%s %s" % (k, v[0]) for k, v in verdict.items()) or "none on this head",
                                                    "; ACCEPT by builder %s refused" % ", ".join(sorted(set(refused))) if refused else ""))

    names = [f["filename"] for f in files]
    try:
        others = open_claims(full, n, jobn) if ro and not roster_err else []
    except NoAnswer as e:
        others, roster_err = [], str(e)
    if roster_err:
        put("CLAIMS", False, "cannot list open work, failing closed: " + roster_err)
    else:
        put("CLAIMS", *claims_line(ro, names, builder, others, verdict))

    mx = int(re.sub(r"\D", "", fld.get("max-lines", "")) or 800)
    wf = [f["filename"] for f in files if re.search(F.WF, f["filename"])]
    globs = []
    in_lim = False
    for l in ibody.splitlines():
        if l.startswith("## "):
            in_lim = l.strip() == "## Limits"
        if in_lim and "do not touch:" in l.lower():
            globs += [clean_glob(g) for g in re.split(r"do not touch:", l, flags=re.I)[1].split(",") if clean_glob(g)]
    dnt = [f["filename"] for f in files if any(fnmatch.fnmatch(f["filename"], g) for g in globs)]
    why = []
    if len(ids) > 1:
        why += chunk_limits(full, n, jobrepo, jobn, ids)
    elif lines > mx:
        why.append("%d changed lines > max %d" % (lines, mx))
    if wf or stop_hit:
        why.append("workflow files: " + (", ".join(wf[:3]) or stop_why))
    if dnt:
        why.append("do-not-touch: " + ", ".join(dnt[:3]))
    put("LIMITS", not why, "; ".join(why) or "%d lines <= %d, %d files, no workflow file, %d do-not-touch globs" % (lines, mx, len(files), len(globs)))

    miss = F.has_heads(pbody, F.PR_HEADS)
    put("HANDOFF", not miss, "missing sections: " + ", ".join(miss) if miss else "all %d PR_HEADS sections present in PR body" % len(F.PR_HEADS))

    failed = [k for k, v in res.items() if v["state"] == "FAIL"]
    LAST.update(full=full, head=head)
    head_line = "GATE %s %s#%s @%s%s | gate %s" % ("FAIL" if failed else "PASS", F.short(full), n, s8, (": " + ", ".join(failed)) if failed else "", gate_sha())
    print(head_line)
    for k, v in res.items():
        print("%s %s %s" % (k, v["state"], v["receipt"]))
    os.makedirs(F.STATE + "/gate", exist_ok=True)
    json.dump({"repo": full, "pr": int(n), "head": head, "base": pr.get("base", {}).get("sha"), "base_tip": tip, "verdict": "FAIL" if failed else "PASS", "checks": res},
              open(F.STATE + "/gate/%s-%s-%s.json" % (F.folder(full), n, head), "w"), indent=1)
    return 3 if failed else 0


def _local_sha():
    d = os.path.dirname(os.path.abspath(__file__))
    try:
        sha = subprocess.run(["git", "-C", d, "rev-parse", "--verify", "HEAD^{commit}"], capture_output=True, text=True, timeout=30)
        dirty = subprocess.run(["git", "-C", d, "status", "--porcelain", "--", "."], capture_output=True, text=True, timeout=30)
    except (OSError, subprocess.TimeoutExpired):
        return None
    v = sha.stdout.strip()
    return v if not sha.returncode and not dirty.returncode and not dirty.stdout.strip() and SHA40.fullmatch(v) else None


def gate_sha():
    v = os.environ.get("GATE_SHA") or ""
    if v:
        return v if SHA40.fullmatch(v) else "UNVERIFIED (GATE_SHA is not a 40-hex sha)"
    return _local_sha() or "UNVERIFIED"


def _post(full, sha, state, context, desc):
    r = subprocess.run([GH, "api", "repos/%s/statuses/%s" % (full, sha), "-f", "state=" + state, "-f", "context=" + context, "-f", "description=" + desc],
                       capture_output=True, text=True, timeout=60)
    if r.returncode:
        raise NoAnswer((r.stderr or r.stdout).strip()[-200:])


def post_status(code, post=_post):
    if code not in (0, 3) or "head" not in LAST:
        return
    try:
        post(LAST["full"], LAST["head"], "success" if code == 0 else "failure", "factory/review", "gate %s @%s" % ("PASS" if code == 0 else "FAIL", LAST["head"][:8]))
    except Exception as e:
        print("status not posted: %s" % e, file=sys.stderr)


NOTE_MAX = 60000


def review(a):
    if len(a) < 3 or a[2] not in ("ACCEPT", "REJECT") or "--as" not in a or "--note" not in a:
        print("usage: review <repo> <PR> ACCEPT|REJECT --as <NAME> --note '<text>' --sha <full head commit you read>")
        return 2
    full, n = F.repo_full(a[0]), a[1].lstrip("#")
    name = a[a.index("--as") + 1].upper()
    note = a[a.index("--note") + 1][:NOTE_MAX]
    if not re.fullmatch(r"[A-Z][A-Z0-9_-]*", name):
        print("--as must be a name like LINUS, BRUCE")
        return 2
    if "--sha" not in a:
        print("--sha must name the full head commit you reviewed")
        return 2
    read = (a[a.index("--sha") + 1:] or [""])[0].lower()
    if not re.fullmatch(r"[0-9a-f]{40}", read):
        print("--sha must be the 40 hex characters of the head commit you read")
        return 2
    pr = gh_json("repos/%s/pulls/%s" % (full, n))
    if not isinstance(pr, dict):
        raise NoAnswer("unreadable pull request")
    if read != pr["head"]["sha"]:
        print("REFUSED: PR head is now %s, you read %s. Read the new head and review again. Nothing posted." % (pr["head"]["sha"][:8], read[:8]))
        return 2
    if not reviewer_identity(gh_json('user'), name):
        print("REFUSED: the authenticated account is not the assigned reviewer. Nothing posted.")
        return 2
    body = "Review %s @%s: %s %s @%s: %s" % (a[2], read, name, a[2], read, note)
    r = subprocess.run([GH, "pr", "comment", n, "-R", full, "--body", body], capture_output=True, text=True)
    if r.returncode:
        print("review not posted: " + (r.stderr or r.stdout)[-200:])
        return 1
    print("POSTED " + body[:160] + " | " + r.stdout.strip())
    return 0


if __name__ == "__main__":
    cmd = os.environ.get("GATE_CMD", "gate")
    a = sys.argv[1:]
    try:
        if cmd == "review":
            sys.exit(review(a))
        if len(a) < 2:
            print("usage: gate <repo> <PR>")
            sys.exit(2)
        code = gate(a[0], a[1].lstrip("#"), a[a.index("--base-tip") + 1] if "--base-tip" in a[2:-1] else None)
        if os.environ.get("GATE_POST_STATUS") == "1":
            post_status(code)
        sys.exit(code)
    except NoAnswer as e:
        print("GATE UNKNOWN: could not answer: %s" % e)
        sys.exit(1)
    except SystemExit:
        raise
    except Exception as e:
        print("GATE UNKNOWN: could not answer: %r" % e)
        sys.exit(1)
