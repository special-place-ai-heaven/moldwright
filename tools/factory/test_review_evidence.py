import os, sys, unittest
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import proof
import test_dispatch as T

BODY = "\n".join([
    "PLAN READY (facts read on dev 1615836)",
    "**Depends on**: none",
    "**Worker**: coder",
    "**Files**",
    "- `a/b.py`",
    "- `a/test_b.py`",
    "**Test file**: `a/test_b.py`",
    "**Change**",
    "- first ask",
    "- second ask",
    "- third ask",
    "**Done-test**",
    "- t",
    "**Run**",
    "```",
    "cd a && run1",
    "```",
])


def evidence(n, text="shown"):
    return "\n".join("EVIDENCE %d: %s" % (k, text) for k in range(1, n + 1))


class Reader(unittest.TestCase):
    def test_the_ask_bullets_of_the_change_are_counted_by_the_proof_reader(self):
        self.assertEqual(proof.change_asks(BODY), ["first ask", "second ask", "third ask"])
        self.assertEqual(proof.change_asks(T.ready()), [])

    def test_the_change_asks_include_corrections_and_skip_fences(self):
        body = "\n".join(["**Change**", "- one", "```", "- not an ask", "```", "**Corrections**", "- two", "**Done-test**", "- t"])
        self.assertEqual(proof.change_asks(body), ["one", "two"])

    def test_evidence_counts_each_distinct_ask_number_once(self):
        out = "EVIDENCE 1: a\nEVIDENCE 1: again\nEVIDENCE 3: c\nnoise\nEVIDENCE 4: beyond the count"
        self.assertEqual(proof.evidence(out, 3), 2)


class Review(T.Base):
    def setUp(self):
        super().setUp()
        self.w.issues[0]["body"] = BODY

    def reasons(self):
        return [r[0] for r in self.w.rows("SELECT reason FROM transitions WHERE job=5 ORDER BY id")]

    def kinds(self):
        return [r[0] for r in self.w.rows("SELECT kind FROM failures WHERE job='5'")]

    def review_message(self):
        return [m for a, m, _ in self.w.sends if "One review" in m][-1]

    def test_the_review_brief_lists_each_ask_and_asks_one_evidence_line_for_each_above_the_verdict(self):
        self.to_review()
        msg = self.review_message()
        self.assertIn("The asks of the Change, in order:", msg)
        for n, text in enumerate(["first ask", "second ask", "third ask"], 1):
            self.assertIn("ASK %d: %s" % (n, text), msg)
        self.assertIn("EVIDENCE <n>: <what you ran or read and what it showed>", msg)
        self.assertIn("An ACCEPT with fewer EVIDENCE lines than asks is not an ACCEPT.", msg)

    def test_an_accept_with_an_evidence_line_for_every_ask_goes_to_the_checks(self):
        self.to_review()
        self.w.finish("r1", evidence(3) + "\nVERDICT: ACCEPT @abcdef1")
        self.tick()
        self.assertEqual(self.state(), "checks")

    def test_an_accept_short_of_evidence_is_asked_again_once_and_counted(self):
        self.to_review()
        self.w.finish("r1", evidence(2) + "\nVERDICT: ACCEPT @abcdef1")
        self.tick()
        self.assertEqual(self.state(), "review_wait")
        self.assertIn("accept with 2 of 3 evidence lines: asked again", self.reasons())
        self.assertIn("asked again", self.kinds())
        self.tick()
        self.w.finish("r1", evidence(3) + "\nVERDICT: ACCEPT @abcdef1")
        self.tick()
        self.assertEqual(self.state(), "checks")

    def test_a_second_accept_short_of_evidence_is_a_failed_review(self):
        self.to_review()
        self.w.finish("r1", evidence(2) + "\nVERDICT: ACCEPT @abcdef1")
        self.tick()
        self.tick()
        self.w.finish("r1", evidence(2) + "\nVERDICT: ACCEPT @abcdef1")
        self.tick()
        self.assertEqual(self.state(), "blocked")
        self.assertIn("blocked: review without evidence twice: accept with 2 of 3 evidence lines", self.reasons())
        self.assertIn("review without evidence", self.kinds())
        self.assertEqual(self.w.merges, [])

    def test_a_reject_needs_only_its_sentence(self):
        self.to_review()
        self.w.finish("r1", "VERDICT: REJECT @abcdef1: the test is wrong")
        self.tick()
        self.assertEqual(self.state(), "fix_wait")

    def test_a_job_with_no_change_bullets_needs_no_evidence(self):
        self.w.issues[0]["body"] = T.ready()
        self.to_review()
        self.assertNotIn("The asks of the Change", self.review_message())
        self.w.finish("r1", "VERDICT: ACCEPT @abcdef1")
        self.tick()
        self.assertEqual(self.state(), "checks")


