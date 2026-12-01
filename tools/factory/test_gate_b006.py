import ast, contextlib, copy, io, json, os, re, sys, tempfile, unittest, zipfile
from unittest import mock
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import fakegh
import gate as G
import review_fixture as RF

H = "ea5a0cba" + "1" * 32
B = "00653977" + "2" * 32
T = "d18f40ae" + "4" * 32
MB = "9d710ac6" + "3" * 32
MT = "c59ce7be" + "5" * 32
SUITE, RUN, CHECK = 126166821543, 46649533337, 142649674414
BLOB, ROUTE = "1ae611b76bcf6e43d15fc9d7f79c473df8eda352", "7" * 40
ROUTE_YML = ".github/workflows/route.yml"
PR = {"head": {"sha": H, "repo": {"full_name": G.B006_REPO}}, "base": {"sha": B, "ref": "dev", "repo": {"id": G.B006_REPO_ID, "full_name": G.B006_REPO}}}

FAKE_GH = r'''#!/usr/bin/env python3
import json, os, re, sys, urllib.error, urllib.request
a = sys.argv[2:]
jq = a[a.index("--jq") + 1] if "--jq" in a else None
url, out = os.environ["FAKEGH_URL"] + "/" + a[-1], []
while url:
    try:
        r = urllib.request.urlopen(url)
    except urllib.error.HTTPError as e:
        sys.stderr.write(e.read().decode())
        sys.exit(1)
    raw = r.read()
    try:
        page = json.loads(raw)
    except ValueError:
        sys.stdout.buffer.write(raw)
        sys.exit(0)
    nxt = re.search(r'<([^>]+)>; rel="next"', r.headers.get("Link") or "")
    url = nxt.group(1) if "--paginate" in a and nxt else None
    if jq is None or jq == ".":
        vals = [page]
    elif jq == ".[]":
        vals = page
    else:
        vals = page[re.fullmatch(r"\.(\w+)\[\]", jq).group(1)]
    out += [json.dumps(v, separators=(",", ":")) for v in vals]
print("\n".join(out))
'''


def check(**kw):
    c = {"id": CHECK, "name": G.B006_CHECK, "status": "completed", "conclusion": "success", "head_sha": H,
         "html_url": "https://github.com/x/actions/runs/%d/job/%d" % (RUN, CHECK), "app": {"slug": "github-actions"}, "check_suite": {"id": SUITE}}
    c.update(kw)
    return c


def logs(gatebase=T, others="", second=MT):
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w") as z:
        z.writestr("0_Factory tools tests.txt", others + "2026-12-01T13:45:00.1Z GATEBASE %s\n" % gatebase)
        z.writestr("Factory tools tests/3_Gate base.txt", "2026-12-01T13:45:00.1Z ##[group]Run set -euo pipefail\n"
                   "2026-12-01T13:45:00.2Z echo \"GATEBASE $BASE\"\n2026-12-01T13:45:00.3Z GATEBASE %s\n"
                   "2026-12-01T13:45:00.4Z GATEBASE %s\n" % (gatebase, second))
        z.writestr("Factory tools tests/6_Unit tests.txt", others)
    return buf.getvalue()


def steps(*names):
    return [{"number": i + 1, "name": n, "status": "completed", "conclusion": "success"} for i, n in enumerate(names)]


STEPS = ("Set up job", "Run actions/checkout@11d5960a", "Gate base", "Run actions/setup-python@a26af69b", "Lint", "Unit tests")


def ls(name, sha, kind="dir"):
    return [{"name": "other", "type": "dir", "sha": "f" * 40}, {"name": name, "type": kind, "sha": sha}]


