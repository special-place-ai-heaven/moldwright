# research: the record shape and its lifecycle

A record library. The repeating unit is one research session: a design, a plan, a review, a
measurement or a read of outside work.

## A record

- Folder `docs/research/<YYYY-MM-DD>-<slug>/`, dated by the day the session started.
- `CONTEXT.md` is the record card, copied from `docs/_templates/research-record/CONTEXT.md`:
  frontmatter `title`, `description` (one line), `status`, then the start file, the other
  files and the evidence for the status.
- The notes themselves sit beside the card, in any number and shape the session needs. A record
  may hold its own shelf (`2026-11-20-code-review/findings/`, catalogued by its `LEDGER.md`).

## Status

One `status:` line in the card, nowhere else.

| status | meaning |
|---|---|
| `open` | draft, plan or work in progress; no decision yet |
| `decided` | approved by the owner, not built |
| `shipped` | built; the card names the PR or the remaining owner step |
| `reference` | a report, inventory, measurement or read of outside work, kept for reading |
| `superseded` | replaced; the card links the record that replaces it |

A status nobody stated in the record stays `open` and its card says "not stated in the record".

## Adding a record

1. Copy `docs/_templates/research-record/` to `docs/research/<YYYY-MM-DD>-<slug>/`.
2. Fill the card, write the notes beside it.
3. Run `python -I docs/_tools/index.py docs/research`.

## Check

`python -I docs/_tools/links.py docs` passes, and `docs/research/_index.md` lists every record.
