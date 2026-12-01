import itertools, os, random, re, signal, sys, time, unittest
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import dispatch as D

OLD_CHECKOUT_FAULT = re.compile(r"Traceback \(most recent call last\):\n(?:[ \t]+.*\n)*?[ \t]+File \"/data/tools/(?:factory|factory-[0-9a-f]+)/.*|SWITCHED BACK to checkout.*|the ceiling of \d+ job folders.*|DOCTOR FAULT.*|under half the floor.*")
QUADRATIC_CHECKOUT_FAULT = re.compile(r"Traceback \(most recent call last\):\n(?:[ \t].*\n)*?[ \t]+File \"/data/tools/(?:factory|factory-[0-9a-f]+)/.*|SWITCHED BACK to checkout.*|the ceiling of \d+ job folders.*|DOCTOR FAULT.*|under half the floor.*")
OLD_WT_NEW_FAULT = re.compile(r"(?is)(?=.*\bwt new\b)(?!.*\bplan marker\b).*\b(?:cannot|could not|crash\w*|fail\w*|refus\w*)\b")

HEADER = "Traceback (most recent call last):\n"
BUDGET_S = 2.0
NESTED_BUDGET_S = 0.3
STUCK_S = 1.0
SIZE = 65536
FACTORY_FRAME = '  File "/data/tools/factory/clones.py", line 9, in new'


def frames(n):
    return "".join('  File "/app/src/mod%d.py", line %d, in call%d\n    value = step%d(value)\n' % (i, i, i, i) for i in range(n))


def ordinary(n):
    return HEADER + frames(n) + "ValueError: bad value\n"


def span(m):
    return None if m is None else (m.span(), m.group(0))


def timed(search, text):
    start = time.perf_counter()
    found = search(text)
    return found, time.perf_counter() - start


def bounded(text):
    def stop(signum, frame):
        raise TimeoutError("CHECKOUT_FAULT.search did not return in %s s on %r" % (STUCK_S, text[:200]))

    previous = signal.signal(signal.SIGALRM, stop)
    signal.setitimer(signal.ITIMER_REAL, STUCK_S)
    try:
        return D.CHECKOUT_FAULT.search(text)
    finally:
        signal.setitimer(signal.ITIMER_REAL, 0)
        signal.signal(signal.SIGALRM, previous)


