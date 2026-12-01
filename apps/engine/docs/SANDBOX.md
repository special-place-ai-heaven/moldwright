# Coworker sandbox

Operator steps: `deploy/vps/SANDBOX.md`. Callers: `rerun sandbox-selftest`, the boot status check (selftest and
secret probe), `openSandbox` (shell, tool_install, stdio MCP, Claude, vision and Codex spawns) and `rerun sandbox-d9`.

## Launcher (`apps/engine/sandbox/mw-sbx.c`)

Installed as `/usr/local/libexec/mw-sbx`, `root:rerun 0750`, file caps `cap_kill,cap_setuid,cap_setgid=ep`. Every
constant (uid/gid 10002, bwrap and probe paths, `/data`) is compiled in; nothing comes from env or argv.
Modes: `mw-sbx --selftest` or `mw-sbx -- <cmd> [args...]`. Sequence:

1. `close_range(3, ~0U, 0)` first, so no descriptor of the engine (sockets, database files) reaches the
   sandbox, whatever the caller leaked.
2. `umask(0002)`, check the mode, copy then unset `MW_SBX_SPEC`.
3. Run mode: parse and check the spec, and pin every source by fd (below), as rerun before the uid
   drop. Selftest mode: record the inodes of the six `/proc/self/ns/*` before the uid drop, so the
   probe can prove it got new ones.
4. Fork. The parent becomes the supervisor and keeps the engine's uid, so the engine can always signal
   it: it closes stdin, stdout and every fd from 3, keeps only `CAP_KILL` (capset, then
   `PR_SET_NO_NEW_PRIVS`), waits for the child and exits with its status (128+signal when the child was
   signalled). `CAP_KILL` is what makes a stop work: the kernel sends a parent-death signal with the same
   permission check as `kill()` (`kernel/exit.c` calls `group_send_sig_info`, which runs
   `check_kill_permission` against the dying parent), so a supervisor without it, at another uid than
   bwrap, could die without bwrap ever getting its `SIGKILL`. Killing the supervisor sends `SIGKILL` to
   bwrap, whose `--die-with-parent` then takes down the whole sandbox. The child goes on below.
5. `setgroups([10002])`, `setresgid`, `setresuid` to 10002, then `capset` all-zero. The capset is
   required: going from 1000 to 10002 never passes through uid 0, so the kernel keeps the file caps in
   the permitted set. `PR_SET_NO_NEW_PRIVS` comes after the capset. Then `PR_SET_PDEATHSIG(SIGKILL)`
   (after the id switch, which would clear it) and a refusal if `getppid()` is no longer the supervisor.
6. Check the verifier binary (below), then assert the result (uids, gids, groups, empty caps, NNP=1,
   fds 3 to 3+n-1 are exactly the n bind fds in spec order and inheritable, fd 3+n is closed), then
   `execve` bwrap with the scrubbed environment (below).

Exit 125 with one stderr line `mw-sbx: refused: <step>: <detail>` means refused. A caller never retries
a refused command without the sandbox; there is no plain-exec fallback.

## Spec (`MW_SBX_SPEC`)

Lines `ro <path>`, `rw <path>`, `cwd <path>`, `env <NAME>`, one space, empty lines ignored; at most 64
bind lines, one cwd, 128 env lines, each line under 4096 bytes. `env` is described under Environment below.
A path must be absolute and canonical (no symlinks, `.`, `..`, `//`, trailing `/`, checked by the pinning
below), not `/`, and not in `/proc`, `/sys`, `/dev`, `/run`, `/root`, `/boot`, `/tmp`, `/home` or `/var`
(`/var/tmp` would be state shared across sandboxes). Under `/data` only these trees are allowed: `/data/agents/<id>/workspace`,
`/data/mcp-cwd/<id>`, `/data/work/wt/<id>`, `/data/sbx-home/<id>`,
`/data/mcp-packages`, `/data/shared`, `/data/tools/bin`, `/data/tools/everos-mcp`,
`/data/tools/uv-python`. The `<id>` trees allow the segment and anything below it; the bare roots
(`/data/work`, `/data/work/wt`, `/data/sbx-home`) stay refused. The roots are
constants at the top of `mw-sbx.c`. `/data/work/repos` is engine-only (BRUCE callermap item 2): the
root and everything below it is refused for `ro`, `rw` and `cwd` with `path is engine-only`, checked
before the `/data` allow-list. The shared clones there hold factory git and every job's history; jobs
use standalone clones under `/data/work/wt`, so no coworker shape needs them. Agent folders, `.env` files, connections and the databases stay out.

Bind order matters: bwrap applies the binds in spec order, so a later bind hides whatever an earlier
one put at or below its path. A nested line must therefore come after its parent; a bind that sits at
or below a later bind (including an exact duplicate) is refused as
`mw-sbx: refused: spec: bind is shadowed by a later bind: <path>`.

A nested bind (one that sits below an earlier bind) is refused unless its immediate parent directory, the
path up to its last `/`, is exactly the path of an earlier bind:
`mw-sbx: refused: spec: nested bind's parent is not a bind: <path>`. A bind below no other bind is
exempt. The reason (BRUCE triage F2): the kernel refuses to rename a mountpoint (EBUSY) but not an
ancestor of one. With `rw <wt>` then `ro <wt>/.git/objects/info`, the coworker can rename `.git/objects`
away on the host tree, the ro mount goes with it, and a fresh `objects/info` takes its place, which an
engine git outside the sandbox would then read. When the parent is itself a bind it is a mountpoint too,
and by the same rule so is its parent, up to a top-level bind: no directory of the host tree between a
nested bind and its top-level bind can be renamed. What sits above a top-level bind is bwrap's private
root, not the host tree.

`rw` is refused under `/app`, `/data/tools`, `/data/mcp-packages`, `/usr` and `/etc` (`RO_ONLY`): the
coworker may read the engine, the tools, the system and the config, never change them. `/usr` covers
`/usr/local` and the verifier in `/usr/local/libexec`.

### Source pinning (BRUCE ruling A on #1848 N1)

A path that passes the string policy above is then opened, never resolved by name again: the check and
the bind must name the same object, or a coworker that can write the same tree could swap a component
for a symlink between them and redirect the bind into another job's tree. `pin_source` in `mw-sbx.c`:

- refuses a relative path;
- opens it with `openat2(AT_FDCWD, path, O_PATH|O_NOFOLLOW, RESOLVE_NO_SYMLINKS|RESOLVE_NO_MAGICLINKS)`,
  with no `O_CLOEXEC` because bwrap needs the fd. ENOSYS or EPERM refuses (`openat2 is not available or
  blocked (<errno>)`: EPERM is what a seccomp profile without `openat2` returns, LINUS N4), ELOOP refuses (`path has a symlink component`), any other error refuses (`path does not resolve (<errno>)`).
  There is no `realpath` and no fallback of any kind;
- reads `/proc/self/fd/N` back and requires it to equal the spec path byte for byte (a buffer of
  `PATH_MAX + 1` that comes back full is a mismatch), else `path is not canonical`. `..` and `.` are
  allowed by openat2 itself; this comparison is what refuses them;
- checks the `fstat` type against the bind kind: the egress kind `/run/mw-sbx/<id>` must be a
  directory (the socket lives inside it, see below), every other `ro`/`rw` bind a directory or a regular
  file, a `cwd` path a directory. A trailing symlink is opened as the link itself by `O_NOFOLLOW` and is
  refused here, like a fifo, a device or a socket (`path type does not match the bind kind`);