def world(changed=("tools/factory/**",)):
    run = {"id": RUN, "check_suite_id": SUITE, "path": G.B006_WORKFLOW, "head_sha": H, "repository": {"id": G.B006_REPO_ID}}
    c = {(ROUTE_YML, H): {"type": "file", "sha": ROUTE}, (ROUTE_YML, MT): {"type": "file", "sha": ROUTE}}
    for ref in (MB, MT, H):
        def sha(root, same):
            return ("a" if ref != H and root in changed else same) * 40
        c[("tools", ref)] = ls("factory", sha("tools/factory/**", "b"))
        c[("deploy", ref)] = ls("vps", sha("deploy/vps/**", "d"))
        c[(G.B006_WORKFLOW, ref)] = {"type": "file", "sha": sha(G.B006_WORKFLOW, "e") if G.B006_WORKFLOW in changed and ref != H else BLOB}
    job = {"id": CHECK, "head_sha": H, "name": G.B006_CHECK, "steps": steps(*STEPS)}
    return {"checks": {H: {"total_count": 1, "check_runs": [check()]}}, "diffs": {(B, H): {"merge_base_commit": {"sha": MB}}, (T, H): {"merge_base_commit": {"sha": MT}}},
            "runs": {SUITE: {"total_count": 1, "workflow_runs": [run]}}, "contents": c,
            "paths": {"actions/runs/%d/jobs" % RUN: {"total_count": 1, "jobs": [job]}, "actions/runs/%d/logs" % RUN: logs()}}


