import ast, contextlib, copy, io, json, os, re, sys, tempfile, unittest
from unittest import mock
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import fakegh
import gate as G
import review_fixture as RF

H = "ea5a0cba" + "1" * 32
B = "00653977" + "2" * 32
SUITE = 126166821543
BLOB = "1ae611b76bcf6e43d15fc9d7f79c473df8eda352"
M = "9d710ac6" + "3" * 32
PR = {"head": {"sha": H, "repo": {"full_name": "someone/fork"}}, "base": {"sha": B, "repo": {"full_name": G.B006_REPO}}}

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
    page = json.load(r)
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
    c = {"id": 142649674414, "name": G.B006_CHECK, "status": "completed", "conclusion": "success", "head_sha": H,
         "html_url": "https://github.com/x/actions/runs/1/job/2", "app": {"slug": "github-actions"}, "check_suite": {"id": SUITE}}
    c.update(kw)
    return c


def ls(name, sha, kind="dir"):
    return [{"name": "other", "type": "dir", "sha": "f" * 40}, {"name": name, "type": kind, "sha": sha}]


def world(changed="tools/factory/**"):
    run = {"id": 46649533337, "check_suite_id": SUITE, "path": G.B006_WORKFLOW, "head_sha": H, "repository": {"full_name": G.B006_REPO}}
    c = {(G.B006_WORKFLOW, H): {"type": "file", "sha": BLOB}, (G.B006_WORKFLOW, B): {"type": "file", "sha": BLOB},
         (G.B006_WORKFLOW, M): {"type": "file", "sha": BLOB if changed != G.B006_WORKFLOW else "e" * 40}}
    for ref in (M, H):
        c[("tools", ref)] = ls("factory", "a" * 40 if ref == M and changed == "tools/factory/**" else "b" * 40)
        c[("deploy", ref)] = ls("vps", "c" * 40 if ref == M and changed == "deploy/vps/**" else "d" * 40)
    return {"checks": {H: {"total_count": 1, "check_runs": [check()]}}, "diffs": {(B, H): {"merge_base_commit": {"sha": M}}},
            "runs": {SUITE: {"total_count": 1, "workflow_runs": [run]}}, "contents": c}