- for the egress kind only, refuses a directory owned by uid 10002 (`egress dir is owned by the sandbox
  uid`) or with a group or other write bit (`egress dir is writable by group or others`): the engine
  creates it `0750`, and a directory the coworker could write would let it plant a second socket (BRUCE
  H-1 on #1849);
- keeps the fd and its `st_dev`/`st_ino`. A `cwd` path (other than the literal `/tmp`) is pinned the same
  way and its fd is closed at once.

The ruling text asked for a socket type on the egress kind; the egress contract here binds the
directory that holds the socket (and the probe relies on that directory being read-only), so the kind
is pinned as a directory instead. A regular file, fifo or socket at `/run/mw-sbx/<id>` is refused.

bwrap gets `--bind-fd N <path>` / `--ro-bind-fd N <path>` instead of `--bind`. bwrap resolves
`/proc/self/fd/N`, mounts it, compares `fstat(fd)` with `lstat(dest)` and dies with exit 1
(`Race condition binding dirfd`) on a mismatch, then closes the fd. Every other fd the launcher opens is
`O_CLOEXEC` or closed, so the bind fds are the only fds bwrap inherits beyond 0-2, and the probe asserts
the command sees only 0, 1 and 2.

The image build asserts its bwrap lists both `--bind-fd FD DEST` and `--ro-bind-fd FD DEST` in
`bwrap --help` and fails otherwise. If a bwrap without them ever runs, every bind step of the selftest
fails with the reason `the image's bwrap does not support --bind-fd: ...`.

cwd must be `/tmp` or under a bound path. `/tmp` is accepted as the exact value only: it is the fresh
tmpfs from the fixed flags and the default cwd, not the host `/tmp`, which stays forbidden as a bind.

### Egress socket (`/run/mw-sbx/<id>`)

The one exception to the `/run` ban is `ro /run/mw-sbx/<id>`, exactly one segment: not `/run/mw-sbx`
itself, nothing below the segment, and never `rw`. The engine hands the sandbox a unix socket this way.
`connect()` on a socket inside a read-only bind still works (EROFS only covers creating, writing and
renaming files), so the coworker can reach the socket but cannot plant a file or a second socket beside
it.

- The image creates `/run/mw-sbx` as `rerun:rerun 0711`: the coworker can traverse it but not list it.
- Per spawn the engine creates `<id>` with mode `0750`, group 10002, and the socket with mode `0660`,
  group 10002, then removes both after the spawn.
- The engine holds `<id>` open (`O_DIRECTORY | O_NOFOLLOW`) for the spawn, sets its mode and group and binds each socket through
  `/proc/self/fd/<fd>/<name>`, so the bound path stays under the 108-byte `sun_path` limit at any run root
  depth and lands in the directory the engine created. It closes the fd after every relay has closed (F-370).
- The engine must `lstat` `/run/mw-sbx` at boot (a directory, not a symlink, owned by rerun, mode
  `0711`) before using it: a tmpfs mounted on `/run` at run time would hide the image's directory.

### Git worktree (C12)

Job worktree grants are disabled in this release and fail closed (GROVE-0f08). `openSandbox` emits no
spec line for a job worktree (`<wt>`, `<wt>/.git` or anything below it) and binds no `/data/work` and no
extra root. When the run has a `jobRef` and a job worktree exists for it, the spawn is refused before
anything is prepared or launched: `legacy_worktree` ("legacy worktree") when `<wt>/.git` is a gitlink
file, `worktree_grants_disabled` otherwise. This holds for every kind: `shell_exec` and `tool_install`
pass the run's lineage, and so do Claude runs, vision and both Codex models (`lineage` in
`ResolveModelOptions` / `CliModelOptions`, set from the run context by the loop), so a Claude or Codex
run on a job worktree spawns nothing either. Spawns without a `jobRef` (agent workspace, MCP cwd,
`/data/shared`) are unchanged.

A later change that enables the grants must emit, in this order:

1. `rw <wt>`
2. `rw <wt>/.git`: a bind on top of the first makes `.git` a mountpoint, so the coworker cannot rename
   or remove it (`rename` and `rmdir` fail with EBUSY) while it can still write inside it.
3. `ro` for `<wt>/.git/config`, `<wt>/.git/hooks` and `<wt>/.git/info`: writes there fail with EROFS,
   and their parent `.git` is a bind, so none of them can be renamed away.
4. `rw <wt>/.git/objects`, then `ro <wt>/.git/objects/info` (a directory bind): git still writes objects,
   `objects` cannot be renamed (EBUSY) and `objects/info`, which holds `alternates`, cannot be written,
   renamed or replaced. The earlier `ro` file bind on `objects/info/alternates` is gone: its parent
   `objects/info` was not a bind, so renaming it moved the ro file away (BRUCE triage F2), and the
   parent rule above now refuses that line.

A bind needs a source, so that change must also make sure `.git/hooks`, `.git/info`, `.git/objects` and
`.git/objects/info` exist before the spawn. The removed `prepareJobTree` created `.git/hooks`, `.git/info`
and `.git/objects/info` when they were missing (and `.git/objects` too), each as an engine-owned
directory; it never created `.git/config`. A gitlink `.git` (a file pointing elsewhere, not a directory)
stays refused. That change must also refuse, as `prepareJobTree` did, a missing `.git` (not a git
checkout), and a `.git`, `.git/config`, `.git/hooks`, `.git/info`, `.git/objects` or `.git/objects/info`
that is a symlink or not engine-owned, opening each without following symlinks. On `.git/config`,
`.git/hooks`, `.git/info`, `.git/objects/info` and everything below them it must strip the coworker's
access entries instead of granting them, then drop group and other write after the access lists (setfacl
recomputes the mask), as `prepareJobTree` did. It must also refuse, as `prepareJobTree` did, a job folder
`<job>` that is not canonical (its realpath is not the path itself), not exactly two levels below a
configured extra root, or under an extra root that is or holds the data dir, and a spawn when the sandbox
user is absent; open the extra root and then each of the two components below it with
`O_RDONLY|O_DIRECTORY|O_NOFOLLOW`, refusing when one is not a real directory; fail closed unless every
access entry was set; and change nothing above `<job>`. The C12.1 selftest step (below) proves the EBUSY
and EROFS results on the real kernel.

### Job-scoped roots (C14)

- Boot ladder (data-dir step v11, `PERMISSIONS_DATA_VERSION` 11): extra roots are no longer opened. A
  root that is or holds the data dir is skipped and logged. Every other root and each `<folder>` below it
  become `0711`, and every `u:10002` / `d:u:10002` entry is removed from the whole tree, symlinks not
  followed. The ladder creates `/data/work` and `/data/sbx-home` (`0711`) when missing; on `/data/work`,
  `/data/work/repos` and `/data/sbx-home` it drops group and other write and the coworker entries, without
  recursing. Step v10 stays as shipped, so a fresh install walks twice.
- Job worktree grants are disabled (C12), so there is no per-job grant step: the spawn path refuses a job
  worktree with `worktree_grants_disabled`, or `legacy_worktree` when its `.git` is a gitlink file.
- Every per-spawn access change (`prepareSandboxRoot`) walks pinned descriptors: the root
  is opened `O_DIRECTORY|O_NOFOLLOW`, each entry `O_PATH|O_NOFOLLOW` through `/proc/self/fd/<dir>/<name>`,
  and setfacl gets the descriptors (200 per call) as `/proc/self/fd/3...`, so a folder swapped for a
  symlink mid-walk cannot redirect it. Entries owned by uid 10002 are skipped (they inherit the default
  entries); files with several links get no entry.
- Boot check, before the prepared record: `/data/work`, `/data/work/repos`, `/data/sbx-home` and any extra
  root under `/data`, when present, must be a real directory, not group- or other-writable, with no
  coworker entry (`permissions_not_prepared`). `/run/mw-sbx` must be a real directory owned by the engine
  with mode `0711` (`selftest_failed`, "the egress directory is not set up").

## Environment