class B006(unittest.TestCase):
    def setUp(self):
        td = tempfile.TemporaryDirectory()
        self.addCleanup(td.cleanup)
        self.gh = os.path.join(td.name, "gh")
        with open(self.gh, "w") as f:
            f.write(FAKE_GH)
        os.chmod(self.gh, 0o755)
        self.w = world()

    def run_gate(self, w=None, pr=PR, t=T, errors=None, full=G.B006_REPO):
        f = fakegh.Fake(errors=errors, **(w or self.w))
        f.start()
        self.addCleanup(f.stop)
        with mock.patch.object(G, "GH", self.gh), mock.patch.dict(os.environ, {"FAKEGH_URL": f.url}):
            res = G.b006_factory_tests(full, pr, t)
        self.fake = f
        return res

    def assertNotPassed(self, res, why=""):
        self.assertFalse(res[0], res[1])
        self.assertTrue(res[1].startswith("not passed, needs review: "), res[1])
        self.assertIn(why, res[1])

    def no_rows(self, **kw):
        w = world(**kw)
        del w["checks"][H]
        return w

    def test_pass_trusted(self):
        ok, receipt = self.run_gate()
        self.assertTrue(ok, receipt)
        self.assertEqual(receipt, "Factory tools tests success on ea5a0cba: 1 row(s), github-actions, job-bound run(s) %d on GATEBASE d18f40ae; "
                         "unchanged vs merge base c59ce7be: %s 1ae611b7, %s 77777777" % (RUN, G.B006_WORKFLOW, ROUTE_YML))
        q = next(q for (_, p, _, _), q in zip(self.fake.calls, self.fake.queries) if p.endswith("/check-runs"))
        self.assertEqual((q["check_name"], q["filter"]), (["Factory tools tests"], ["latest"]))
        self.assertTrue(all(p.startswith("/repos/special-place-ai-heaven/moldwright/") for _, p, _, _ in self.fake.calls), self.fake.calls)

    def test_each_row_and_run_rule_fails_closed(self):
        J, L = "actions/runs/%d/jobs" % RUN, "actions/runs/%d/logs" % RUN
        cases = (
            ("head ea5a0cba", lambda w: w["checks"].__setitem__(H, {"total_count": 1, "check_runs": [check(head_sha=B)]}), "head 00653977"),
            ("status", lambda w: w["checks"].__setitem__(H, {"total_count": 1, "check_runs": [check(status="in_progress")]}), "status in_progress"),
            ("name", lambda w: w["checks"].__setitem__(H, {"total_count": 1, "check_runs": [check(name="Factory tools tests (x)")]}), "name Factory tools tests (x)"),
            ("no rows", lambda w: w["checks"].__setitem__(H, {"total_count": 0, "check_runs": []}), "0 of 0"),
            ("capped", lambda w: w["checks"][H].__setitem__("total_count", 2), "1 of 2"),
            ("two runs", lambda w: w["runs"][SUITE].update(total_count=2, workflow_runs=w["runs"][SUITE]["workflow_runs"] * 2), "need exactly 1"),
            ("suite", lambda w: w["runs"][SUITE]["workflow_runs"][0].__setitem__("check_suite_id", SUITE + 1), "suite %d" % (SUITE + 1)),
            ("run head", lambda w: w["runs"][SUITE]["workflow_runs"][0].__setitem__("head_sha", B), "head " + B),
            ("pin type", lambda w: w["contents"].__setitem__((ROUTE_YML, MT), {"type": "dir", "sha": ROUTE}), "not a file with a blob sha"),
            ("first GATEBASE", lambda w: w["paths"].__setitem__(L, logs(gatebase=MT, second=T)), "not the base tip"),
            ("jobs", lambda w: w["paths"][J].__setitem__("jobs", []), "is not a job of run"),
        )
        for label, edit, why in cases:
            w = world()
            edit(w)
            with self.subTest(label):
                self.assertNotPassed(self.run_gate(w), why)

    def test_unbound_skips_only_the_gatebase_binding(self):
        w = world()
        w["paths"]["actions/runs/%d/logs" % RUN] = logs(gatebase=MT, second=MT)
        f = fakegh.Fake(**w)
        f.start()
        self.addCleanup(f.stop)
        with mock.patch.object(G, "GH", self.gh), mock.patch.dict(os.environ, {"FAKEGH_URL": f.url}):
            bound = G.trusted_check(H, T, "dev", G.B006_CHECK, G.B006_WORKFLOW, G.B006_PINS)
            unbound = G.trusted_check(H, T, "dev", G.B006_CHECK, G.B006_WORKFLOW, G.B006_PINS, bound=False)
        self.assertNotPassed(bound, "not the base tip")
        self.assertTrue(unbound[0], unbound[1])
        self.assertIn("not yet bound to GATEBASE", unbound[1])

    def test_impostor_app(self):
        self.w["checks"][H]["check_runs"] = [check(app={"slug": "some-app"})]
        self.assertNotPassed(self.run_gate())

    def test_other_workflow_path(self):
        self.w["runs"][SUITE]["workflow_runs"][0]["path"] = ".github/workflows/evil.yml"
        self.assertNotPassed(self.run_gate())

    def test_edited_workflow_vs_tip_merge_base(self):
        for path, key in ((G.B006_WORKFLOW, (G.B006_WORKFLOW, H)), (ROUTE_YML, (ROUTE_YML, H))):
            w = world()
            w["contents"][key] = {"type": "file", "sha": "9" * 40}
            self.assertNotPassed(self.run_gate(w), path)
        w = world()
        w["contents"][(G.B006_WORKFLOW, B)] = {"type": "file", "sha": "8" * 40}
        ok, receipt = self.run_gate(w)
        self.assertTrue(ok, receipt)

    def test_fork_skipped_fails(self):
        pr = copy.deepcopy(PR)
        pr["head"]["repo"]["full_name"] = "someone/fork"
        self.w["checks"][H]["check_runs"] = [check(conclusion="skipped")]
        self.assertNotPassed(self.run_gate(pr=pr), "conclusion skipped")

    def test_stale_base_vs_tip(self):
        self.assertEqual(self.run_gate(self.no_rows(changed=()))[0], None)
        for mb in (MT, MB):
            w = self.no_rows(changed=())
            w["contents"][("tools", mb)] = ls("factory", "a" * 40)
            self.assertNotPassed(self.run_gate(w), "check-runs")

    def test_root_absent_both_sides(self):
        w = self.no_rows(changed=())
        for ref in (MB, MT, H):
            w["contents"][("deploy", ref)] = [{"name": "other", "type": "dir", "sha": "f" * 40}]
        self.assertNotPassed(self.run_gate(w))

    def test_scope_root_not_dir(self):
        w = self.no_rows(changed=())
        for ref in (MB, MT, H):
            w["contents"][("tools", ref)] = ls("factory", "b" * 40, kind="symlink")
        self.assertNotPassed(self.run_gate(w))
        for root in ("tools/*/**", "tools/fa?tory/**", "deploy/{vps}/**"):
            with self.assertRaises(G.InScope):
                G._root_obj("o/r", root, H)

    def test_repo_pinned_by_id(self):
        pr = copy.deepcopy(PR)
        pr["base"]["repo"].update(id=1, full_name="someone/other")
        self.assertEqual(self.run_gate(pr=pr, full="someone/other"), (None, "not moldwright"))
        self.assertEqual(self.fake.calls, [])
        self.assertNotPassed(self.run_gate(pr=pr), "has id 1")
        pr["base"]["repo"]["full_name"] = G.B006_REPO
        self.assertNotPassed(self.run_gate(pr=pr, full="someone/other"), "has id 1")
        pr = copy.deepcopy(PR)
        pr["base"]["repo"]["full_name"] = "special-place-ai-heaven/renamed"
        self.assertNotPassed(self.run_gate(self.no_rows(), pr=pr))
        self.w["runs"][SUITE]["workflow_runs"][0]["repository"]["id"] = 1
        self.assertNotPassed(self.run_gate(), "repo id 1")

    def test_shas_must_be_40_hex(self):
        for h, b, t in ((H, None, T), ("feature", B, T), (H, "dev", T), (H, B, None), (H, B, "dev")):
            pr = copy.deepcopy(PR)
            pr["head"]["sha"], pr["base"]["sha"] = h, b
            self.assertNotPassed(self.run_gate(pr=pr, t=t), "not a 40-hex sha")

    def test_check_run_not_a_job(self):
        for job in ({"id": CHECK + 1, "head_sha": H}, {"id": CHECK, "head_sha": B}):
            w = world()
            w["paths"]["actions/runs/%d/jobs" % RUN]["jobs"] = [dict(w["paths"]["actions/runs/%d/jobs" % RUN]["jobs"][0], **job)]
            self.assertNotPassed(self.run_gate(w), "is not a job of run")

    def test_gatebase_from_gate_base_step_only(self):
        w = world()
        w["paths"]["actions/runs/%d/logs" % RUN] = logs(gatebase=MT, others="2026-12-01T13:46:00.1Z GATEBASE %s\n" % T)
        self.assertNotPassed(self.run_gate(w), "not the base tip")
        w = world()
        job = w["paths"]["actions/runs/%d/jobs" % RUN]["jobs"][0]
        job["steps"] = steps("Set up job", "Lint", "Gate base", "Unit tests")
        self.assertNotPassed(self.run_gate(w), "before 'Gate base'")
        for guard, ok in ((G.HOSTED_GUARD, True), ("Runner is self-hosted", False)):
            w = world()
            w["paths"]["actions/runs/%d/jobs" % RUN]["jobs"][0]["steps"] = steps("Set up job", guard, "Gate base", "Lint", "Unit tests")
            res = self.run_gate(w)
            if ok:
                self.assertTrue(res[0], res[1])
            else:
                self.assertNotPassed(res, "before 'Gate base'")
        w = world()
        w["paths"]["actions/runs/%d/jobs" % RUN]["jobs"][0]["steps"][2]["conclusion"] = "failure"
        self.assertNotPassed(self.run_gate(w), "no successful 'Gate base'")

    def test_head_checks_default_keys(self):
        f = fakegh.Fake(**self.w)
        f.start()
        self.addCleanup(f.stop)
        with mock.patch.object(G, "GH", self.gh), mock.patch.dict(os.environ, {"FAKEGH_URL": f.url}):
            rows = G.head_checks("o/r", H)
        self.assertEqual(rows, [{"name": G.B006_CHECK, "status": "completed", "conclusion": "success", "id": CHECK,
                                 "url": "https://github.com/x/actions/runs/%d/job/%d" % (RUN, CHECK), "app_slug": "github-actions",
                                 "check_suite_id": SUITE, "head_sha": H}])
        self.assertEqual((f.calls[0][1], f.queries[0]), ("/repos/o/r/commits/%s/check-runs" % H, {"per_page": ["100"]}))

    def test_roots_match_workflow_paths(self):
        with open(os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "..", ".github", "workflows", "factory-tools.yml")) as f:
            wf = f.read()
        m = re.search(r"^  pull_request:\n(?:    .*\n)*?    paths: (\[.*\])$", wf, re.M)
        self.assertIsNotNone(m, "on.pull_request.paths not found in factory-tools.yml")
        paths = ast.literal_eval(m.group(1))
        self.assertEqual(tuple(paths), G.B006_ROOTS)
        for p in paths:
            self.assertRegex(p, r"^[\w./-]+(/\*\*)?$")
            self.assertNotRegex(p.removesuffix("/**"), r"[*?\[\]{}!]")


