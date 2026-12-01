import contextlib, copy, io, os, sys, tempfile, unittest
from unittest import mock
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import fakegh
import gate as G
import review_fixture as RF

H = "ea5a0cba" + "1" * 32
B = "00653977" + "2" * 32
SUITE = 126166821543
BLOB = "1ae611b76bcf6e43d15fc9d7f79c473df8eda352"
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


def world():
    run = {"id": 46649533337, "check_suite_id": SUITE, "path": G.B006_WORKFLOW, "head_sha": H, "repository": {"full_name": G.B006_REPO}}
    return {"checks": {H: {"total_count": 1, "check_runs": [check()]}},
            "runs": {SUITE: {"total_count": 1, "workflow_runs": [run]}},
            "contents": {(G.B006_WORKFLOW, H): {"type": "file", "sha": BLOB}, (G.B006_WORKFLOW, B): {"type": "file", "sha": BLOB}}}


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

    def test_base_repo_mismatch(self):
        pr = copy.deepcopy(PR)
        pr["base"]["repo"]["full_name"] = "someone/fork"
        self.assertNotPassed(self.run_gate(pr=pr))
        self.assertNotPassed(self.run_gate(full="special-place-ai-heaven/rerun"))
        self.assertNotPassed(self.run_gate(pr={"head": {"sha": H}, "base": {"sha": None, "repo": {"full_name": G.B006_REPO}}}))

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

    def test_gate_wiring_fails_closed(self):
        def fake(path, paginate=False, jq=".[]"):
            if path.split("?")[0].endswith("/pulls/5"):
                return {"head": {"sha": H, "ref": "feature"}, "base": {"ref": "dev"}, "body": ""}
            return [] if paginate else {"sha": H}

        out = io.StringIO()
        with RF.assignments(), tempfile.TemporaryDirectory() as td, mock.patch.object(G, "gh_json", fake), \
                mock.patch.object(G.F, "STATE", td), mock.patch.object(G.F, "base_roster", lambda *a: None), contextlib.redirect_stdout(out):
            self.assertEqual(G.gate("special-place-ai-heaven/rerun", "5"), 3)
        line = next(l for l in out.getvalue().splitlines() if l.startswith("B006_FACTORY_TESTS "))
        self.assertTrue(line.startswith("B006_FACTORY_TESTS FAIL not passed, needs review: "), line)


if __name__ == "__main__":
    unittest.main()