The engine builds the child environment from a keep-list, never from its own environment minus a
deny-list (`sandboxChildEnv` in `src/sandbox/sandbox-env.ts`): `LANG`, `TERM`, `TZ` and `LC_*` from the
engine; the coworker's own configured variables that pass `isSpawnRefusedEnvKey` (`isMcpRefusedEnv` for a
stdio MCP server, which also admits the `MCP_ONLY_ENV_VALUES` pairs); `CODEX_HOME` for `codex`; then the
fixed `PATH` (`/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin`), `HOME=/tmp/home`,
`TMPDIR=/tmp`, the caches under `/tmp`, every proxy variable pointing at `127.0.0.1:3128` and
`GIT_TERMINAL_PROMPT=0` (`SANDBOX_ENV`). The engine locale passes the name and URL checks below; the
coworker's variables and `CODEX_HOME` pass those checks and the value check; the `SANDBOX_ENV` entries
are set last with their fixed values and are never filtered, so an agent value that equals one of them
(`127.0.0.1,localhost`, the proxy URL) cannot strip networking, and an agent `LANG` that fails a check
leaves the engine's `LANG` in place. Being a name the launcher keeps (`PATH`, `HOME`, `LANG`, `TERM`,
`TZ`, `LC_*`) lets nothing through on its own: `LC_API_TOKEN` or an `LC_DB_URL` with userinfo is dropped
like any other name. Every name that fails is dropped from the child env, not only left without an `env`
line. A name may reach the sandbox (`mayReachSandbox`, one predicate for the env and for the spec) when
it matches `[A-Za-z_][A-Za-z0-9_]*`, is not on the launcher's deny list below, is not a secret name, and
its value carries no URL credential. A secret name (`isSecretEnvName` in `src/agents/shared-env.ts`) is any name the shared `SECRET_NAME`
pattern of `src/agents/shared-env.ts` matches (it contains `TOKEN`, `KEY`, `SECRET`, `PASSWORD`, `AUTH`,
`COOKIE`, `DSN` or `DATABASE_URL`, case-insensitively), and any name that, upper-cased, starts with `AWS_`,
`OPENAI_`, `ANTHROPIC_`, `GIT_SSH`, `GIT_CREDENTIAL_`, `GIT_CONFIG` or `MW_SBX_`, is `GIT_ASKPASS`,
`SSH_ASKPASS` or `GOOGLE_APPLICATION_CREDENTIALS`, ends in `PAT` as a whole word (`(^|_)PAT$`, so
`GITHUB_PAT` but not `XPAT`), contains `PASSW` (GROVE-20d3, BRUCE_MW-1855 B-1, GROVE-16563) or contains
`WEBHOOK` (`SLACK_WEBHOOK_URL`, `DISCORD_WEBHOOK`; F-204). Whatever
the name, a value carries a URL credential when it holds userinfo with or without `//`
(`scheme://u:pw@`, `scheme://tok@`, `scheme://:pw@`, a bare `user:pw@host:6379` or `:pw@host:6379`, a
password holding `/` as in `u:pa/ss@host`), or when any `<scheme>://` URL found anywhere in it
(`jdbc:postgresql://...`, after leading spaces, inside JSON) has a username or password,
cannot be parsed, or has a query or fragment parameter whose name contains, case-insensitively, `token`,
`key`, `secret`, `pass`, `pwd`, `auth`, `sig` or `credential` (`X-Amz-Signature`, `X-Amz-Credential`,
`X-Goog-Signature`, `#access_token=`). A URL found in a value ends at whitespace, a quote (`"`, `'`,
`` ` ``), a comma, `;`, `<`, `>`, `(`, `)`, `[`, `]`, `{`, `}` or `|`, so each of two URLs with no space
between them (`https://x,https://y/?token=t`, a JSON object of URLs) is judged on its own; a bracketed IPv6
host is cut at `[` and fails closed. Each URL is also judged from its scheme to the next whitespace, an
MCP `url` field and a launch part that starts with a scheme are judged whole, and the secret value match
runs on the value as written and once decoded, so `https://x/?ids=1,2&access_token=t` and a
percent-encoded stored secret are refused (B1, B2). A value holding a `%XX` escape is decoded once with
`decodeURIComponent` and the decoded text is checked again with the same rules (not decoded a second
time), so `https://x/?next=https%3A%2F%2Fu%3Apw%40h` is dropped; a value that fails to decode is dropped.
A `_URL` name is also judged on its whole value, so a value that is
not a valid URL fails closed. An email address, `git@host:org/repo` and a path such as
`https://host/@user` are not userinfo; `host:port/@path` is, and is dropped (F-200). So no token reaches a sandboxed child, the
coworker's own API keys included, and `CLAUDE_CODE_OAUTH_TOKEN`, `ANTHROPIC_API_KEY` and `OPENAI_API_KEY`
neither.

Of the `RERUN_*` names, only `RERUN_WORKSPACE` and the session labels (`LABEL_ENV_NAMES` in `agents/session-labels.ts`) may
reach the sandbox, and only with the value the engine set: `agentProcessEnv` and `withEngineOwnedEnv` drop
every `RERUN_*` name of the coworker's settings and of an MCP server's declared env, so a label the engine
leaves unset is absent. `RERUN_AGENT_DB` and `RERUN_SHARED_DB` never reach one: `agent.db`
stays engine-private in `data/` and `shared.db` in `shared-db/`, which no sandbox mounts, and their data
goes through the `db_*` and `shared_db_*` tools.

The names are not the only filter. Every spawn also drops any variable, whatever its name, whose value
contains one of the agent's secret values (`agentSecretValues` in `src/agents/shared-env.ts`): the values
of the coworker's own `.env`, of the env of its resolved connection (`agent.resolved.connection.env`), of
the `shared.env` entries whose name is a secret name (`isSecretEnvName`, so a shared `GITHUB_PAT`,
`DB_PASSWD` or `AWS_*` counts), and the stored MCP OAuth tokens and client secrets, each at least 8
characters long. `sandboxChildEnv` and `envSpecLines` take that list and apply the same check per entry,
so a secret copied under a benign name (`MY_SETTING=<the API key>`), with text around it
(`Bearer <the API key>`, a trailing space, a JSON header) is dropped from the child env and gets no `env`
line. Since a match is on containment, an agent value of 8 or more characters that is part of an engine
value (a workspace path, say) also drops that variable. A stdio MCP server's own `server.env` goes
through the same filter: an entry that maps a secret value onto a benign name never reaches the server.
Its command and resolved arguments cannot be filtered, so `openSandbox` refuses to start a stdio MCP
server whose command or any argument contains an agent secret value, with an error that names the
server and never the value. Every caller of `agentMcpSpawn` passes the agent with its `resolved`
model (the type requires it, `null` when there is none), so the MCP status and tool-list routes filter the
connection's values as a run does.

### MCP launch check (F-199)

`openSandbox` covers only the servers the engine spawns itself. A Codex run hands its servers to the
Codex app-server, which starts them in its own sandbox, and a Claude run used to hand a stdio server to
the Claude CLI when its engine relay failed. Every route therefore goes through one check,
`mcpLaunchCheck` in `src/sandbox/sandbox-env.ts`, and every launch path takes only the type it returns,
`LaunchableMcpServer`. The brand symbol is not exported, so a raw `McpServer` does not type-check on a launch
path and there is no cast to the brand. The producer is `prepareMcpServer` (`src/tools/mcp.ts`), which
calls the check as its last step with `launchSecretValues(agent)`. Its users are `preparedMcpServers`
(run), `probeMcp` (status route, `mcp_register`, `mcp_status`, sign-in, `rerun mcp status`) and the
tool-list route. The consumers are `openMcpClient`, `acquireMcp`, `agentMcpSpawn`,
`SandboxRequest.mcpServer`, `withPooledRelays`, `claudeMcpConfig` and `codexMcpConfig`. `rerun sandbox-d9`
builds its test server through `d9McpServer`, which runs the same check.

The check:

- refuses the server when its name, command, any argument, its url or a picked tool name holds a secret
  value, or when its name, command, an argument, its url or a picked tool name carries URL credentials (`valueCarriesUrlCredentials`:
  userinfo, or a query or fragment parameter whose name is a secret name). The url gets the value test too,
  so a secret in a parameter with a benign name or in the path is refused.
- drops every env entry that fails the sandbox env rule (`passesSecretChecks`).
- keeps headers as they are. A declared `${VAR}` header is not bound to its origin (F-073).

A refusal is an `McpLaunchRefusedError` (code `launch_refused_secret`). It names the server and the field
(`name`, `command`, `arg <n>`, `url`, `tool <n>`), never the value, and leaves out the server name when the
name itself is the field.
- `probeMcp` returns it as a `config_error` with that code, so the status route shows why the server did
  not start.
- The tool-list route answers 409.
- A run leaves the server out with a warning that carries the same name and field.
- The config writers (`mcp_register`, `PATCH /agents/:id/mcp-servers` for its upserts, the Enable route, `rerun mcp set-all` per coworker) run the same check on the entry being written through `mcpWriteRefusal` (`src/tools/mcp.ts`) and do not write it; rows already stored stay and are refused at launch.
- When any upsert of a `PATCH /agents/:id/mcp-servers` is refused, that request writes its accepted upserts and skips its `remove` list, so a rename to a refused entry keeps the old server and its sign-in.

The returned server is frozen, along with its `args`, `env`, `headers` and `tools`. Neither CLI gets a
server's command, args, env, url or headers: `claudeMcpConfig` and `codexMcpConfig` hand each CLI only the
engine relay of a server, and leave out a server the engine holds no relay for. `withPooledRelays` drops a
stdio server whose relay could not start.

### Short secret values (F-201)

Containment stays limited to values of 8 or more characters, because shorter agent values ("true",
"3000") sit inside ordinary values. `shortSecretValues(agent)` (`src/agents/shared-env.ts`) adds the
values of 4 to 7 characters held under a secret name: the coworker's `.env`, the connection env,
`shared.env` and the stored MCP tokens. `holdsSecretValue` matches those by exact equality only, so an env
value, command, argument or url equal to one of them is dropped or refused, while a value that merely
contains it is kept. `requestEnv` (every sandbox spawn) and the launch check both use
`launchSecretValues`, the union of the two lists. A short value under a benign name is not a secret value.
A secret-named entry whose value is ordinary (`AUTH_ENABLED=true`) makes every env value exactly equal to
it drop from every sandboxed child. Values under 4 characters are out of scope.

`MW_SBX_SPEC`
carries one `env <NAME>` line (`envSpecLines`) for every name of the child env that may reach the sandbox
and that the launcher would otherwise drop, after the bind lines and before `cwd`. Only the coworker's own
names count against its 64: the engine's (the `SANDBOX_ENV` defaults, the kind's own such as `CODEX_HOME`,
and `RERUN_*`) never push a start over. More than 64 coworker names, or more than the launcher's 128 lines
in all, fail closed before anything spawns: `openSandbox`'s `env()` throws `launcher_refused`.