def run_full_gate(answers, expect_tip=None, base_repo=None):
    def fake(path, paginate=False, jq=".[]"):
        p = path.split("?")[0]
        if p.endswith("/pulls/5"):
            return {"head": {"sha": H, "ref": "feature"}, "base": {"ref": "dev", "sha": B, "repo": base_repo or {"id": 7, "full_name": "special-place-ai-heaven/rerun"}}, "body": ""}
        for k, v in answers.items():
            if k in path:
                if isinstance(v, Exception):
                    raise v
                return v
        return [] if paginate else {"sha": H}

    out = io.StringIO()
    with RF.assignments(), tempfile.TemporaryDirectory() as td, mock.patch.object(G, "gh_json", fake), \
            mock.patch.object(G.F, "STATE", td), mock.patch.object(G.F, "base_roster", lambda *a: None), contextlib.redirect_stdout(out):
        code = G.gate("special-place-ai-heaven/rerun", "5", expect_tip)
        with open(os.path.join(td, "gate", os.listdir(os.path.join(td, "gate"))[0])) as f:
            rec = json.load(f)
    return code, out.getvalue().splitlines(), rec


class GateWiring(unittest.TestCase):
    TREE = {"/git/ref/heads/dev": {"object": {"type": "commit", "sha": T}}, "/compare/": {"merge_base_commit": {"sha": MB}},
            "/contents/?ref=" + MB: ls(".github", "a" * 40), "/contents/?ref=" + H: ls(".github", "a" * 40)}

    def test_na_never_pass(self):
        code, lines, rec = run_full_gate(self.TREE)
        self.assertEqual(code, 3)
        self.assertIn("B006_FACTORY_TESTS N/A not moldwright", lines)
        self.assertIn("GATE_CHECKS N/A not moldwright", lines)
        self.assertNotIn("B006_FACTORY_TESTS", next(l for l in lines if l.startswith("GATE ")))
        self.assertEqual((rec["checks"]["B006_FACTORY_TESTS"]["state"], rec["checks"]["B006_FACTORY_TESTS"]["ok"], rec["base_tip"]), ("N/A", False, T))
        self.assertFalse(next(l for l in lines if l.startswith("REVIEWS ")).startswith("REVIEWS FAIL STOP"))

    def test_base_tip_must_match_merge_dev(self):
        code, lines, _ = run_full_gate(self.TREE, expect_tip=MT)
        self.assertEqual(code, 3)
        self.assertIn("BASE_TIP FAIL base tip d18f40ae, expected c59ce7be", lines)
        self.assertIn("BASE_TIP", next(l for l in lines if l.startswith("GATE ")))
        code, lines, _ = run_full_gate(self.TREE, expect_tip=T)
        self.assertIn("BASE_TIP PASS base tip d18f40ae, expected d18f40ae", lines)

    def test_gatefiles_touched_needs_bruce_and_a_second_accept(self):
        with mock.patch.object(G, "changed_gatefiles", lambda *a, **k: ["tools/factory/gate.py"]):
            code, lines, _ = run_full_gate(self.TREE, base_repo={"id": G.B006_REPO_ID, "full_name": G.B006_REPO})
        self.assertEqual(code, 3)
        self.assertIn("GATEFILES_TOUCHED FAIL 1 gate file(s) changed, e.g. tools/factory/gate.py: need BRUCE plus a second non-builder ACCEPT @ea5a0cba (have: none)", lines)
        self.assertIn("BRUCE", next(l for l in lines if l.startswith("REVIEWS ")))
        moldwright = {"id": G.B006_REPO_ID, "full_name": G.B006_REPO}
        for roles, ok in ((["BRUCE"], False), (["LINUS", "MARGARET"], False), (["BRUCE", "LINUS"], True)):
            tree = dict(self.TREE, **{"/issues/5/comments": [RF.comment(r, H, i) for i, r in enumerate(roles)]})
            with mock.patch.object(G, "changed_gatefiles", lambda *a, **k: ["tools/factory/gate.py"]):
                _, lines, _ = run_full_gate(tree, base_repo=moldwright)
            got = next(l for l in lines if l.startswith("GATEFILES_TOUCHED "))
            self.assertTrue(got.startswith("GATEFILES_TOUCHED PASS" if ok else "GATEFILES_TOUCHED FAIL"), got)
            self.assertTrue(got.endswith("(have: %s)" % ", ".join(sorted(roles))), got)
        with mock.patch.object(G, "_local_sha", lambda: None), mock.patch.dict(os.environ, {"GATE_SHA": ""}):
            code, lines, _ = run_full_gate(self.TREE)
        self.assertIn("GATEFILES_TOUCHED N/A not moldwright", lines)
        self.assertTrue(next(l for l in lines if l.startswith("GATE ")).endswith("| gate UNVERIFIED"))
        for env, local, want in ((T, None, T), ("dev", MT, "UNVERIFIED (GATE_SHA is not a 40-hex sha)"), ("", MT, MT)):
            with mock.patch.object(G, "_local_sha", lambda: local), mock.patch.dict(os.environ, {"GATE_SHA": env}):
                code, lines, _ = run_full_gate(self.TREE)
            self.assertTrue(next(l for l in lines if l.startswith("GATE ")).endswith("| gate " + want), lines[0])

    def test_stop_by_github_tree_not_file_list(self):
        for change in ({"/contents/?ref=" + H: ls(".github", "c" * 40)}, {"/contents/?ref=" + H: G.NoAnswer("HTTP 502")},
                       {"/contents/?ref=" + H: ls("src", "c" * 40)}):
            code, lines, _ = run_full_gate(dict(self.TREE, **change))
            self.assertEqual(code, 3)
            self.assertTrue(next(l for l in lines if l.startswith("REVIEWS ")).startswith("REVIEWS FAIL STOP: .github"), lines)
            self.assertIn("workflow files: ", next(l for l in lines if l.startswith("LIMITS ")))



