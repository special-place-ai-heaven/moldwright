# Coworker sandbox

Operator steps: `deploy/vps/SANDBOX.md`. Nothing calls the launcher yet except `rerun sandbox-selftest`.

## Launcher (`apps/engine/sandbox/mw-sbx.c`)

Installed as `/usr/local/libexec/mw-sbx`, `root:rerun 0750`, file caps `cap_setuid,cap_setgid=ep`. Every
constant (uid/gid 10002, bwrap and probe paths, `/data`) is compiled in; nothing comes from env or argv.
Modes: `mw-sbx --selftest` or `mw-sbx -- <cmd> [args...]`. Sequence:

1. `close_range(3, ~0U, 0)` first, so no descriptor of the engine (sockets, database files) reaches the
   sandbox, whatever the caller leaked.
2. `umask(0002)`, check the mode, copy then unset `MW_SBX_SPEC`.
3. Run mode: parse and check the spec (below). Selftest mode: record the inodes of the six
   `/proc/self/ns/*` before the uid drop, so the probe can prove it got new ones.
4. `setgroups([10002])`, `setresgid`, `setresuid` to 10002, then `capset` all-zero. The capset is
   required: going from 1000 to 10002 never passes through uid 0, so the kernel keeps the file caps in
   the permitted set. `PR_SET_NO_NEW_PRIVS` comes after the capset.
5. Assert the result (uids, gids, groups, empty caps, NNP=1, fd 3 closed), then `execve` bwrap with
   the scrubbed environment (below).

Exit 125 with one stderr line `mw-sbx: refused: <step>: <detail>` means refused. A caller never retries
a refused command without the sandbox; there is no plain-exec fallback.

## Spec (`MW_SBX_SPEC`)

Lines `ro <path>`, `rw <path>`, `cwd <path>`, one space, empty lines ignored; at most 64 bind lines, one
cwd, each line under 4096 bytes. A path must be absolute and equal to its `realpath` (no symlinks, `.`,
`..`, `//`, trailing `/`), not `/`, and not in `/proc`, `/sys`, `/dev`, `/run`, `/root`, `/boot`, `/tmp`
or `/home`. Under `/data` only these trees are allowed: `/data/agents/<id>/workspace`,
`/data/mcp-cwd/<id>`, `/data/work/wt/<id>`, `/data/work/repos/<id>`, `/data/sbx-home/<id>`,
`/data/mcp-packages`, `/data/shared`, `/data/tools/bin`, `/data/tools/everos-mcp`,
`/data/tools/uv-python`. The `<id>` trees allow the segment and anything below it; the bare roots
(`/data/work`, `/data/work/wt`, `/data/work/repos`, `/data/sbx-home`) stay refused. The roots are
constants at the top of `mw-sbx.c`. Agent folders, `.env` files, connections and the databases stay out.

Bind order matters: bwrap applies the binds in spec order, so a later bind hides whatever an earlier
one put at or below its path. A nested line must therefore come after its parent; a bind that sits at
or below a later bind (including an exact duplicate) is refused as
`mw-sbx: refused: spec: bind is shadowed by a later bind: <path>`.

`rw` is refused under `/app`, `/data/tools`, `/data/mcp-packages`, `/usr/local` and `/etc` (`RO_ONLY`):
the coworker may read the engine, the tools and the config, never change them.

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
- The engine must `lstat` `/run/mw-sbx` at boot (a directory, not a symlink, owned by rerun, mode
  `0711`) before using it: a tmpfs mounted on `/run` at run time would hide the image's directory.

### Git worktree (C12)

Job worktree grants are disabled in this release and fail closed (GROVE-0f08). `openSandbox` emits no
spec line for a job worktree (`<wt>`, `<wt>/.git` or anything below it) and binds no `/data/work` and no
extra root. When the run has a `jobRef` and a job worktree exists for it, the spawn is refused before
anything is prepared or launched: `legacy_worktree` ("legacy worktree") when `<wt>/.git` is a gitlink
file, `worktree_grants_disabled` otherwise. Spawns without a `jobRef` (agent workspace, MCP cwd,
`/data/shared`) are unchanged.

A later change that enables the grants must emit, in this order:

1. `rw <wt>`
2. `rw <wt>/.git`: a bind on top of the first makes `.git` a mountpoint, so the coworker cannot rename
   or remove it (`rename` and `rmdir` fail with EBUSY) while it can still write inside it.
3. `ro <wt>/.git/config`
4. `ro <wt>/.git/hooks`
5. `ro <wt>/.git/info`
6. `rw <wt>/.git/objects`
7. `ro <wt>/.git/objects/info`