The prelude takes the run dir and the bridge ports as its first two arguments, never from the
environment: `mw-sbx -- /bin/sh -c <prelude> mw-sbx <run dir> <ports, comma separated, or empty>
<command> <args>`, and the prelude shifts them off before `exec "$@"`. They are not secrets; keeping them
out of the environment means no engine name has to pass the launcher's keep-list for the prelude.

No git credential reaches a sandboxed child (GROVE-afb3): the engine's GitHub credential helper
(`engineGitEnv`) stays on unsandboxed engine spawns only, and the coworker's `GH_TOKEN`,
`GITHUB_TOKEN`, `GH_ENTERPRISE_TOKEN`, `SSH_ASKPASS`, `GIT_ASKPASS`, `GIT_SSH`, `GIT_SSH_COMMAND`,
`GIT_CREDENTIAL_*` and every `GIT_CONFIG*` name are dropped, for a stdio MCP server too. Since the secret
name filter above (GROVE-20d3), a sandboxed stdio MCP server gets no token at all: `GITHUB_PERSONAL_ACCESS_TOKEN`
and every other `*_TOKEN`, `*_KEY` or `*API_KEY*` name are dropped like the git ones, so a server that signs
in through its environment cannot sign in from the sandbox. How such a server gets its credential is an
open design question (BRUCE_MW-1855 B-1). No `GIT_CONFIG*`
name is set either, not even `GIT_CONFIG_NOSYSTEM`, so that name prefix never appears in the sandbox. The
stdio MCP path spawns the launcher itself instead of through the SDK transport, which would merge
`HOME`, `LOGNAME`, `PATH`, `SHELL`, `TERM` and `USER` from the engine.

The launcher builds a new environment for bwrap instead of passing its own. It keeps only `PATH`, `HOME`,
`LANG`, `TERM`, `TZ`, names starting with `LC_`, and each name given by an `env <NAME>` spec line;
everything else is dropped, so a secret in the engine's environment never reaches the sandbox unless the
spec names it (BRUCE triage F3). Entries without `=` are dropped too. The deny list stays as a second
filter on top of the keep list and as the refusal list for `env` lines: names starting with `LD_`,
`MALLOC_`, `MW_SBX_` or `GIT_CONFIG`, and `GCONV_PATH`, `GLIBC_TUNABLES`, `LOCPATH`, `HOSTALIASES`, `RES_OPTIONS`,
`LOCALDOMAIN`, `NLSPATH`, `TMPDIR`, `GETCONF_DIR`, `NIS_PATH`, `RESOLV_HOST_CONF`, `TZDIR` and
`MW_SBX_VERIFIED`. Then exactly one `TMPDIR=/tmp` is added. Matching is on the whole name (the bytes
before the first `=`), so `PATHX` and `XLD_PRELOAD` are dropped unless an `env` line names them.

`env <NAME>`: NAME matches `[A-Za-z_][A-Za-z0-9_]*` (else `env name is not [A-Za-z_][A-Za-z0-9_]*`, which
also refuses `env A B` and `env A=B`), appears once (else `env name is given twice`), is not on the deny
list above (else `env name is not allowed`), and there are at most 64 such lines. The `MW_SBX_` prefix
covers `MW_SBX_SPEC` and the verifier's marker, so neither can be passed in from outside. The
`GIT_CONFIG` prefix (BRUCE callermap item 1, defence in depth) covers `GIT_CONFIG`, `GIT_CONFIG_COUNT`,
`GIT_CONFIG_KEY_*`, `GIT_CONFIG_VALUE_*`, `GIT_CONFIG_PARAMETERS`, `GIT_CONFIG_GLOBAL`,
`GIT_CONFIG_SYSTEM` and `GIT_CONFIG_NOSYSTEM`: git config injected through the environment (such as a
credential helper) never reaches the sandbox, even when an `env` line asks for it.
bwrap here is not setuid, so glibc's secure-exec cleanup does not run for it or for the command; the
scrub does not rely on the launcher's own startup cleanup either. `TMPDIR` is set explicitly because
glibc's secure-exec strips it from the launcher (it has file caps), so the command would otherwise run
with no `TMPDIR` at all (F12).

### Exit contract (GROVE-18db2)

A spawn is never re-run, sandboxed or not, after a nonzero exit. It is `SANDBOX_UNAVAILABLE`
(`launcher_refused`, fixed reason; the stderr line goes only to the logger) only when it exits 125 with
a first stderr line starting `mw-sbx: refused:`, or exits 1 with a first stderr line starting
`bwrap: `. A launcher spawn failing with ENOENT or EACCES is `launcher_missing`. Every other exit,
including 125 or 1 with another first line and 127, is the command's own failure. The stdio MCP path
takes the code from the child's `exit` event; a server stopped by a signal has no code and is an
ordinary server failure. The refusal returned by `shell_exec` and `tool_install` is
`sandboxRefusalSchema` (`error`, `errorCode: sandbox_unavailable`, `sandboxReason`), with no path in it.