GB_WF = "jobs:\n  route:\n    uses: ./.github/workflows/route.yml\n  check:\n    name: %s\n    steps:\n      - uses: actions/checkout@x\n%s      - run: true\n"


class GateChecks(unittest.TestCase):
    PR = PR

    def run_checks(self, texts, trusted=(True, "trusted"), required=None):
        def text(repo, path, ref):
            v = texts[path]
            if isinstance(v, Exception):
                raise v
            return v
        calls = []
        def tc(h, t, ref, name, wf, pins, bound=True):
            calls.append((name, bound))
            return trusted
        with mock.patch.object(G, "_file_text", text), mock.patch.object(G, "trusted_check", tc), \
                mock.patch.object(G, "GATEBASE_REQUIRED", G.GATEBASE_REQUIRED if required is None else required):
            return G.gate_checks(G.B006_REPO, self.PR, T), calls

    def wfs(self, step):
        out = {}
        for name, wf in G.GATE_CHECKS:
            out[wf] = out.get(wf, "jobs:\n") + (GB_WF % (name, step)).split("jobs:\n", 1)[1]
        return out

    def test_bound_when_listed_and_stepped(self):
        (ok, why), calls = self.run_checks(self.wfs("      - name: Gate base\n"))
        self.assertIs(ok, True)
        self.assertEqual(calls, [(n, True) for n, _ in G.GATE_CHECKS])
        self.assertEqual(why.count(" BOUND PASS "), len(G.GATE_CHECKS))

    def test_listed_without_gate_base_fails_and_unbound_is_still_required(self):
        (ok, why), calls = self.run_checks(self.wfs(""))
        self.assertIs(ok, False)
        self.assertEqual(calls, [])
        self.assertIn("Done-test red before green FAIL .github/workflows/red-green.yml is in GATEBASE_REQUIRED", why)
        (ok, why), calls = self.run_checks(self.wfs(""), required=(), trusted=(False, "not passed, needs review: 0 of 0"))
        self.assertIs(ok, False)
        self.assertEqual(calls, [(n, False) for n, _ in G.GATE_CHECKS])
        self.assertIn("No stubs or switched-off tests UNBOUND-REQUIRED FAIL not passed", why)
        (ok, why), _ = self.run_checks(self.wfs(""), required=())
        self.assertIs(ok, True)
        self.assertNotIn("N/A", why)
        (ok, why), _ = self.run_checks(dict(self.wfs("      - name: Gate base\n"), **{".github/workflows/red-green.yml": G.NoAnswer("HTTP 502")}))
        self.assertIs(ok, False)
        other = GB_WF % ("Refactor commits leave tests alone", "      - name: Gate base\n")
        self.assertFalse(G.gate_based(other, "Gate files cover gate code"))
        self.assertTrue(G.gate_based(other, "Refactor commits leave tests alone"))
        pr = copy.deepcopy(PR)
        pr["base"]["repo"].update(id=1, full_name="someone/other")
        self.assertEqual(G.gate_checks("someone/other", pr, T), (None, "not moldwright"))