A gitlink `.git` (a file pointing elsewhere, not a directory) stays refused. The C12.1 selftest step
(below) proves the EBUSY and EROFS results on the real kernel.

### Job-scoped roots (C14)

- Boot ladder (data-dir step v11, `PERMISSIONS_DATA_VERSION` 11): extra roots are no longer opened. A
  root that is or holds the data dir is skipped and logged. Every other root and each `<folder>` below it
  become `0711`, and every `u:10002` / `d:u:10002` entry is removed from the whole tree, symlinks not
  followed. The ladder creates `/data/work` and `/data/sbx-home` (`0711`) when missing; on `/data/work`,
  `/data/work/repos` and `/data/sbx-home` it drops group and other write and the coworker entries, without
  recursing. Step v10 stays as shipped, so a fresh install walks twice.
- `prepareJobTree(<root>/<folder>/<job>)` grants the coworker on one job tree; the spawn path does not
  call it while job worktree grants are disabled (C12). It refuses a
  path that is not canonical, not exactly two levels below a configured extra root, or under a root
  holding the data dir; a gitlink `.git` (`legacy worktree`); a missing `.git` (`not a git checkout`); and
  a `.git`, `.git/config` or C12 folder that is a symlink or not engine-owned. It creates
  `.git/hooks`, `.git/info` and `.git/objects/info` when missing. `.git/config`, those three folders and
  everything below them lose their coworker entries instead of being granted, then group and other write
  (after the access lists, since setfacl recomputes the mask). Nothing above `<job>` changes.
- Every per-spawn access change (`prepareJobTree`, `prepareSandboxRoot`) walks pinned descriptors: the root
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
deny-list: `LANG`, `TERM`, `TZ` and `LC_*` from the engine; the coworker's own configured variables
that pass `isSpawnRefusedEnvKey` (`isMcpRefusedEnv` for a stdio MCP server, which also admits the
`MCP_ONLY_ENV_VALUES` pairs); `CODEX_HOME` for `codex`; then the fixed `PATH`
(`/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin`), `HOME=/tmp/home`, `TMPDIR=/tmp`, the
caches under `/tmp`, every proxy variable pointing at `127.0.0.1:3128`, `GIT_TERMINAL_PROMPT=0`, and the
`MW_SBX_*` names.

No git credential reaches a sandboxed child (GROVE-afb3): the engine's GitHub credential helper
(`engineGitEnv`) stays on unsandboxed engine spawns only, and the coworker's `GH_TOKEN`,
`GITHUB_TOKEN`, `GH_ENTERPRISE_TOKEN`, `SSH_ASKPASS`, `GIT_ASKPASS`, `GIT_SSH`, `GIT_SSH_COMMAND`,
`GIT_CREDENTIAL_*` and every `GIT_CONFIG*` name are dropped, for a stdio MCP server too. So a GitHub
MCP server inside the sandbox gets its token only as `GITHUB_PERSONAL_ACCESS_TOKEN`. No `GIT_CONFIG*`
name is set either, not even `GIT_CONFIG_NOSYSTEM`, so that name prefix never appears in the sandbox. The
stdio MCP path spawns the launcher itself instead of through the SDK transport, which would merge
`HOME`, `LOGNAME`, `PATH`, `SHELL`, `TERM` and `USER` from the engine.

### Exit contract (GROVE-18db2)

A spawn is never re-run, sandboxed or not, after a nonzero exit. It is `SANDBOX_UNAVAILABLE`
(`launcher_refused`, fixed reason; the stderr line goes only to the logger) only when it exits 125 with
a first stderr line starting `mw-sbx: refused:`, or exits 1 with a first stderr line starting
`bwrap: `. A launcher spawn failing with ENOENT or EACCES is `launcher_missing`. Every other exit,
including 125 or 1 with another first line and 127, is the command's own failure. The stdio MCP path
takes the code from the child's `exit` event; a server stopped by a signal has no code and is an
ordinary server failure. The refusal returned by `shell_exec` and `tool_install` is
`sandboxRefusalSchema` (`error`, `errorCode: sandbox_unavailable`, `sandboxReason`), with no path in it.