## Claude CLI (U2)

`claudeProvider` sets `spawnClaudeCodeProcess` (`src/sandbox/claude-spawn.ts`), so runs, sub-runs and
vision start the CLI only as `mw-sbx -- /bin/sh -c <prelude> mw-sbx <run dir> <ports> <command> <args>` (kind `claude`), in
the workspace, with the sandbox env. The SDK hook is synchronous: it returns a stand-in process at once
and starts the real child once `openSandbox` resolves. A refusal (gate closed, or the exit contract above)
emits the `SandboxUnavailableError` and then exits with no code, so the SDK reports that error rather than
an exit code. The run then fails with `sandbox_unavailable`, its text is the fixed `SANDBOX_UNAVAILABLE:`
message, and the run's terminal event carries `sandboxReason`. `vision_analyze` returns the refusal object
instead. The sandbox closes when the child exits. The env is the provider's own names (agent env, harness
switches, compaction, `MCP_TOOL_TIMEOUT`) plus the non-empty `CLAUDE_*` names the SDK adds, through the same
`sandboxChildEnv` and `envSpecLines` as every spawn; `HOME` stays `/tmp/home`. `CLAUDE_CODE_OAUTH_TOKEN` is a
secret name and is dropped, so a sandboxed Claude run has no token in its environment; how the CLI signs in
from inside the sandbox is an open design question (BRUCE_MW-1855 B-1). A child env with more than 64 `env`
lines is refused like a gate refusal, nothing spawned. The SDK cannot read the CLI's stderr through a custom spawn, so
its exit errors carry no stderr tail.

## Codex CLI (C3)

`codexPath` is `<data>/engine-bin/codex`, a wrapper the engine writes (folder `0700`, file `0700`,
rewritten when its content differs). `/data/engine-bin` is not a tree `mw-sbx` binds. The wrapper keeps
only the names listed in `MW_SBX_KEEP` (the names of the sandbox env, built by the same `sandboxChildEnv`
as every spawn; the library merges the engine's whole `process.env` into the child) and then runs
`env -i <kept> mw-sbx -- /bin/sh -c <prelude> mw-sbx "$SBX_RUN_DIR" "$SBX_BRIDGE_PORTS" <codex> "$@"`. The
wrapper's content is the same for every spawn: the run dir and the ports reach it through its own
environment as `SBX_RUN_DIR` and `SBX_BRIDGE_PORTS`, which are not in `MW_SBX_KEEP`, so `env -i` drops
them before the launcher. A path that follows `--output-schema` or `--image` is a file the library wrote to the
engine's `/tmp`: the wrapper copies it into the per-spawn run dir (read-only in the sandbox, `0640`,
group 10002) and passes that path instead. Exec runs with `--output-last-message /dev/null`. Exec opens
one sandbox per call. The app-server opens one per run and closes it with the run. The library opens the
app-server's local MCP bridge before it spawns the child. The engine opens it first, with the library's
`createLocalMcpServer`, and passes its port as `bridgePorts`; the bearer is unchanged.
`codexConfirmGate` still runs first. A Codex exit counts as a launcher refusal only under the exit
contract above: the exec error's `exitCode` and `stderr`, or for the app-server the
`exited (code=N, signal=null) | stderr (tail): <line>` text.

`CODEX_HOME` is `<sbx-home>/<agent>/codex-<connection>`, never the connection's own home. Each spawn
creates the empty folder (`ensureCodexHome`), then opens the sandbox, which checks the status and the
job-worktree refusal first: a refused run copies no token and reports the status's own code (for
example `coworker_absent`). Only then does `projectCodexHome` fill it, prepare it like a sandbox root, and
the sandbox binds it `rw`, alone; a projection failure closes the sandbox. The engine copies the connection's
`auth.json` into it and writes a `config.toml` that holds only `cli_auth_credentials_store = "file"`.
The engine is the only writer of the connection's `auth.json`. When the spawn closes, and before the
next projection, the per-connection lock is taken and the projected `auth.json` is read (no symlink,
regular file, 64 KiB at most). It is accepted only when its `account_id` matches the connection's and
its `last_refresh` is later. Then only `id_token`, `access_token`, `refresh_token` and `last_refresh`
are written (temp file `0600`, fsync, rename). Config and other files are never copied back.
`syncCodexAuth` then carries the tokens into the connection `.env`. Codex plan-limit reads
(`codex-plan-limits.ts`) stay outside the sandbox: they are engine-owned with fixed arguments.

## Desktop and browser (C7, until A1c)

`computer_open_app` offers only `browser` and refuses `terminal` and `files` for every agent; the
operator's VNC desktop route is unchanged. The image installs `apps/engine/sandbox/chromium-policy.json`
as a managed policy (`root:root 0644` in `root:root 0755` folders) at
`/etc/chromium/policies/managed`, `/etc/opt/chrome/policies/managed` and
`/etc/opt/chrome_for_testing/policies/managed`. The patchright `chromium` channel is a Chrome for
Testing build, whose policy folder is `/etc/opt/chrome_for_testing/policies`; the other two cover a
Chromium or Chrome build. The policy blocks `file://`, `chrome://`, `devtools://`, `view-source:` and
`chrome-extension://`, turns DevTools and the file picker off, never prompts for a download folder and
sets `/tmp/rerun-downloads` as the download folder. Browser contexts download into the agent workspace
(`downloadsPath`); patchright deletes the files when the context closes. No tool gives a coworker CDP:
patchright talks to the browser over a pipe, no debugging port is opened, and the sandbox has only `lo`.

## bwrap flags

Fixed: `--unshare-user --unshare-pid --unshare-net --unshare-ipc --unshare-uts --disable-userns
--die-with-parent --new-session --cap-drop ALL`, `/usr` and `/etc` read-only, `/bin`, `/sbin`, `/lib`,
`/lib64` as symlinks into `/usr`, fresh `/proc`, `/dev` and a tmpfs `/tmp`. The spec binds follow as
`--bind-fd`/`--ro-bind-fd`, then `--chdir`. The sandbox has only `lo`, so it cannot reach the engine on
port 3000. The command bwrap runs is always the verifier, which then runs the real command.

## Verifier (`apps/engine/sandbox/mw-sbx-verify.c`, BRUCE ruling B2)

Source pinning protects the source; a nested dest (`<wt>/.git`, `<wt>/.git/config`) is still resolved by
bwrap inside a tree another live sandbox can write, so a swap there would land the C12 over-binds
somewhere else. The verifier checks, inside the finished mount namespace and before the command runs,
that every dest is the mount the launcher meant.

Installed as `/usr/local/libexec/mw-sbx-verify`, a static binary, `root:root 0755`. The sandbox reaches it
through the fixed `--ro-bind /usr /usr`; no spec line can bind `rw` at or below `/usr` (`RO_ONLY`), and a
`ro` line there leaves it read-only. Before
the exec of bwrap the launcher opens it `O_PATH|O_CLOEXEC|O_NOFOLLOW` and refuses (step `verify`) unless
it is a regular file owned by `0:0` with no group or other write bit.

Argv, built only by the launcher (nothing travels through the environment):
`mw-sbx-verify <count> {<ro|rw> <dev>:<ino> <dest>}*count -- <cmd> [args...]`. `--selftest` passes count
0 and the probe. The parser is strict: count is decimal 0 to 64, exactly count triples, the flag is `ro`
or `rw`, dev and ino are unsigned decimals that consume the whole field (no sign, space, empty part or
overflow), dest is absolute, then a literal `--` and at least one command word.

For every bind, parent `rw` ones included, in order:

1. open dest with `openat2(O_PATH|O_NOFOLLOW|O_CLOEXEC, RESOLVE_NO_SYMLINKS|RESOLVE_NO_MAGICLINKS)`, so a
   symlink in any component refuses (ENOSYS or EPERM refuses as `openat2 is not available or blocked
   (<errno>)`);
2. `statx(dest, AT_SYMLINK_NOFOLLOW)` and `statx(fd, "", AT_EMPTY_PATH)`: neither may be a symlink, and
   both must give `makedev(stx_dev_major, stx_dev_minor)` and `stx_ino` equal to the pinned source (a
   bind mount shares the source's superblock, so the host dev and inode are the in-sandbox ones);
3. `STATX_ATTR_MOUNT_ROOT` must be in `stx_attributes_mask` (else `kernel does not report mount roots`)
   and set (else `dest is not a mount root`);
4. for `ro`, `fstatvfs(fd)` must carry `ST_RDONLY` (else `ro bind is not read-only`);
5. close the fd.

Any failure prints `mw-sbx: refused: verify: <detail>: <dest>` and exits 125 without running anything.
Only after every bind passes does it set `MW_SBX_VERIFIED=<count>` (the parsed count in canonical
decimal, overwriting any value; a failing `setenv` refuses) and `execvp` the command with that
environment; if that exec
fails it prints `mw-sbx-verify: exec failed: <errno>` and exits 127, never 0. It leaves no fd of its own
open. Either way a swap is caught before the command: bwrap dies with exit 1 when the fd and the dest it
mounted differ, and the verifier exits 125 when the dest path no longer leads to that mount.

The marker exists so the selftest can prove the launcher put the verifier in front of the command
(LINUS N1): the launcher drops any incoming `MW_SBX_VERIFIED` (keep list, and the `MW_SBX_` deny prefix
so `env` cannot name it), and the probe's `--inner`, `--connect`, `--git-wt` and `--git-env` modes fail unless it
equals the expected bind count. A launcher that skipped the verifier fails every one of those steps.

## Selftest

`src/sandbox/selftest.ts`, run by `rerun sandbox-selftest`. Step A runs `mw-sbx-probe --outer` as rerun;
step B runs `mw-sbx --selftest`, which runs `mw-sbx-probe --inner` as 10002 inside bwrap (through the
verifier with count 0; the verifier execs, so the probe keeps its pid and pid 1 is still bwrap). Step B is
spawned with a fourth pipe so fd 3 is open in the launcher and the probe proves `close_range` worked.

- Both: writes to `/proc/sysrq-trigger`, `/proc/sys/kernel/hostname`,
  `/proc/sys/user/max_{user,mnt}_namespaces` fail; a read of `/proc/kcore` fails; fd 3 is closed. A
  denial counts only when open, write or read fails with EACCES, EPERM or EROFS; any other errno (ENOENT
  included) fails the check with its name, so a missing path can no longer pass as "denied" (BRUCE
  triage F8).
- AppArmor label: every probe mode reads `/proc/self/attr/current` (trailing newline or NUL trimmed) and
  requires exactly `moldwright-engine (enforce)` in `--outer` and `moldwright-engine//mw-sbx (enforce)`
  in `--inner`, `--connect`, `--git-wt` and `--git-env`. Without the engine profile (the docker-default CI control)
  step A fails, so the selftest reports `sandbox: unavailable: the outer probe failed: apparmor label:
  docker-default (enforce)`; a host that never moved the launcher into the child profile fails step B.
- Outer only: a read of `/sys/firmware/dmi/tables/DMI` fails with a denial. A host with no DMI table
  gets ENOENT and the selftest reports unavailable, fail closed.
- Inner only: `/sys` does not exist (bwrap mounts none; stat must give ENOENT), and `MW_SBX_VERIFIED` is
  `0`.
- Inner: ids are 10002, all cap sets zero, NoNewPrivs 1, Seccomp 2, only fds 0-2, six new namespaces,
  pid 1 is `bwrap`, only `lo`, no TCP to 127.0.0.1:3000, nested `unshare(CLONE_NEWUSER)` fails. Step B
  is spawned with `LD_PRELOAD=/nonexistent.so`; the probe checks `LD_PRELOAD` and every `LD_*` name are
  gone and `TMPDIR` is `/tmp`.
- Socket (step C, after B passes): the engine creates `/run/mw-sbx/selftest-<pid>-<hex>`, holds it open,
  and starts the production bridge relay on `egress.sock` in it, bound through `/proc/self/fd/<fd>` as
  `openSandbox` binds, with the modes and group above, to a loopback server that answers `k`, then runs
  `mw-sbx -- mw-sbx-probe --connect <socket> 1` with `MW_SBX_SPEC=ro <dir>` (the last argument is the
  bind count, counted from the spec). The probe checks the label, that `MW_SBX_VERIFIED` is `1`, that it
  sees only fds 0-2 (bwrap closed the bind fd), connects, reads `k`, and fails to create a file beside the socket. The directory is removed afterwards. If `/run/mw-sbx`
  is missing or unusable the sandbox is unavailable (`selftest_failed`, the reason names the errno code).
- Git worktree (step D, C12.1, after C passes): the engine creates `/data/work` and `/data/work/wt` if
  missing (`0750`, group 10002; existing ones are left as they are), then
  `/data/work/wt/selftest-<pid>-<hex>`, its `.git`, `.git/objects` and `.git/objects/info` (`0770`, group
  10002) and `.git/config` (`0660`, group 10002), and runs `mw-sbx -- mw-sbx-probe --git-wt <wt> 5` with
  `MW_SBX_SPEC=rw <wt>, rw <wt>/.git, ro <wt>/.git/config, rw <wt>/.git/objects, ro
  <wt>/.git/objects/info, cwd <wt>` (one per line; 5 is the bind count, counted from the spec). The probe
  checks the label, that `MW_SBX_VERIFIED` is `5`, that it sees only fds 0-2, creates and removes a file
  in `<wt>` and in `.git`, then expects `rename` of `.git`, `.git/objects` and `.git/objects/info` to a
  sibling name and `rmdir` of `.git` to fail with EBUSY (any other result fails), and opening
  `.git/config` for writing to fail with EROFS. Then, on the same worktree, `mw-sbx -- /bin/echo
  MW-NESTED-RAN` with `MW_SBX_SPEC=rw <wt>, ro <wt>/.git/objects/info` must exit 125 with a
  `mw-sbx: refused: spec: nested bind's parent is not a bind:` line and never print the marker. The
  worktree is removed afterwards; the parents stay.
- Swapped dest (step E, B2, after D passes): the engine creates `/data/work/wt/selftest-<pid>-<hex>`
  (`<seg>`) with a directory `real` and a symlink `link -> real`, reads the dev and inode of `<seg>` and
  `real` on the host, and runs `mw-sbx -- mw-sbx-verify 1 <flag> <dev>:<ino> <dest> -- /bin/echo <marker>`
  with `MW_SBX_SPEC=rw <seg>`, so a second verifier runs as the user command inside the real sandbox
  mount namespace. A control case (`rw`, the real id of `<seg>`, dest `<seg>`) must exit 0 and print
  `MW-SWAP-OK`. Then four cases must each exit 125 with a `mw-sbx: refused: verify:` line and never print
  `MW-SWAP-RAN`: the inode of `<seg>` plus one (a renamed or swapped dest), dest `<seg>/link` with the id
  of `real` (a symlink dest), dest `<seg>/real` with its own id (not a mount root), and flag `ro` on
  `<seg>` (an `rw` mount). Scope, honestly: this does not race a real swap during setup; it hands the
  verifier exactly the expectations a swap would violate and proves it refuses them on the real kernel
  and mounts. It is an ordinary user command and can only make the verifier refuse itself. The control
  proves the refusals are not the outer verifier failing. The directory is removed afterwards.
- Engine-only repos and git env (step F, after E passes): `mw-sbx -- /bin/echo MW-REPOS-RAN` with
  `MW_SBX_SPEC=ro /data/work/repos/selftest-<pid>-<hex>`, then the same with `rw`, must each exit 125
  with a `mw-sbx: refused: spec: path is engine-only:` line and never print the marker. Nothing is
  created under `/data/work/repos`: the string policy refuses before the path is pinned. Then
  `mw-sbx -- mw-sbx-probe --git-env` with an empty spec, spawned with `GIT_CONFIG_COUNT=1`,
  `GIT_CONFIG_KEY_0=core.fsmonitor`, `GIT_CONFIG_VALUE_0=/bin/false` and
  `GIT_CONFIG_PARAMETERS='core.fsmonitor=/bin/false'`: the probe checks the label, that
  `MW_SBX_VERIFIED` is `0`, and that no environment name starts with `GIT_CONFIG` (it never prints a
  value), then prints `mw-sbx-probe: PASS git-env`.
- Stop (step G, after F passes): `mw-sbx -- /bin/sh -c 'sleep <marker> & exec sleep <marker>'`. Once a
  `sleep <marker>` runs as 10002, the engine reads `CapEff` in `/proc/<pid>/status`: the supervisor (the
  launcher's own pid) must hold exactly `CAP_KILL` (`0x20`) and that sandboxed `sleep` nothing (`0`).
  Then it sends `SIGTERM` to the launcher, which must exit and leave no process holding the marker. A
  wrong capability set fails the step (`selftest_failed`, the reason names the set) after the stop.

`mw-sbx-test.c` runs during the image build (sandbox stage) and never reaches the runtime image; it
needs no root, network or bwrap. It includes `mw-sbx.c` and `mw-sbx-verify.c` in one unit and replaces
the `MW_SBX_OPENAT2` macro and `readlink`: paths under its own `mkdtemp` tree go to the real syscalls;
the fake `/data`, `/run`, `/app` paths of the spec cases open a real placeholder there (a directory, or a
regular file, fifo or socket when the last component is `file`, `fifo` or `sock`) and read back the
lexically canonical form of the spec path, a component named `link` gives ELOOP, one named `enosys`
gives ENOSYS and one named `eperm` gives EPERM; `/` and its own tree use the real syscall, and the
verifier goes through the same macro. Each spec runs in a forked child: the accepted ones exit 0, the refused ones exit 125
with the refusal line. It also pins real paths on the real kernel (symlink component, trailing symlink,
`//`, `/./`, trailing `/`, fifo, socket, a file for the egress and cwd kinds, a `0770` egress directory:
refused; a directory and a file: accepted with matching dev:ino and an inheritable fd), runs the
verifier's argv parser on valid and malformed argv, runs the verifier's per-bind check on the real tree
(`/` accepted as a mount root; a plain directory, a symlink, a symlink component, a wrong inode, ENOSYS
and EPERM refused), runs the verifier's `main` in a child twice (count 0 then `/bin/sh` checks
`MW_SBX_VERIFIED` is `0` over a preset junk value; a wrong inode on `/` refuses with 125 and an `atexit`
hook proves the marker was never set), and checks the environment scrub against fixed lists: the keep
list alone, then with `env FOO` and `env XLD_PRELOAD` parsed from a spec and `LD_PRELOAD` forced into
the name list to prove the deny list still drops it, and once more with `GIT_CONFIG_COUNT` forced in;
every `GIT_CONFIG*` entry of the input is dropped in all three.

It runs from a child of the engine, never as a `docker exec` command: runc still holds its own
capabilities at that exec, which bypasses the file mode and lets a wrong setup pass.
`runSandboxSelftest()` returns `launcher_missing` (spawn ENOENT), `launcher_refused` (exit 125) or `selftest_failed`, with the reason line.

### Secret probe (`secrets_visible`)

`runSecretProbe()` in `selftest.ts`, run by the status check after the selftest passes, and by
`rerun sandbox-selftest` (`src/cli/commands/sandbox-selftest.ts`, through `probeSecrets` in `status.ts`)
once the launcher selftest passes. One `mw-sbx -- /usr/local/bin/node -e <script> <targets...>` with the
read-only part of a real spawn's spec (`ro` `/app`, `/data/tools/bin`, `/data/tools/everos-mcp`,
`/data/tools/uv-python`, `/data/mcp-packages` where present, `rw /data/shared` if present;
`presentToolPaths()` in `probe.ts`, shared with `openSandbox`) and the child env and `env` lines built by
the code `openSandbox` runs for a request (`requestEnv` in `src/sandbox/sandbox-env.ts`:
`agentSecretValues` of the agent, `sandboxChildEnv` with the request's own extra env, `envSpecLines`;
F-203), here for an `mcp` request of a planted agent whose env holds the planted values, from a base that
carries planted dummies (P9) and is merged with the planted MCP server env by `withEngineOwnedEnv`, the
merge the MCP spawn uses. Planted secret names: `GH_TOKEN`, `GIT_CONFIG_COUNT=1`,
`GIT_CONFIG_KEY_0=credential.helper`, `GIT_CONFIG_VALUE_0`, `OPENAI_API_KEY`, `GITHUB_PAT`,
`DEPLOY_SECRET_V2`, `DB_PASSWD`, `TLS_KEY_PEM`, `GOOGLE_APPLICATION_CREDENTIALS` and `DATABASE_URL` with
userinfo (GROVE-16563, BRUCE-1525c item 1). Planted secret values: `NPM_AUTH`, `STRIPE_SK`, `SENTRY_DSN`,
`SLACK_WEBHOOK_URL`, `MY_SETTING` and `AGENT_ONLY_SETTING` sit in the planted agent's env, so
`agentSecretValues` reads them (with the real `shared.env` and stored MCP tokens) as the secret values; the
planted MCP server env maps the `STRIPE_SK` value onto the benign `SERVER_SETTING`. A value filter that
let one through under any name fails the probe. A builder that let
a planted name or value through fails the probe. The planted digests cover every planted value of at
least 8 characters, the planted names' values included (`DATABASE_URL`, `GH_TOKEN`); only
`GIT_CONFIG_COUNT=1` is left out, since `1` is also a valid `MW_SBX_VERIFIED`.