def filler(unit):
    return unit * -(-SIZE // len(unit))


FILLERS = {
    "newlines": "\n",
    "space_newline": " \n",
    "four_blanks_newline": "    \n",
    "tab_newline": "\t\n",
    "headers": HEADER,
    "blanks": " ",
    "a_space": "a ",
    "wt_new": "wt new ",
    "plan_marker": "plan marker ",
    "fail": "fail ",
}


class FaultRegexTime(unittest.TestCase):
    def check_ordinary(self, n):
        text = ordinary(n)
        found, took = timed(D.CHECKOUT_FAULT.search, text)
        self.assertIsNone(found)
        self.assertLess(took, BUDGET_S)

    def check_traceback_ending_in_factory_frame(self, n):
        text = HEADER + frames(n) + FACTORY_FRAME + "\nRuntimeError: x\n"
        found, took = timed(D.CHECKOUT_FAULT.search, text)
        self.assertLess(took, BUDGET_S)
        self.assertIsNotNone(found)
        self.assertEqual(found.group(0), HEADER + frames(n) + FACTORY_FRAME)

    def check_factory_after_ordinary(self, n):
        first = ordinary(n)
        second = HEADER + frames(n) + FACTORY_FRAME + "\nRuntimeError: x\n"
        found, took = timed(D.CHECKOUT_FAULT.search, first + second)
        self.assertLess(took, BUDGET_S)
        self.assertIsNotNone(found)
        self.assertEqual(found.group(0), second[: second.index(FACTORY_FRAME) + len(FACTORY_FRAME)])
        self.assertEqual(found.start(), len(first))

    def check_filler(self, unit, with_marker, header=False):
        text = (HEADER if header else "") + filler(unit)
        marker = "DOCTOR FAULT boom"
        if with_marker:
            text += marker
        found, took = timed(D.CHECKOUT_FAULT.search, text)
        self.assertLess(took, BUDGET_S)
        if with_marker:
            self.assertIsNotNone(found)
            self.assertEqual(found.group(0), marker)
        else:
            self.assertIsNone(found)

    def check_filler_factory_frame(self, unit):
        text = HEADER + filler(unit) + FACTORY_FRAME
        found, took = timed(D.CHECKOUT_FAULT.search, text)
        self.assertLess(took, BUDGET_S)
        if unit == HEADER:
            self.assertEqual(found.group(0), HEADER + FACTORY_FRAME)
            self.assertEqual(found.start(), text.rindex(HEADER))
        elif unit.strip(" \t\n") == "" and unit != "\n":
            self.assertEqual(found.group(0), text)
        else:
            self.assertIsNone(found)

    def check_wt(self, unit, with_marker):
        text = filler(unit)
        marker = "wt new failed"
        if with_marker:
            text += marker
        found, took = timed(D.WT_NEW_FAULT.search, text)
        self.assertLess(took, BUDGET_S)
        if with_marker:
            self.assertIsNotNone(found)
            self.assertEqual(found.group(0), text[text.rfind("plan marker") + 1:])
        else:
            self.assertIsNone(found)


def add(name, fn):
    setattr(FaultRegexTime, name, fn)


for n in (10, 40, 400):
    add("test_traceback_%d_frames" % n, lambda self, n=n: self.check_ordinary(n))
    add("test_traceback_%d_frames_ending_in_factory_frame" % n, lambda self, n=n: self.check_traceback_ending_in_factory_frame(n))
    add("test_traceback_%d_frames_then_traceback_with_factory_frame" % n, lambda self, n=n: self.check_factory_after_ordinary(n))

for key, unit in FILLERS.items():
    add("test_checkout_%s" % key, lambda self, u=unit: self.check_filler(u, False))
    add("test_checkout_%s_then_marker" % key, lambda self, u=unit: self.check_filler(u, True))
    add("test_checkout_header_%s" % key, lambda self, u=unit: self.check_filler(u, False, True))
    add("test_checkout_header_%s_then_marker" % key, lambda self, u=unit: self.check_filler(u, True, True))
    add("test_checkout_header_%s_then_factory_frame" % key, lambda self, u=unit: self.check_filler_factory_frame(u))
    add("test_wt_new_%s" % key, lambda self, u=unit: self.check_wt(u, False))
    add("test_wt_new_%s_then_marker" % key, lambda self, u=unit: self.check_wt(u, True))


OLD_CHECKOUT_TEXTS = [
    "wt new said:\nTraceback (most recent call last):\n  File \"/data/tools/factory-abc/clones.py\", line 9, in new\nRuntimeError: git checkout: fatal\nBLOCKED: wt new failed in /data/work/wt/rerun/5-1",
    "Traceback (most recent call last):\n  File \"/data/work/wt/rerun/5-1/tools/factory/test_x.py\", line 3, in test_y\nAssertionError: 1 != 2\nBLOCKED: tests fail",
    "Traceback (most recent call last):\n  File \"/data/work/wt/rerun/5-1/x.py\", line 3, in t\nAssertionError: 1 != 2\nI then read /data/tools/factory/factory.py to see why\nBLOCKED: tests fail",
    "I could not start the job.\nBLOCKED: plan: `wt new` cannot open the worktree for #5.",
    "TRANSIENT: disk: /data/work has 20 GB free, floor is 30 GB\nBLOCKED: wt new refused for disk",
    "BLOCKED: wt new said TRANSIENT: load: 13.0 on 4 cores, ceiling is 12.0",
    "BLOCKED: wt new said TRANSIENT: cannot clone o/r: GitHub 502",
    "wt new refused. BLOCKED: the test cannot pass",
    "Traceback (most recent call last):\n  boom\n",
    "DOCTOR FAULT rerun-7-1: its lease is held since 3",
    "the ceiling of 2 job folders was reached",
    "under half the floor: 14 GB",
    "SWITCHED BACK to checkout abc",
    "",
]

CHECKOUT_REAL = [
    ordinary(3),
    ordinary(3) + FACTORY_FRAME + "\n",
    HEADER + frames(2) + FACTORY_FRAME + "\nRuntimeError: x\n",
    HEADER + frames(2) + '  File "/data/tools/factory-0a1b2c/dispatch.py", line 7, in beat\nRuntimeError: x\n',
    HEADER + frames(2) + '  File "/data/tools/factory-0A1B/dispatch.py", line 7, in beat\n',
    HEADER + frames(2) + '  File "/data/tools/factory-xyz/dispatch.py", line 7, in beat\n',
    HEADER + frames(2) + '  File "/data/tools/factoryx/dispatch.py", line 7, in beat\n',
    HEADER + frames(2) + '  File "/data/tools/factory/',
    HEADER + frames(2) + '  File "/data/tools/factory-/x.py"',
    HEADER + '\tFile "/data/tools/factory/a.py", line 1, in f\n',
    HEADER + ' \t File "/data/tools/factory/a.py", line 1, in f\n',
    HEADER + 'File "/data/tools/factory/a.py", line 1, in f\n',
    HEADER + '  File "/data/tools/factory/a.py", line 1, in f',
    HEADER + frames(2) + FACTORY_FRAME,
    (HEADER + frames(2) + FACTORY_FRAME + "\n").replace("\n", "\r\n"),
    (HEADER + frames(2)).replace("\n", "\r\n") + FACTORY_FRAME + "\r\n",
    HEADER.replace("\n", "\r\n") + frames(2) + FACTORY_FRAME + "\n",
    ordinary(4) + HEADER + frames(1) + FACTORY_FRAME + "\nRuntimeError\n",
    HEADER + frames(1) + FACTORY_FRAME + "\nx\n" + HEADER + frames(2) + '  File "/data/tools/factory-ab/y.py", line 2\n',
    HEADER + frames(2) + FACTORY_FRAME + "\n" + HEADER + frames(2) + FACTORY_FRAME + "\n",
    HEADER + frames(2) + "    \n \t \n" + FACTORY_FRAME + "\n",
    HEADER + frames(2) + "\n" + FACTORY_FRAME + "\n",
    HEADER + frames(2) + "x\n" + FACTORY_FRAME + "\n",
    HEADER + "\t\t\t\n \n" + FACTORY_FRAME + "\n",
    "prefix " + HEADER + frames(2) + FACTORY_FRAME + "\n",
    HEADER + FACTORY_FRAME + " " + HEADER + FACTORY_FRAME,
    "SWITCHED BACK to checkout abc\nDOCTOR FAULT x\nthe ceiling of 12 job folders y\nunder half the floor z",
    "the ceiling of 12 job folders y\nDOCTOR FAULT x",
    "the ceiling of x job folders y",
    "the ceiling of 12 job folder",
    "DOCTOR FAULT",
    "x DOCTOR FAULT a\r\nb",
    "under half the floor",
    HEADER + frames(2) + "DOCTOR FAULT x\n",
    HEADER + frames(2) + FACTORY_FRAME + "\nDOCTOR FAULT x\n",
    "DOCTOR FAULT x\n" + HEADER + frames(2) + FACTORY_FRAME + "\n",
]

CHECKOUT_TOKENS = [
    HEADER.rstrip("\n"),
    '  File "/app/x.py", line 1, in f',
    "    v = g()",
    '\tFile "/data/tools/factory/a.py", line 3, in h',
    ' File "/data/tools/factory-ab12/a.py", line 3, in h',
    "ValueError: x",
    "",
    "  ",
    "SWITCHED BACK to checkout x",
    "DOCTOR FAULT y",
    "the ceiling of 3 job folders z",
    "under half the floor w",
]


def wt_orderings():
    out = []
    for words in itertools.permutations(("wt new", "plan marker", "failed"), 3):
        for sep in (" ", "\n", ".", ""):
            out.append(sep.join(words))
    return out


WT_HAND = [
    "",
    "wt new failed",
    "WT NEW FAILED",
    "Wt New Cannot",
    "failed wt new",
    "plan marker",
    "plan marker wt new failed",
    "plan marker\nwt new failed",
    "wt new plan marker failed",
    "wt new failed plan marker",
    "failed plan marker wt new",
    "plan marker failed wt new",
    "wt new refused, o/r#5 has no plan marker, so no worktree was made",
    "wt new refused, o/r#5 has no Plan Marker, so no worktree was made",
    "wt new plan marker wt new failed",
    "plan marker wt new plan marker failed",
    "plan marker wt new failed plan marker",
    "plan marker wt new failed plan marker wt new refused",
    "plan marker failed plan marker wt new",
    "xplan marker wt new failed",
    "plan markers wt new failed",
    "plan marker wt new failed",
    "wt newt failed",
    "swt new failed",
    "wt new could not",
    "wt new could  not",
    "wt new crashes",
    "wt new crash_x",
    "wt new refusal",
    "wt new failure plan marker",
    "failed\nwt new\nplan marker\n",
    "wt new\nfailed\nplan marker\nfailed",
    "wt  new failed",
    "wt\nnew failed",
    "cannot wt new",
    "cannotwt new",
    "wt new cannotx",
    "wt new unfailed",
    "wt new fail",
    "wt new \u017fail failed",
    "wt new f\u00e4iled",
    "\u212a wt new failed",
    "lan marker wt new failed",
    "an marker wt new failed",
    "plan marker wt new failed" * 3,
    "plan marker wt new fail plan marker wt new cannot",
] + wt_orderings()

WT_TOKENS = [
    "wt new", "plan marker", "fail", "cannot", "could not", "x", "WT NEW", "Plan Marker", "crashed",
    "wt newt", "xplan marker", "refuse", "failed", "wt",
]


class Differential(unittest.TestCase):
    def same_checkout(self, text):
        old, new = OLD_CHECKOUT_FAULT.search(text), D.CHECKOUT_FAULT.search(text)
        self.assertEqual(span(new), span(old), repr(text))

    def same_wt(self, text):
        old, new = OLD_WT_NEW_FAULT.search(text), D.WT_NEW_FAULT.search(text)
        self.assertEqual(span(new), span(old), repr(text))
        if old is not None:
            self.assertEqual(new.start(), old.start())
            self.assertEqual(new.end(), old.end())
            self.assertEqual(new.span(), old.span())

    def test_checkout_texts_of_existing_tests(self):
        for text in OLD_CHECKOUT_TEXTS:
            self.same_checkout(text)

    def test_checkout_real_tracebacks_and_alternatives(self):
        self.assertGreaterEqual(len(CHECKOUT_REAL), 35)
        for text in CHECKOUT_REAL:
            self.same_checkout(text)

    def test_checkout_matches_where_expected(self):
        for text in (CHECKOUT_REAL[2], CHECKOUT_REAL[3]):
            self.assertIsNotNone(D.CHECKOUT_FAULT.search(text))
        for text in (CHECKOUT_REAL[0], CHECKOUT_REAL[1], CHECKOUT_REAL[4], CHECKOUT_REAL[5], CHECKOUT_REAL[6]):
            self.assertIsNone(D.CHECKOUT_FAULT.search(text))

    def test_checkout_exhaustive_short_line_sequences(self):
        count = 0
        for size in range(0, 5):
            for combo in itertools.product(CHECKOUT_TOKENS, repeat=size):
                for joiner in ("\n", "\r\n"):
                    for tail in ("", joiner):
                        self.same_checkout(joiner.join(combo) + tail)
                        count += 1
        self.assertGreater(count, 40000)

    def test_checkout_randomised_line_sequences(self):
        rng = random.Random(5)
        for _ in range(20000):
            lines = [rng.choice(CHECKOUT_TOKENS) for _ in range(rng.randint(1, 9))]
            text = rng.choice(("\n", "\r\n", "\n\n")).join(lines) + rng.choice(("", "\n"))
            if rng.random() < 0.3:
                text = rng.choice(("x ", "\t", "  ")) + text
            self.same_checkout(text)

    def test_wt_hand_cases(self):
        self.assertGreaterEqual(len(WT_HAND), 70)
        for text in WT_HAND:
            self.same_wt(text)

    def test_wt_plan_marker_only_suppresses_what_follows(self):
        self.assertIsNone(D.WT_NEW_FAULT.search("wt new failed plan marker"))
        self.assertIsNone(D.WT_NEW_FAULT.search("failed plan marker wt new"))
        self.assertEqual(D.WT_NEW_FAULT.search("plan marker wt new failed").group(0), "lan marker wt new failed")
        self.assertEqual(D.WT_NEW_FAULT.search("wt new failed").group(0), "wt new failed")
        self.assertEqual(D.WT_NEW_FAULT.search("failed wt new").group(0), "failed")

    def test_wt_exhaustive_short_token_sequences(self):
        count = 0
        for size in range(0, 5):
            for combo in itertools.product(WT_TOKENS, repeat=size):
                for sep in (" ", "", "\n"):
                    self.same_wt(sep.join(combo))
                    count += 1
        self.assertGreater(count, 40000)

    def test_wt_randomised_sequences(self):
        rng = random.Random(7)
        pieces = WT_TOKENS + [" ", "\n", "-", "_", "\u212a", "\u017f"]
        for _ in range(20000):
            text = "".join(rng.choice(pieces) + rng.choice((" ", "", "\n")) for _ in range(rng.randint(1, 10)))
            self.same_wt(text)


def repeated_headers(size):
    return " " + HEADER + (" " + HEADER) * (size // (len(HEADER) + 1))


def exception_group(n):
    return "".join("  | " + HEADER + '  |   File "/app/t%d.py", line %d, in t\n  |     raise E%d\n  | E%d: x\n' % (i, i, i, i) for i in range(n))


def unittest_log(n):
    return "".join("    " + HEADER + '      File "/usr/lib/python3/unittest/case.py", line %d, in run\n        step()\n    AssertionError: %d != 0\n' % (i, i) for i in range(n))


NESTED = {
    "repeated_headers_256k": lambda: repeated_headers(256 * 1024),
    "repeated_headers_1m": lambda: repeated_headers(1024 * 1024),
    "exception_group_4000": lambda: exception_group(4000),
    "unittest_log_4000": lambda: unittest_log(4000),
}


class NestedHeaders(unittest.TestCase):
    def check(self, make, with_frame):
        text = make()
        if with_frame:
            text += FACTORY_FRAME
        found, took = timed(D.CHECKOUT_FAULT.search, text)
        self.assertLess(took, NESTED_BUDGET_S)
        if with_frame:
            self.assertIsNotNone(found)
            self.assertEqual(found.start(), text.index("Traceback"))
            self.assertEqual(found.group(0), text[text.index("Traceback"):])
        else:
            self.assertIsNone(found)


for key, make in NESTED.items():
    setattr(NestedHeaders, "test_%s_without_factory_frame" % key, lambda self, m=make: self.check(m, False))
    setattr(NestedHeaders, "test_%s_with_factory_frame" % key, lambda self, m=make: self.check(m, True))


DIFF_TOKENS = [
    HEADER.rstrip("\n"),
    " " + HEADER.rstrip("\n"),
    "  | " + HEADER.rstrip("\n"),
    "\t" + HEADER.rstrip("\n"),
    "x " + HEADER.rstrip("\n"),
    "\xa0" + HEADER.rstrip("\n"),
    FACTORY_FRAME,
    '\tFile "/data/tools/factory-ab12/a.py", line 3, in h',
    'File "/data/tools/factory/a.py", line 3, in h',
    '\xa0 File "/data/tools/factory/a.py", line 3, in h',
    '  File "/app/x.py", line 1, in f',
    "    v = g()",
    "  | boom\u2028 more",
    " \u2028",
    "the ceiling of 12 job folders",
    "SWITCHED BACK to checkout abc",
    "DOCTOR FAULT y",
    "under half the floor",
    "",
    " ",
    "\r",
    "ValueError: x",
]

DIFF_EDGES = [
    "",
    HEADER,
    HEADER + HEADER,
    " " + HEADER + " " + HEADER + FACTORY_FRAME,
    " " + HEADER + " " + HEADER + "x" + FACTORY_FRAME,
    HEADER + " " + HEADER + "\n" + HEADER + FACTORY_FRAME,
    " " + HEADER + "x " + HEADER + FACTORY_FRAME + "\n",
    " " + HEADER + "x" + HEADER + " " + HEADER + FACTORY_FRAME,
    HEADER + " a " + HEADER + FACTORY_FRAME,
    HEADER + " a " + HEADER + "b\n" + FACTORY_FRAME,
    HEADER + "  " + HEADER + "\n" + FACTORY_FRAME,
    "  | " + HEADER + "  | " + HEADER + FACTORY_FRAME,
    "x" + HEADER + FACTORY_FRAME + " " + HEADER,
    HEADER + FACTORY_FRAME + "\n" + HEADER,
    HEADER + " ",
    HEADER + " \n",
    HEADER + "\t",
    HEADER[:-1],
    HEADER.replace("\n", "\r\n") + FACTORY_FRAME,
    HEADER + " " + HEADER.replace("\n", "\r\n") + FACTORY_FRAME,
    HEADER + " \r" + FACTORY_FRAME,
    HEADER + "\xa0" + FACTORY_FRAME,
    HEADER + " \u2028" + FACTORY_FRAME,
    HEADER + " a\u2028" + FACTORY_FRAME,
    " " + HEADER + " the ceiling of 12 job folders",
    " " + HEADER + FACTORY_FRAME + "\nDOCTOR FAULT",
    "DOCTOR FAULT " + HEADER + FACTORY_FRAME,
    "SWITCHED BACK to checkout " + HEADER + FACTORY_FRAME,
    HEADER + " SWITCHED BACK to checkout x\n" + FACTORY_FRAME,
    "under half the floor" + HEADER + FACTORY_FRAME,
    HEADER + " x\n" + HEADER + FACTORY_FRAME,
    HEADER + " x\nx" + HEADER + FACTORY_FRAME,
    HEADER + " x " + HEADER + "x\n " + HEADER + FACTORY_FRAME,
    " " + HEADER + " x",
    " " + HEADER + " ",
    "\t" + HEADER + "\t",
    " " + HEADER + " x\n y",
    " " + HEADER + " x\n y\n" + HEADER + " z",
    "  " + HEADER + "  x" + HEADER,
]


def diff_corpus(count, seed):
    rng = random.Random(seed)
    for _ in range(count):
        lines = [rng.choice(DIFF_TOKENS) for _ in range(rng.randint(0, 8))]
        text = rng.choice(("\n", "\n", "\r\n", "\r", "\n\n")).join(lines)
        if rng.random() < 0.7:
            text += "\n"
        yield text


class NestedDifferential(unittest.TestCase):
    def same(self, text):
        old, new = QUADRATIC_CHECKOUT_FAULT.search(text), bounded(text)
        self.assertEqual(span(new), span(old), repr(text))
        if old is not None:
            self.assertEqual((new.start(), new.end()), (old.start(), old.end()))

    def test_edges(self):
        for text in DIFF_EDGES:
            self.same(text)

    def test_seeded_corpus(self):
        count, seen = 200000, 0
        for text in diff_corpus(count, 11):
            self.same(text)
            seen += 1
        self.assertEqual(seen, count)

    def test_edges_that_end_inside_an_indented_line_return(self):
        for text in (" " + HEADER + " x", " " + HEADER + " ", "\t" + HEADER + "\t", " " + HEADER + " x\n y"):
            self.assertIsNone(bounded(text), repr(text))

    def test_seeded_corpus_finds_every_outcome(self):
        found = [QUADRATIC_CHECKOUT_FAULT.search(t) for t in diff_corpus(20000, 11)]
        texts = list(diff_corpus(20000, 11))
        hits = sum(m is not None for m in found)
        by_scan = sum(m is not None and m.group(0).startswith("Traceback") for m in found)
        later = sum(m is not None and m.group(0).startswith("Traceback") and t.find(HEADER) < m.start() for m, t in zip(found, texts))
        self.assertGreater(hits, 2000)
        self.assertLess(hits, 18000)
        self.assertGreater(by_scan, 300)
        self.assertGreater(later, 50)


if __name__ == "__main__":
    unittest.main()