class B006(unittest.TestCase):
    def setUp(self):
        td = tempfile.TemporaryDirectory()
        self.addCleanup(td.cleanup)
        self.gh = os.path.join(td.name, "gh")
        with open(self.gh, "w") as f:
            f.write(FAKE_GH)
        os.chmod(self.gh, 0o755)
        self.w = world()

    def run_gate(self, w=None, pr=PR, full=G.B006_REPO, errors=None):
        f = fakegh.Fake(errors=errors, **(w or self.w))
        f.start()
        self.addCleanup(f.stop)
        with mock.patch.object(G, "GH", self.gh), mock.patch.dict(os.environ, {"FAKEGH_URL": f.url}):
            ok, receipt = G.b006_factory_tests(full, pr)
        self.fake = f
        return ok, receipt

    def assertNotPassed(self, res):
        self.assertFalse(res[0], res[1])
        self.assertTrue(res[1].startswith("not passed, needs review: "), res[1])

    def test_pass_trusted(self):
        ok, receipt = self.run_gate()
        self.assertTrue(ok, receipt)
        self.assertEqual(receipt, "Factory tools tests success on ea5a0cba: 1 row(s), github-actions, .github/workflows/factory-tools.yml "
                                  "blob 1ae611b7 unchanged vs base 00653977, run(s) 46649533337")
        q = next(q for (_, p, _, _), q in zip(self.fake.calls, self.fake.queries) if p.endswith("/check-runs"))
        self.assertEqual((q["check_name"], q["filter"]), (["Factory tools tests"], ["latest"]))
        self.assertTrue(all(p.startswith("/repos/special-place-ai-heaven/moldwright/") for _, p, _, _ in self.fake.calls), self.fake.calls)

    def test_impostor_app(self):
        self.w["checks"][H]["check_runs"] = [check(app={"slug": "some-app"})]
        self.assertNotPassed(self.run_gate())

    def test_other_workflow_path(self):
        self.w["runs"][SUITE]["workflow_runs"][0]["path"] = ".github/workflows/evil.yml"
        self.assertNotPassed(self.run_gate())

    def test_edited_workflow(self):
        self.w["contents"][(G.B006_WORKFLOW, H)]["sha"] = "ab9cf381" + "0" * 32
        self.assertNotPassed(self.run_gate())
        w = world()
        del w["contents"][(G.B006_WORKFLOW, H)]
        self.assertNotPassed(self.run_gate(w))

    def test_skipped(self):
        self.w["checks"][H]["check_runs"] = [check(conclusion="skipped")]
        self.assertNotPassed(self.run_gate())

    def test_neutral(self):
        self.w["checks"][H]["check_runs"] = [check(conclusion="neutral")]
        self.assertNotPassed(self.run_gate())

    def test_two_rows_one_bad(self):
        for bad in (check(id=2, conclusion="cancelled"), check(id=2, app={"slug": "some-app"})):
            w = world()
            w["checks"][H] = {"total_count": 2, "check_runs": [check(), bad]}
            self.assertNotPassed(self.run_gate(w))

    def test_api_error(self):
        self.assertNotPassed(self.run_gate(errors={"actions/runs": 500}))
        self.assertNotPassed(self.run_gate(errors={"commits/%s/check-runs" % H: 500}))

    def test_no_rows(self):
        self.w["checks"][H] = {"total_count": 0, "check_runs": []}
        self.assertNotPassed(self.run_gate())

    def test_total_count_exceeds_rows(self):
        self.w["checks"][H]["total_count"] = 2
        self.assertNotPassed(self.run_gate())

    def test_head_sha_mismatch(self):
        self.w["checks"][H]["check_runs"] = [check(head_sha=B)]
        self.assertNotPassed(self.run_gate())
        w = world()
        w["runs"][SUITE]["workflow_runs"][0]["head_sha"] = B
        self.assertNotPassed(self.run_gate(w))

    def test_suite_join_mismatch(self):
        self.w["runs"][SUITE]["workflow_runs"][0]["check_suite_id"] = SUITE + 1
        self.assertNotPassed(self.run_gate())

    def assertNA(self, res):
        self.assertIsNone(res[0], res[1])
        self.assertNotIn("not passed", res[1])

    def test_na_other_repo(self):
        pr = copy.deepcopy(PR)
        pr["base"]["repo"]["full_name"] = "someone/fork"
        self.assertNA(self.run_gate(pr=pr))
        self.assertEqual(self.fake.calls, [])
        w = world()
        del w["checks"][H]
        self.assertNotPassed(self.run_gate(w, full="special-place-ai-heaven/Moldwright"))

    def test_shas_must_be_40_hex(self):
        for h, b in ((H, None), ("feature", B), (H, "dev")):
            res = self.run_gate(pr={"head": {"sha": h}, "base": {"sha": b, "repo": {"full_name": G.B006_REPO}}})
            self.assertNotPassed(res)
            self.assertIn("not a 40-hex sha", res[1])

    def test_na_out_of_scope(self):
        w = world(changed=None)
        del w["checks"][H]
        self.assertEqual(self.run_gate(w), (None, "factory paths unchanged vs merge base 9d710ac6"))
        self.assertFalse(any(p.endswith("/check-runs") for _, p, _, _ in self.fake.calls))

    def test_in_scope_each_root(self):
        for root in G.B006_ROOTS:
            ok, receipt = self.run_gate(world(changed=root))
            self.assertTrue(ok, (root, receipt))
            w = world(changed=root)
            del w["checks"][H]
            self.assertNotPassed(self.run_gate(w))

    def test_scope_fails_closed(self):
        for errors, diffs in (({"compare": 500}, None), ({"contents/deploy": 500}, None), (None, {(B, H): {}}),
                              (None, {(B, H): {"merge_base_commit": {"sha": "dev"}}})):
            w = world(changed=None)
            del w["checks"][H]
            w["diffs"] = diffs or w["diffs"]
            self.assertNotPassed(self.run_gate(w, errors=errors))
        f = fakegh.Fake(**world(changed=None))
        f.start()
        self.addCleanup(f.stop)
        with mock.patch.object(G, "B006_ROOTS", ("tools/factory/*.py",) + G.B006_ROOTS[1:]), mock.patch.object(G, "GH", self.gh), \
                mock.patch.dict(os.environ, {"FAKEGH_URL": f.url}):
            self.assertEqual(G.b006_scope(B, H), (True, "InScope: glob tools/factory/*.py is not a plain prefix"))

    def test_scope_root_absent_one_side(self):
        f = fakegh.Fake(**world(changed=None))
        f.contents[("tools", M)] = [e for e in f.contents[("tools", M)] if e["name"] != "factory"]
        f.contents[(G.B006_WORKFLOW, M)] = {"type": "symlink", "sha": BLOB}
        f.diffs[(B, "e" * 40)] = {"merge_base_commit": {"sha": "dev"}}
        f.start()
        self.addCleanup(f.stop)
        with mock.patch.object(G, "GH", self.gh), mock.patch.dict(os.environ, {"FAKEGH_URL": f.url}):
            self.assertEqual(G.b006_scope(B, H), (True, "tools/factory/** changed vs merge base 9d710ac6"))
            f.contents[("tools", M)] = ls("factory", "b" * 40)
            self.assertEqual(G.b006_scope(B, H)[1], "InScope: .github/workflows/factory-tools.yml at 9d710ac6 is not a file")
            self.assertEqual(G.b006_scope(B, "e" * 40), (True, "no merge base"))

    def test_scope_root_not_dir(self):
        w = world(changed=None)
        del w["checks"][H]
        for ref in (M, H):
            w["contents"][("tools", ref)] = ls("factory", "b" * 40, kind="symlink")
        self.assertNotPassed(self.run_gate(w))

    def test_fork_in_scope_fails(self):
        w = world()
        del w["checks"][H]
        self.assertNotPassed(self.run_gate(w, pr=PR))
        self.assertEqual(PR["head"]["repo"]["full_name"], "someone/fork")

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

    def test_not_exactly_one_run(self):
        run = self.w["runs"][SUITE]["workflow_runs"][0]
        self.w["runs"][SUITE] = {"total_count": 2, "workflow_runs": [run, dict(run, id=2)]}
        self.assertNotPassed(self.run_gate())
        w = world()
        w["runs"][SUITE] = {"total_count": 0, "workflow_runs": []}
        self.assertNotPassed(self.run_gate(w))

    def test_run_repository_mismatch(self):
        self.w["runs"][SUITE]["workflow_runs"][0]["repository"]["full_name"] = "someone/fork"
        self.assertNotPassed(self.run_gate())

    def test_contents_not_file(self):
        self.w["contents"][(G.B006_WORKFLOW, H)]["type"] = "symlink"
        self.assertNotPassed(self.run_gate())

    def test_in_progress(self):
        self.w["checks"][H]["check_runs"] = [check(status="in_progress")]
        self.assertNotPassed(self.run_gate())
        w = world()
        w["checks"][H]["check_runs"] = [check(name=G.B006_CHECK + " (impostor)")]
        self.assertNotPassed(self.run_gate(w))

    def test_paginated_rows(self):
        self.w["checks"][H] = [{"total_count": 2, "check_runs": [check()]}, {"total_count": 2, "check_runs": [check(id=2)]}]
        ok, receipt = self.run_gate()
        self.assertTrue(ok, receipt)
        self.assertIn("2 row(s)", receipt)
        w = world()
        w["checks"][H] = [{"total_count": 2, "check_runs": [check()]}, {"total_count": 2, "check_runs": [check(id=2, conclusion="failure")]}]
        self.assertNotPassed(self.run_gate(w))
        w = world()
        w["checks"][H] = [{"total_count": 2, "check_runs": [check()]}, {"total_count": 3, "check_runs": [check(id=2)]}]
        self.assertNotPassed(self.run_gate(w))

    def test_head_checks_default_keys(self):
        f = fakegh.Fake(**self.w)
        f.start()
        self.addCleanup(f.stop)
        with mock.patch.object(G, "GH", self.gh), mock.patch.dict(os.environ, {"FAKEGH_URL": f.url}):
            rows = G.head_checks("o/r", H)
        self.assertEqual(rows, [{"name": G.B006_CHECK, "status": "completed", "conclusion": "success", "id": 142649674414,
                                 "url": "https://github.com/x/actions/runs/1/job/2", "app_slug": "github-actions",
                                 "check_suite_id": SUITE, "head_sha": H}])
        self.assertEqual((f.calls[0][1], f.queries[0]), ("/repos/o/r/commits/%s/check-runs" % H, {"per_page": ["100"]}))

    def test_gate_wiring_na_never_pass(self):
        def fake(path, paginate=False, jq=".[]"):
            if path.split("?")[0].endswith("/pulls/5"):
                return {"head": {"sha": H, "ref": "feature"}, "base": {"ref": "dev", "sha": B, "repo": {"full_name": "special-place-ai-heaven/rerun"}}, "body": ""}
            return [] if paginate else {"sha": H}

        out = io.StringIO()
        with RF.assignments(), tempfile.TemporaryDirectory() as td, mock.patch.object(G, "gh_json", fake), \
                mock.patch.object(G.F, "STATE", td), mock.patch.object(G.F, "base_roster", lambda *a: None), contextlib.redirect_stdout(out):
            self.assertEqual(G.gate("special-place-ai-heaven/rerun", "5"), 3)
            with open(os.path.join(td, "gate", os.listdir(os.path.join(td, "gate"))[0])) as f:
                rec = json.load(f)
        lines = out.getvalue().splitlines()
        self.assertIn("B006_FACTORY_TESTS N/A not moldwright", lines)
        self.assertNotIn("B006_FACTORY_TESTS", next(l for l in lines if l.startswith("GATE ")))
        self.assertEqual((rec["checks"]["B006_FACTORY_TESTS"]["state"], rec["checks"]["B006_FACTORY_TESTS"]["ok"]), ("N/A", False))


if __name__ == "__main__":
    unittest.main()
