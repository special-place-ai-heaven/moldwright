# Review notes

A reviewer that answers `VERDICT: ACCEPT` owes one `EVIDENCE <n>:` line per ask of the Change
(issue #1693). The dispatcher counts those lines in the run's answer. When the answer falls short,
it also counts the lines of the one review note that the same run staged through the engine, and only
after the dispatcher has posted that note itself and read it back. A note anyone posts on the pull
request, a reviewer bot included, is never counted: the author of a comment does not prove which run
wrote it.

## Path

1. **Launch.** In `review_wait` the dispatcher sends the review with
   `reviewNote: {"head": <the 40-hex head>}` when the job has Change asks. The job keeps
   `review_head`; `ack_send` binds `review_run` to the run the send or its recovered intent receipt
   returned, and to nothing else.
2. **Boundary.** `send_message` in apps/ui and `POST /agents/:id/chat` in the engine accept only
   `{"head"}` (`reviewNoteRequestSchema` in `@moldwright/contracts`) and answer
   `invalid_review_note` otherwise, before any run starts. A caller cannot supply a body, a run, an
   agent or a session.
3. **Staging.** The engine gives that run alone the `stage_review_note` tool. The handler is bound to
   the run's context and its head. It refuses another head, an empty, oversized (over 30,000
   characters) or ill-formed body, and a body that holds one of the agent's secrets. The same body
   again changes nothing; a different body withdraws the note for the rest of the run. Staging lives
   in the run's memory only.
4. **Commit.** On a `done` run with a final answer and no open question, the engine writes the staged
   note to `runs.review_note_json` (system DB migration 13, `run-review-note`). Runs from before the
   migration read `null`: nothing is backfilled.
5. **Read.** `get_run` and the saved terminal reply of the fire carry `reviewNote: {head, body}`.
6. **Credit.** In `reviewing`, for an ACCEPT at the head with fewer EVIDENCE lines than asks,
   `review_note.Ledger.credit` requires all of these:
   - the fire is owned by the job, closed `done`, not pooled with another fire, and carries the
     saved terminal reply of `run`;
   - the run's agent is the assigned reviewer, and `review_run` is that run;
   - `review_head` is the head, and the note names the same head;
   - the note holds an EVIDENCE line for every ask.

   It then claims a `review_notes` receipt bound to the fire, run, job, agent, repository, pull
   request, head and the SHA-256 of the posted text. It posts the comment, reads it back by id,
   checks the pull request, the body and the head, and only then counts the note.

## Receipt states

| State | Meaning | Next pass |
|---|---|---|
| `claimed` | the post may or may not have happened | never posted again; not credited |
| `posted` | GitHub returned a comment id | read back again |
| `verified` | read back equal, head unchanged | read back again; credited |
| `refused` | other pull request, other body or moved head | never credited |

A receipt whose binding differs from the current run refuses it. A failure to read the comment or the
head leaves the receipt `posted` and the review asked again.

## For reviewers

- The trust root is the engine run record: whoever can write the engine system DB or answer as the
  engine can forge a note. The dispatcher trusts the engine at the same level for verdicts.
- The posted comment is a copy for people. Credit never comes from the pull request text alone.
- A second ACCEPT short of evidence still blocks the job (`review without evidence twice`).