The launcher builds a new environment for bwrap instead of passing its own: entries without `=` are
dropped, so are names starting with `LD_` or `MALLOC_` and the names `GCONV_PATH`, `GLIBC_TUNABLES`,
`LOCPATH`, `HOSTALIASES`, `RES_OPTIONS`, `LOCALDOMAIN`, `NLSPATH`, `TMPDIR`, `GETCONF_DIR`, `NIS_PATH`,
`RESOLV_HOST_CONF` and `TZDIR`; then exactly one
`TMPDIR=/tmp` is added. Matching is on the name (the bytes before the first `=`), so `XLD_PRELOAD` stays.
bwrap here is not setuid, so glibc's secure-exec cleanup does not run for it or for the command; the
scrub does not rely on the launcher's own startup cleanup either. `TMPDIR` is set explicitly because
glibc's secure-exec strips it from the launcher (it has file caps), so the command would otherwise run
with no `TMPDIR` at all (F12).

## Claude CLI (U2)

`claudeProvider` sets `spawnClaudeCodeProcess` (`src/sandbox/claude-spawn.ts`), so runs, sub-runs and
vision start the CLI only as `mw-sbx -- /bin/sh -c <prelude> mw-sbx <command> <args>` (kind `claude`), in
the workspace, with the sandbox env. The SDK hook is synchronous: it returns a stand-in process at once
and starts the real child once `openSandbox` resolves. A refusal (gate closed, or the exit contract above)
emits the `SandboxUnavailableError` and then exits with no code, so the SDK reports that error rather than
an exit code. The run then fails with `sandbox_unavailable`, its text is the fixed `SANDBOX_UNAVAILABLE:`
message, and the run's terminal event carries `sandboxReason`. `vision_analyze` returns the refusal object
instead. The sandbox closes when the child exits. The env is the provider's own names (agent env, harness
switches, `CLAUDE_CODE_OAUTH_TOKEN`, compaction, `MCP_TOOL_TIMEOUT`) plus the non-empty `CLAUDE_*` names
the SDK adds; `HOME` stays `/tmp/home`. The SDK cannot read the CLI's stderr through a custom spawn, so
its exit errors carry no stderr tail.

## Codex CLI (C3)

`codexPath` is `<data>/engine-bin/codex`, a wrapper the engine writes (folder `0700`, file `0700`,
rewritten when its content differs). `/data/engine-bin` is not a tree `mw-sbx` binds. The wrapper keeps
only the names listed in `MW_SBX_KEEP` (the sandbox env; the library merges the engine's whole
`process.env` into the child) and then runs `env -i <kept> mw-sbx -- /bin/sh -c <prelude> mw-sbx
<codex> "$@"`. A path that follows `--output-schema` or `--image` is a file the library wrote to the
engine's `/tmp`: the wrapper copies it into the per-spawn run dir (read-only in the sandbox, `0640`,
group 10002) and passes that path instead. Exec runs with `--output-last-message /dev/null`. Exec opens
one sandbox per call. The app-server opens one per run and closes it with the run. The library opens the
app-server's local MCP bridge before it spawns the child. The engine opens it first, with the library's
`createLocalMcpServer`, and passes its port as `bridgePorts`; the bearer is unchanged.
`codexConfirmGate` still runs first. A Codex exit counts as a launcher refusal only under the exit
contract above: the exec error's `exitCode` and `stderr`, or for the app-server the
`exited (code=N, signal=null) | stderr (tail): <line>` text.

`CODEX_HOME` is `<sbx-home>/<agent>/codex-<connection>`, never the connection's own home. Each spawn
prepares it like a sandbox root and binds it `rw`, alone. The engine copies the connection's
`auth.json` into it and writes a `config.toml` that holds only `cli_auth_credentials_store = "file"`.
The engine is the only writer of the connection's `auth.json`. When the spawn closes, and before the
next projection, the per-connection lock is taken and the projected `auth.json` is read (no symlink,
regular file, 64 KiB at most). It is accepted only when its `account_id` matches the connection's and
its `last_refresh` is later. Then only `id_token`, `access_token`, `refresh_token` and `last_refresh`
are written (temp file `0600`, fsync, rename). Config and other files are never copied back.
`syncCodexAuth` then carries the tokens into the connection `.env`. Codex plan-limit reads
(`codex-plan-limits.ts`) stay outside the sandbox: they are engine-owned with fixed arguments.

## Desktop and browser (C7, until A1c)

`computer_open_app` refuses `terminal` and `files` for every agent while the sandbox is in force; the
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
`/lib64` as symlinks into `/usr`, fresh `/proc`, `/dev` and a tmpfs `/tmp`. The spec binds follow, then
`--chdir`. The sandbox has only `lo`, so it cannot reach the engine on port 3000.

## Selftest

`src/sandbox/selftest.ts`, run by `rerun sandbox-selftest`. Step A runs `mw-sbx-probe --outer` as rerun;
step B runs `mw-sbx --selftest`, which runs `mw-sbx-probe --inner` as 10002 inside bwrap. Step B is
spawned with a fourth pipe so fd 3 is open in the launcher and the probe proves `close_range` worked.