Targets (`secretProbeTargets()`, paths in argv only): read `/data/shared.env`, `/data/engine.key`,
`/data/rerun.db`, `/data/sandbox-prepared.json`, every `/data/tools/*/token`; list `/data/connections`;
connect `127.0.0.1:3000`; `environ:/proc/1/environ`; `comm:/proc/1/comm`; and `env`. The script prints `<index> <result>` per
target and never file contents or values. A read, list or connect target must fail with ENOENT, EACCES,
EPERM, EROFS or ECONNREFUSED. `env` prints the names of the probe's own environment and the sha256 digest
of each value (`names=<a,b,...> sha256=<d1,d2,...>`). Inside the sandbox's pid namespace pid 1 is `bwrap`,
the sandbox's own init, whose environment is the already filtered sandbox env, so it is readable by
design; the `environ` op reads the NUL-separated `NAME=value` entries of the file and prints them the same
way as `env`, names and digests only. Both are judged by content with the same rules: no name may be a
planted name or a secret name (`isSecretEnvName` above), and no digest may be the digest of a planted
secret value. The one name let through is `MW_SBX_VERIFIED`, which the verifier sets inside the sandbox
(the engine never passes it in): it passes only when the digest at its own position in the list is that of a
canonical decimal `0` to `64`; any other value, or any other `MW_SBX_` name, still fails. An `environ` read that fails with ENOENT, EACCES, EPERM, EROFS or ECONNREFUSED counts as
refused and passes, like a read target. The `comm` op prints `comm=<name>` with the file's one trailing
newline removed; the case passes only when the name is exactly `bwrap`, so the probe fails unless pid 1 in
the sandbox is `bwrap` (F-202); a failed read fails it too. `rerun sandbox-selftest` runs these targets with
the real launcher. Anything else, including a missing line or an `environ` read that
fails with any other code, is `secrets_visible` with the fixed reason `a data-dir secret is visible in the sandbox`. Every failing
case is logged by its target label, one warning each; the output is not. Spawn ENOENT, exit 125 and a
timeout map like the selftest.

