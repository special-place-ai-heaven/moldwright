# docs: entry and routing

Moldwright's written knowledge: two runbooks and a library of research records. This file routes;
it holds no content.

| You need | Go to |
|---|---|
| Deploy or update the VPS | [deploy.md](deploy.md) |
| What Reconnect does for each MCP provider | [mcp-reconnect.md](mcp-reconnect.md) |
| Find a past research session, design or review | [research/_index.md](research/_index.md) |
| How a research record is shaped, its statuses, how to add one | [research/CONTEXT.md](research/CONTEXT.md) |
| Start a new research record | copy [_templates/research-record/](_templates/research-record/CONTEXT.md) |

## Layout

- `research/<YYYY-MM-DD-slug>/`: one record per research session. Its `CONTEXT.md` is the record
  card (title, description, status, start file).
- `research/_index.md`: generated from the cards. Never edit it by hand.
- `_templates/`: stamps for new records. `_tools/`: the index and link checker.

## Commands (run from the repository root)

- Rebuild the index: `python -I docs/_tools/index.py docs/research`
- Check every link and path resolves: `python -I docs/_tools/links.py docs`

## Rules kept on purpose

- Record folders never move or rename. `tools/factory/snapshot.py` routes the `docs/research`
  prefix to the design department, factory plan fixtures cite record paths, and records link
  each other by full `docs/research/...` paths.
- One home per fact: a record links to another record instead of copying it.