- Both: writes to `/proc/sysrq-trigger`, `/proc/sys/kernel/hostname`,
  `/proc/sys/user/max_{user,mnt}_namespaces` fail; reads of `/proc/kcore` and the DMI table fail; fd 3 is
  closed.
- Inner: ids are 10002, all cap sets zero, NoNewPrivs 1, Seccomp 2, only fds 0-2, six new namespaces,
  pid 1 is `bwrap`, only `lo`, no TCP to 127.0.0.1:3000, nested `unshare(CLONE_NEWUSER)` fails. Step B
  is spawned with `LD_PRELOAD=/nonexistent.so`; the probe checks `LD_PRELOAD` and every `LD_*` name are
  gone and `TMPDIR` is `/tmp`.
- Socket (step C, after B passes): the engine creates `/run/mw-sbx/selftest-<pid>-<hex>` and a node
  server on `egress.sock` in it that answers `k`, with the modes and group above, then runs
  `mw-sbx -- mw-sbx-probe --connect <socket>` with `MW_SBX_SPEC=ro <dir>`. The probe connects, reads `k`,
  and fails to create a file beside the socket. The directory is removed afterwards. If `/run/mw-sbx`
  is missing or unusable the sandbox is unavailable (`selftest_failed`, the reason names the errno code).
- Git worktree (step D, C12.1, after C passes): the engine creates `/data/work` and `/data/work/wt` if
  missing (`0750`, group 10002; existing ones are left as they are), then
  `/data/work/wt/selftest-<pid>-<hex>` and its `.git` (`0770`, group 10002) and `.git/config` (`0660`,
  group 10002), and runs `mw-sbx -- mw-sbx-probe --git-wt <wt>` with
  `MW_SBX_SPEC=rw <wt>, rw <wt>/.git, ro <wt>/.git/config, cwd <wt>` (one per line). The probe creates
  and removes a file in `<wt>` and in `.git`, then expects `rename` and `rmdir` of `.git` to fail with
  EBUSY and opening `.git/config` for writing to fail with EROFS. The worktree is removed afterwards;
  the parents stay.

`mw-sbx-test.c` runs during the image build (sandbox stage) and never reaches the runtime image. It
includes `mw-sbx.c` with `realpath` replaced by a lexical canonicaliser, so it needs no fixtures, and
runs each spec in a forked child: the accepted ones exit 0, the refused ones exit 125 with the refusal
line. It also checks the environment scrub against a fixed list.

It runs from a child of the engine, never as a `docker exec` command: runc still holds its own
capabilities at that exec, which bypasses the file mode and lets a wrong setup pass.
`runSandboxSelftest()` returns `launcher_missing` (spawn ENOENT), `launcher_refused` (exit 125) or `selftest_failed`, with the reason line.

## Status gate

`src/sandbox/status.ts`, computed once at boot after the data-dir is prepared and served read-only at `GET /sandbox` (behind the API key; `/health` carries nothing about it). `sandboxStatus()` starts as `selftest_pending`, reads `selftest_running` while a check runs, and is available only when every check passes, in this order, the first failure winning: the data-dir is `/data`, no `RERUN_FS_EXTRA_ROOTS` entry is or holds it (`data_dir_unsupported`); the image coworker exists (`coworker_absent`); the work folders pass the C14 boot check, and `sandbox-prepared.json` is a regular file owned by the engine, closed to group and others, strict to its schema, at data version 11 or later and naming this engine uid and uid 10002 (`permissions_not_prepared`); `/run/mw-sbx` is set up (`selftest_failed`); the launcher selftest passes. `checkedAt` is null only for the pending and running states. The shape is `sandboxStatusSchema` in `@moldwright/contracts`.

## AppArmor (`deploy/vps/apparmor/moldwright-engine`)

docker-default with `deny mount` replaced by `mount`, `pivot_root` and `userns`. `abi <abi/4.0>` is
required: without it the profile compiles in compat mode and `userns,` is not mediated at all. Beyond
docker-default, only `/proc/sys/user/max_user_namespaces` is writable (bwrap `--disable-userns` writes it).

## Seccomp (`deploy/vps/seccomp/moldwright-engine.json`)

The moby default plus `mount`, `umount2`, `pivot_root`, and `clone`/`unshare` with namespace flags except
`CLONE_NEWCGROUP` (and `CLONE_NEWTIME` for unshare). `clone3` stays ENOSYS so glibc falls back to `clone`.