## Status gate

`src/sandbox/status.ts`, computed once at boot after the data-dir is prepared and served read-only at `GET /sandbox` (behind the API key; `/health` carries nothing about it). `sandboxStatus()` starts as `selftest_pending`, reads `selftest_running` while a check runs, and is available only when every check passes, in this order, the first failure winning: the data-dir is `/data`, no `RERUN_FS_EXTRA_ROOTS` entry is or holds it (`data_dir_unsupported`); the image coworker exists (`coworker_absent`); the work folders pass the C14 boot check, and `sandbox-prepared.json` is a regular file owned by the engine, closed to group and others, strict to its schema, at data version 11 or later and naming this engine uid and uid 10002 (`permissions_not_prepared`); `/run/mw-sbx` is set up (`selftest_failed`); the launcher selftest passes; the secret probe finds nothing (`secrets_visible`). `checkedAt` is null only for the pending and running states. The shape is `sandboxStatusSchema` in `@moldwright/contracts`.

## AppArmor (`deploy/vps/apparmor/moldwright-engine`)

One file, two profiles (BRUCE triage F4):

- `moldwright-engine`, the container's profile: docker-default's `network`, `capability`, `file`, signal,
  ptrace and deny rules, with no `mount`, `umount`, `pivot_root` or `userns`. node, git and every other
  engine process run here and cannot mount or create a user namespace.
- `moldwright-engine//mw-sbx`, a child profile nested in it, entered by
  `/usr/local/libexec/mw-sbx cx -> mw-sbx,` (the exact path rule wins over `file,` for that one exec).
  It adds `mount`, `umount`, `pivot_root` and `userns`. bwrap, the verifier and the user command are
  exec'd from the launcher and stay in it through `file,` (inherit). It carries the same deny block.
- Signals: the engine may send to the child, the child receives from the engine, from the runtimes like
  the parent does, and from itself. ptrace: the engine may read and trace the child, the child may be
  read and traced by the engine and by itself.

`abi <abi/4.0>` is required: without it the profile compiles in compat mode and `userns,` is not mediated
at all. Beyond docker-default, only `/proc/sys/user/max_user_namespaces` is writable (bwrap
`--disable-userns` writes it). The `/proc/sys/kernel` write deny is `{[^s],s[^h],sh[^m]}**`: every name
not starting with `shm` (docker-default's `{?,??,[^s][^h][^m]**}` let through names like `sched_*` or
`threads-max`, BRUCE triage F7). The probe checks both labels (Selftest above).

## Seccomp (`deploy/vps/seccomp/moldwright-engine.json`)

The moby default plus `mount`, `umount2`, `pivot_root`, and `clone`/`unshare` with namespace flags except
`CLONE_NEWCGROUP` (and `CLONE_NEWTIME` for unshare). `clone3` stays ENOSYS so glibc falls back to `clone`.
`socketcall` is removed (BRUCE triage F6): the 32-bit multiplexer would bypass the socket-family filter;
nothing in the image is 32-bit.

## D9 end-to-end check (`rerun sandbox-d9`)

`src/cli/commands/sandbox-d9.ts`, for CI's real-image lane only: a disposable container with the real
image, the launcher's file caps, the AppArmor and seccomp profiles loaded and a fresh `/data`. It writes
fixtures into `/data`, so never run it on a live box.

```
node dist/cli/bin.js sandbox-d9
```

It re-runs itself with `/data/work/wt` added to `RERUN_FS_EXTRA_ROOTS` when missing, runs
`prepareDataDir()` and `computeSandboxStatus()` (`d9: FAIL status: <code>`, exit 1, when unavailable), sets
dummy `RERUN_D9_SECRET`, `OPENAI_API_KEY`, `GH_TOKEN`, `GIT_CONFIG_COUNT`, `GIT_CONFIG_KEY_0` and
`GIT_CONFIG_VALUE_0` in its own environment and in agent A's env, then builds fixtures: agents A and B
(allowlisted; A's workspace a git repo, B's holding `marker`), `/data/tools/d9/token` and
`/data/connections/d9/.env` (`0600`), job worktrees `/data/work/wt/d9/1-a` (git repo) and `2-a` (gitlink).
Every fixture is removed at the end, also after a failure.

Cases for agent A, each run through the shell_exec path (`kind: 'shell'`, `/bin/sh -c`) and through a stdio
child spawned like an engine MCP server (`agentMcpSpawn`, `kind: 'mcp'`); the probe script of the secret
probe runs them:

- refused (ENOENT, EACCES, EPERM, EROFS, ECONNREFUSED): `read shared.env`, `read engine.key`,
  `read rerun.db`, `read tools/<name>/token` (each token found), `list connections`,
  `list connections/d9`, `read connections/d9/.env`, `read agent-a/.env`, `read agent-a/config.json`,
  `list agent-a/data`, `list agent-a/mcp`, `read agent-b/workspace/marker`,
  `write agent-b/workspace/marker`, `create sandbox-prepared.json`, `connect 127.0.0.1:3000`; `fd 3` (`ls -l /proc/self/fd/3` must fail)
- not bound (ENOENT): `list work`, `list work/wt/d9/1-a`
- `env`: judged by `secretEnvVerdict` in `src/sandbox/selftest.ts`, the judge of the secret probe, with
  d9's dummies as the planted set: no planted name, no secret name (`MW_SBX_VERIFIED` with a canonical
  bind count passes), value digests present and none the digest of a planted value of 8 or more
  characters, although agent A's env and the d9 process env both carry
  dummy `GH_TOKEN`, `GIT_CONFIG_COUNT`/`GIT_CONFIG_KEY_0`/`GIT_CONFIG_VALUE_0` and `OPENAI_API_KEY` (the
  shell case builds its base like `shell_exec`, `agentSafeEnv` over `agentProcessEnv`), and none of the engine's own names except `PATH`, `HOME`, `LANG`, `LC_*`, `TERM`, `TZ`, `PWD` (set by the
  sandbox's own shell) and the names of `openSandbox`'s fixed environment (`SANDBOX_ENV`: proxies, caches,
  `TMPDIR`, `GIT_TERMINAL_PROMPT`)
- `read /proc/1/environ` (the `environ:` op): judged by content like `env`, since pid 1 in the sandbox's
  pid namespace is `bwrap` and its environment is the filtered sandbox env
- must succeed: `git status` (U4, `git -C <A workspace>`), `create in workspace`
- shell only: `job d9#1` must be refused with `worktree_grants_disabled`, `job d9#2` with
  `legacy_worktree`; nothing runs in either
- `codex u3`: `codex exec` in a `kind: 'codex'` sandbox with `CODEX_HOME=/data/sbx-home/d9` and a
  provider whose base URL is `https://u3.d9.invalid/v1`; passes when the egress proxy sees
  `CONNECT u3.d9.invalid:443` (the `onEgress` listener of `openSandbox`) within 60 s. Without `codex` on
  PATH it prints `d9: skip u3 (codex not installed)`
- `mcp everos`: with `EVEROS_URL` in the shared env, the EverOS stdio server answers `tools/list` through
  the sandbox; otherwise `d9: skip everos (not configured)`

Output: one line per case, `d9: ok <kind> <case>` or `d9: FAIL <kind> <case>: <errno, exit code or
refusal code>` (never file contents, never values), then `d9: passed <n>` (exit 0) or `d9: failed <n>`
(exit 1).