HEAD40 = "abcdef1234567890" + "0" * 24
ACCEPT = "VERDICT: ACCEPT @abcdef1"


class Note(T.Base):
    def setUp(self):
        super().setUp()
        self.w.issues[0]["body"] = BODY
        self.w.head = HEAD40

    def note(self, n=3, head=HEAD40):
        return {"head": head, "body": "Checked the diff.\n" + evidence(n)}

    def reasons(self):
        return [r[0] for r in self.w.rows("SELECT reason FROM transitions WHERE job=5 ORDER BY id")]

    def receipts(self):
        return self.w.rows("SELECT run_id, head, pr, state, comment_id, why FROM review_notes")

    def job(self):
        return next(j for j in self.d.jobs() if j["issue"] == 5)

    def review_send(self):
        return [a for a in self.w.send_args if a["agentId"] == "r1"][-1]

    def test_the_review_launch_binds_the_note_to_the_head_and_the_brief_names_the_tool(self):
        self.to_review()
        self.assertEqual(self.review_send()["reviewNote"], {"head": HEAD40})
        msg = [m for a, m, _ in self.w.sends if "One review" in m][-1]
        self.assertIn("Only your answer, or the one note you stage with stage_review_note, counts; never a note you post yourself.", msg)

    def test_a_note_committed_by_the_assigned_reviewer_run_is_posted_read_back_and_credited(self):
        self.to_review()
        run = self.job()["run"]
        self.w.finish("r1", ACCEPT, note=self.note())
        self.tick()
        self.assertEqual(self.state(), "checks")
        [(cid, posted)] = self.w.comments_posted.items()
        self.assertTrue(posted["issue_url"].endswith("/repos/o/r/issues/%d" % self.job()["pr"]))
        self.assertEqual(posted["body"], "Dispatcher post of the review note staged by run %s of R1 at %s:\n\nChecked the diff.\n%s" % (run, HEAD40, evidence(3)))
        self.assertEqual(self.receipts(), [(run, HEAD40, self.job()["pr"], "verified", cid, None)])

    def test_a_replayed_credit_reads_the_same_comment_back_and_never_posts_twice(self):
        self.to_review()
        self.w.finish("r1", ACCEPT, note=self.note())
        self.tick()
        self.assertEqual(self.d.review_note_credit(self.job(), 3), (True, "comment 7001"))
        self.assertEqual(list(self.w.comments_posted), [7001])

    def test_a_receipt_bound_to_another_post_refuses_the_run(self):
        self.to_review()
        self.w.finish("r1", ACCEPT, note=self.note())
        self.tick()
        self.d.store.db.execute("UPDATE review_notes SET pr=99")
        self.assertEqual(self.d.review_note_credit(self.job(), 3), (False, "the review note receipt of this run is bound to another post"))

    def test_a_note_is_credited_only_to_the_acknowledged_run_of_the_assigned_reviewer(self):
        self.to_review()
        self.w.finish("r1", ACCEPT, note=self.note())
        self.tick()
        j = self.job()
        self.assertEqual(self.d.review_note_credit(dict(j, reviewer="r2"), 3), (False, "the run is not the assigned reviewer's"))
        self.assertEqual(self.d.review_note_credit(dict(j, review_run="run99"), 3)[0], False)
        self.assertEqual(self.d.review_note_credit(dict(j, review_head="0" * 40), 3)[0], False)
        self.assertEqual(self.d.review_note_credit(dict(j, run="run99"), 3)[0], False)

    def test_a_note_short_of_evidence_is_not_posted_and_the_review_is_asked_again(self):
        self.to_review()
        self.w.finish("r1", ACCEPT, note=self.note(2))
        self.tick()
        self.assertEqual(self.state(), "review_wait")
        self.assertIn("accept with 0 of 3 evidence lines: asked again; the staged review note carries 2 of 3 evidence lines", self.reasons())
        self.assertEqual(self.w.comments_posted, {})

    def test_a_note_for_another_head_is_not_posted_nor_credited(self):
        self.to_review()
        self.w.finish("r1", ACCEPT, note=self.note(head="1" * 40))
        self.tick()
        self.assertEqual(self.state(), "review_wait")
        self.assertEqual((self.w.comments_posted, self.receipts()), ({}, []))

    def test_a_note_from_a_run_launched_without_a_review_note_is_ignored(self):
        self.w.head = T.HEAD
        self.to_review()
        self.assertNotIn("reviewNote", self.review_send())
        self.w.finish("r1", ACCEPT, note=self.note(head=T.HEAD))
        self.tick()
        self.assertEqual(self.state(), "review_wait")
        self.assertEqual((self.w.comments_posted, self.receipts()), ({}, []))

    def test_evidence_in_a_pull_request_comment_is_never_counted(self):
        self.w.pr_comments = ["Review ACCEPT @%s: R1 ACCEPT @%s: looks right\n%s" % (HEAD40, HEAD40, evidence(3))]
        self.to_review()
        self.w.finish("r1", ACCEPT)
        self.tick()
        self.assertEqual(self.state(), "review_wait")
        self.assertIn("accept with 0 of 3 evidence lines: asked again", self.reasons())

    def test_an_unconfirmed_post_is_not_credited_and_never_posted_again(self):
        self.w.comment_post_error = "gh api failed: exit 1: HTTP 502"
        self.to_review()
        self.w.finish("r1", ACCEPT, note=self.note())
        self.tick()
        self.assertEqual(self.state(), "review_wait")
        self.assertIn("accept with 0 of 3 evidence lines: asked again; the review note post was not confirmed; it is not posted again", self.reasons())
        self.w.comment_post_error = None
        self.assertEqual(self.d.review_note_credit(self.job(), 3), (False, "an earlier post of this review note is unconfirmed; it is not posted again"))
        self.assertEqual(self.w.comments_posted, {})

    def test_a_post_that_reads_back_different_is_refused_for_good(self):
        self.w.comment_reads_as = "EVIDENCE 1: edited after the post"
        self.to_review()
        self.w.finish("r1", ACCEPT, note=self.note())
        self.tick()
        self.assertEqual(self.state(), "review_wait")
        self.assertEqual([r[3:] for r in self.receipts()], [("refused", 7001, "the posted review note reads back different from what was posted")])
        self.w.comment_reads_as = None
        self.assertEqual(self.d.review_note_credit(self.job(), 3)[0], False)

    def test_a_head_that_moves_while_the_note_is_posted_is_not_credited(self):
        self.w.head_after_post = "2" * 40
        self.to_review()
        self.w.finish("r1", ACCEPT, note=self.note())
        self.tick()
        self.assertEqual(self.state(), "review_wait")
        self.assertIn("accept with 0 of 3 evidence lines: asked again; the pull request head moved to 2222222", self.reasons())
        self.assertEqual(self.receipts()[0][3], "refused")

    def test_a_second_review_without_evidence_still_blocks_with_the_note_reason(self):
        self.to_review()
        self.w.finish("r1", ACCEPT, note=self.note(1))
        self.tick()
        self.tick()
        self.w.finish("r1", ACCEPT, note=self.note(1))
        self.tick()
        self.assertEqual(self.state(), "blocked")
        self.assertIn("blocked: review without evidence twice: accept with 0 of 3 evidence lines; the staged review note carries 1 of 3 evidence lines", self.reasons())
        self.assertEqual(self.w.comments_posted, {})


if __name__ == "__main__":
    unittest.main()
