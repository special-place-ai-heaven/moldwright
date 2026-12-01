import hashlib, json, re

import proof
import stops

HEAD = re.compile(r"[0-9a-f]{40}")
MAX_CHARS = 30000
BINDING = ("fire_id", "run_id", "job", "agent", "repo", "pr", "head", "body_sha256")


def launch_head(j):
    head = j.get("head")
    if not proof.change_asks(j.get("body")) or not isinstance(head, str) or not HEAD.fullmatch(head):
        return None
    return head


def committed(reply, head):
    note = reply.get("reviewNote") if isinstance(reply, dict) else None
    if not isinstance(note, dict) or set(note) != {"head", "body"} or note["head"] != head:
        return None
    body = note["body"]
    if not isinstance(body, str) or not 0 < len(body) <= MAX_CHARS:
        return None
    return body


def posted_text(run, name, head, body):
    text = "\n".join(line.rstrip() for line in body.replace("\r\n", "\n").replace("\r", "\n").split("\n")).strip()
    return "Dispatcher post of the review note staged by run %s of %s at %s:\n\n%s" % (run, name, head, text)


def sha256(text):
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


def receipt(store, fire_id, run):
    return store.db.execute("SELECT * FROM review_notes WHERE fire_id=? OR run_id=?", (fire_id, run)).fetchall()


class Ledger:
    def __init__(self, store, gh, gh_error, repo, now):
        self.store, self.gh, self.gh_error, self.repo, self.now = store, gh, gh_error, repo, now

    def credit(self, j, fire, name, asks):
        reply = stops.saved_terminal(fire, j)
        head, run = j.get("head"), j.get("run")
        if not reply or reply.get("status") != "done" or fire["status"] != "done" or fire["run_id"] != run:
            return False, "the reviewer run has no saved terminal reply"
        if j.get("agent") != j.get("reviewer") or fire["agent_id"] != j.get("agent"):
            return False, "the run is not the assigned reviewer's"
        if not launch_head(j) or j.get("review_head") != head or j.get("review_run") != run:
            return False, "the run was not launched and acknowledged for a review note at this head"
        body = committed(reply, head)
        if body is None:
            return False, None
        got = proof.evidence(body, asks)
        if got < asks:
            return False, "the staged review note carries %d of %d evidence lines" % (got, asks)
        text = posted_text(run, name, head, body)
        want = {"fire_id": fire["id"], "run_id": run, "job": str(j["issue"]), "agent": j["agent"], "repo": self.repo,
                "pr": int(j["pr"]), "head": head, "body_sha256": sha256(text)}
        with self.store._tx():
            before = receipt(self.store, fire["id"], run)
            if any({k: r[k] for k in BINDING} != want for r in before):
                return False, "the review note receipt of this run is bound to another post"
            if not before:
                self.store.db.execute("INSERT INTO review_notes(%s, state, at) VALUES(%s, 'claimed', ?)" % (
                    ",".join(BINDING), ",".join("?" * len(BINDING))), (*[want[k] for k in BINDING], self.now()))
        row = receipt(self.store, fire["id"], run)[0]
        if row["state"] == "refused":
            return False, "the review note post was refused before: %s" % row["why"]
        if row["state"] == "claimed" and before:
            return False, "an earlier post of this review note is unconfirmed; it is not posted again"
        cid = row["comment_id"] if row["state"] != "claimed" else self.post(want["pr"], text)
        if cid is None:
            return False, "the review note post was not confirmed; it is not posted again"
        self.mark(fire["id"], "posted", None, cid)
        why, final = self.readback(want["pr"], cid, text, head)
        if why:
            if final:
                self.mark(fire["id"], "refused", why)
            return False, why
        self.mark(fire["id"], "verified", None)
        return True, "comment %d" % cid

    def mark(self, fire_id, state, why, cid=None):
        self.store.db.execute("UPDATE review_notes SET state=?, why=?, comment_id=COALESCE(comment_id, ?) WHERE fire_id=? AND state<>'refused'",
                              (state, why, cid, fire_id))

    def post(self, pr, text):
        try:
            made = json.loads(self.gh(["api", "-X", "POST", "repos/%s/issues/%d/comments" % (self.repo, pr), "-f", "body=" + text]))
        except (self.gh_error, ValueError):
            return None
        return made["id"] if isinstance(made, dict) and type(made.get("id")) is int and made["id"] > 0 else None

    def readback(self, pr, cid, text, head):
        try:
            got = json.loads(self.gh(["api", "repos/%s/issues/comments/%d" % (self.repo, cid)]))
        except (self.gh_error, ValueError):
            return "the posted review note could not be read back", False
        url = got.get("issue_url") if isinstance(got, dict) else None
        if not isinstance(url, str) or not url.lower().endswith("/repos/%s/issues/%d" % (self.repo.lower(), pr)):
            return "the posted review note is not on pull request #%d" % pr, True
        if got.get("id") != cid or got.get("body") != text:
            return "the posted review note reads back different from what was posted", True
        try:
            now_head = json.loads(self.gh(["pr", "view", str(pr), "-R", self.repo, "--json", "headRefOid"]))["headRefOid"]
        except (self.gh_error, ValueError, KeyError, TypeError):
            return "the pull request head could not be read", False
        if now_head != head:
            return "the pull request head moved to %s" % str(now_head)[:7], True
        return None, True