class ChangedGatefiles(unittest.TestCase):
    FILES = ("tools/factory/gate.py", "tools/factory/ledger.py", "scripts/no-stubs/check.py")

    def run_changed(self, edit=lambda a: None):
        a = {"/compare/": {"merge_base_commit": {"sha": MB}}}
        for ref in (MB, H):
            a["/contents/tools?ref=" + ref] = ls("factory", ref[:1] * 40)
            a["/contents/scripts?ref=" + ref] = ls("no-stubs", "c" * 40)
            a["/contents/scripts?ref=" + ref].append({"name": "strip-comments", "type": "dir", "sha": "d" * 40})
            a["/contents/.github?ref=" + ref] = ls("workflows", "6" * 40)
        a["/git/trees/" + MB[:1] * 40] = {"truncated": False, "tree": [{"path": "gate.py", "type": "blob", "sha": "1" * 40}, {"path": "ledger.py", "type": "blob", "sha": "2" * 40}]}
        a["/git/trees/" + H[:1] * 40] = {"truncated": False, "tree": [{"path": "gate.py", "type": "blob", "sha": "1" * 40}, {"path": "ledger.py", "type": "blob", "sha": "9" * 40}]}
        for sha in ("c", "d", "6"):
            a["/git/trees/" + sha * 40] = {"truncated": False, "tree": []}
        edit(a)

        def fake(path, paginate=False, jq=".[]"):
            for k in sorted(a, key=len, reverse=True):
                if k in path:
                    if isinstance(a[k], Exception):
                        raise a[k]
                    return a[k]
            raise G.NoAnswer("no answer for " + path)
        with mock.patch.object(G, "gh_json", fake):
            return G.changed_gatefiles(G.B006_REPO, (B, T), H, files=self.FILES)

    def test_changed_blob_truncated_tree_and_no_merge_base(self):
        self.assertEqual(self.run_changed(), ["tools/factory/ledger.py"])
        self.assertEqual(self.run_changed(lambda a: a["/git/trees/" + H[:1] * 40].update(truncated=True)), ["tools/factory/gate.py", "tools/factory/ledger.py"])
        self.assertEqual(self.run_changed(lambda a: a["/contents/scripts?ref=" + H][1].update(sha="5" * 40)), ["scripts/no-stubs/check.py", "tools/factory/ledger.py"])
        self.assertTrue(self.run_changed(lambda a: a.__setitem__("/compare/", G.NoAnswer("HTTP 502")))[0].startswith("(no merge base"))


if __name__ == "__main__":
    unittest.main()
