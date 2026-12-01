import os, re, sys, unittest
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import gate as G

WF = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "..", ".github", "workflows")
PR_CODE = re.compile(r"(?<![\w/.])(\./|tools/|scripts/|packages/|apps/)\S*\.(py|mjs|cjs|js|ts|sh)\b|unittest discover|pnpm install|npm (ci|install)(?!.*--ignore-scripts)|pip install(?!.*--require-hashes)")


def jobs(text):
    out, parts = {}, re.split(r"(?m)^  ([\w-]+):\s*$", text.split("\njobs:\n", 1)[1])
    for key, body in zip(parts[1::2], parts[2::2]):
        name = re.search(r"(?m)^    name: (.+)$", body)
        steps = re.split(r"(?m)^      - ", body.split("\n    steps:\n", 1)[1]) if "\n    steps:\n" in body else []
        out[name.group(1).strip() if name else key] = (body, [s for s in steps if s.strip()])
    return out


def read(path):
    with open(os.path.join(WF, os.path.basename(path)), encoding="utf-8") as f:
        return f.read()


def problems(text, check):
    body, steps = jobs(text)[check]
    bad = []
    if not steps or not steps[0].startswith("uses: actions/checkout@") or "persist-credentials: false" not in steps[0]:
        bad.append("first step is not a checkout with persist-credentials: false")
    gb = steps[1] if len(steps) > 1 else ""
    for need in ('wc -w)" -eq 3', 'test "$(git rev-parse HEAD^2)" = "$PR_HEAD"', "PR_HEAD: ${{ github.event.pull_request.head.sha }}",
                 "BASE=$(git rev-parse --verify 'HEAD^1^{commit}')", 'git worktree add --detach "$RUNNER_TEMP/gatebase" "$BASE"', 'echo "GATEBASE $BASE"'):
        if not gb.startswith("name: Gate base") or need not in gb:
            bad.append("second step is not Gate base with: " + need)
    for s in steps[2:]:
        run = s.split("run:", 1)[1] if "run:" in s else ""
        if PR_CODE.search(re.sub(r'--prepare "[^"]*"', "", run).replace("$RUNNER_TEMP/gatebase/", "/gb/")):
            bad.append("runs PR code: " + run.strip()[:80])
        if s.startswith("uses: ./") or "\n        uses: ./" in s:
            bad.append("uses a local action from the PR tree: " + s.strip()[:60])
        if "cache:" in s or "node-version-file" in s or "python-version-file" in s:
            bad.append("reads a PR version or cache file: " + s.strip()[:60])
        if s.startswith("uses: pnpm/action-setup@") and ("version: " not in s or "package_json_file: ../../_temp/gatebase/package.json" not in s):
            bad.append("pnpm/action-setup without an explicit version and the gatebase package.json")
    return bad


class GateWorkflows(unittest.TestCase):
    def test_every_gate_job_runs_zero_pr_code_from_a_bound_gatebase(self):
        for name, wf in G.GATE_CHECKS:
            with self.subTest(name):
                text = read(wf)
                self.assertEqual(problems(text, name), [])
                self.assertTrue(G.gate_based(text, name))
                self.assertIn(wf, G.GATEBASE_REQUIRED)
        rg = jobs(read("red-green.yml"))["Done-test red before green"][0]
        self.assertIn("runs-on: ubuntu-latest", rg)
        self.assertNotIn("needs:", rg)
        self.assertRegex(rg, r'redgreen\.py" --root "\$GITHUB_WORKSPACE" --base "\$BASE"\s+--prepare "pnpm install --frozen-lockfile"')
        self.assertLess(rg.index("name: Sandbox host"), rg.index("name: Prove"))
        self.assertIn('gatebase/tools/factory/gatecover.py" "$GITHUB_WORKSPACE"', jobs(read("refactor-frozen.yml"))["Gate files cover gate code"][0])
        for wf, tests in (("no-stubs.yml", "No-stubs checker unit tests"), ("no-comments.yml", "No-comments checker unit tests")):
            self.assertIn("unittest discover", jobs(read(wf))[tests][0])
            self.assertNotIn(tests, [n for n, _ in G.GATE_CHECKS])

    def test_the_checker_flags_each_broken_rule(self):
        good = read("no-stubs.yml")
        for edit, want in (
            (lambda t: t.replace("          persist-credentials: false\n", "", 1), "persist-credentials"),
            (lambda t: t.replace('          test "$(git rev-parse HEAD^2)" = "$PR_HEAD"\n', "", 1), "HEAD^2"),
            (lambda t: t.replace("wc -w)\" -eq 3", "wc -w)\" -ge 2", 1), "-eq 3"),
            (lambda t: t.replace('"$RUNNER_TEMP/gatebase/scripts/no-stubs/check.py"', "scripts/no-stubs/check.py", 1), "runs PR code"),
            (lambda t: t.replace("          python-version: '3.12'\n", "          python-version: '3.12'\n          cache: pip\n", 1), "cache"),
        ):
            with self.subTest(want):
                self.assertTrue(any(want in p for p in problems(edit(good), "No stubs or switched-off tests")))
        for step, want in (("      - uses: ./.github/actions/setup\n", "local action"), ("      - run: bash scripts/ci/prep.sh\n", "runs PR code"),
                           ("      - run: node ./tools/x.mjs\n", "runs PR code")):
            with self.subTest(want=step):
                self.assertTrue(any(want in p for p in problems(good.replace("      - name: Check the lines", step + "      - name: Check the lines", 1), "No stubs or switched-off tests")))
        rg = read("red-green.yml")
        self.assertTrue(any("pnpm/action-setup" in p for p in problems(rg.replace("          version: 12.18.0\n", ""), "Done-test red before green")))
        self.assertTrue(any("runs PR code" in p for p in problems(rg.replace("      - name: Prove", "      - run: pnpm install --frozen-lockfile\n      - name: Prove"), "Done-test red before green")))


if __name__ == "__main__":
    unittest.main()
