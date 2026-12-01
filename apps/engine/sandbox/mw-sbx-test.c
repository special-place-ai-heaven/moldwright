#include <linux/openat2.h>
static long mw_test_openat2(const char *path, struct open_how *how);
#define MW_SBX_OPENAT2(path, how) mw_test_openat2((path), (how))
#define readlink mw_test_readlink
#define main mw_sbx_main
#include "mw-sbx.c"
#undef main
#define main mw_verify_main
#include "mw-sbx-verify.c"
#undef main
#undef readlink
#include <sys/socket.h>
#include <sys/un.h>
#include <sys/wait.h>

#ifndef MW_SBX_TEST_MAIN
#define MW_SBX_TEST_MAIN main
#endif

#define FAKE_FD_MAX 1024
#define FIXTURE_PATH_MAX 128

ssize_t readlink(const char *restrict path, char *restrict buf, size_t size);

static char fixture_root[FIXTURE_PATH_MAX];
static char fixture_dir[FIXTURE_PATH_MAX];
static char fixture_group_writable[FIXTURE_PATH_MAX];
static char fixture_sub[FIXTURE_PATH_MAX];
static char fixture_file[FIXTURE_PATH_MAX];
static char fixture_fifo[FIXTURE_PATH_MAX];
static char fixture_sock[FIXTURE_PATH_MAX];
static char fixture_link[FIXTURE_PATH_MAX];
static char *fake_paths[FAKE_FD_MAX];

static char *lexical_canonical(const char *name) {
    char *out = malloc(strlen(name) + 2);
    if (!out) return NULL;
    size_t n = 0;
    const char *p = name;
    while (*p) {
        while (*p == '/') p++;
        const char *start = p;
        while (*p && *p != '/') p++;
        size_t len = (size_t)(p - start);
        if (len == 0 || (len == 1 && start[0] == '.')) continue;
        if (len == 2 && start[0] == '.' && start[1] == '.') {
            while (n > 0 && out[n - 1] != '/') n--;
            if (n > 0) n--;
            continue;
        }
        out[n++] = '/';
        memcpy(out + n, start, len);
        n += len;
    }
    if (n == 0) out[n++] = '/';
    out[n] = '\0';
    return out;
}

static int has_component(const char *path, const char *name) {
    size_t len = strlen(name);
    for (const char *p = path; (p = strstr(p, name)) != NULL; p++) {
        if ((p == path || p[-1] == '/') && (p[len] == '\0' || p[len] == '/')) return 1;
    }
    return 0;
}

static const char *placeholder_for(const char *path) {
    const char *slash = strrchr(path, '/');
    const char *name = slash ? slash + 1 : path;
    if (strcmp(name, "file") == 0) return fixture_file;
    if (strcmp(name, "fifo") == 0) return fixture_fifo;
    if (strcmp(name, "sock") == 0) return fixture_sock;
    return fixture_dir;
}

static void forget_fake(long fd) {
    if (fd < 0 || fd >= FAKE_FD_MAX) return;
    free(fake_paths[fd]);
    fake_paths[fd] = NULL;
}

static long mw_test_openat2(const char *path, struct open_how *how) {
    if (is_under(path, fixture_root) || strcmp(path, "/") == 0) {
        long fd = syscall(SYS_openat2, AT_FDCWD, path, how, sizeof *how);
        forget_fake(fd);
        return fd;
    }
    if (has_component(path, "link")) {
        errno = ELOOP;
        return -1;
    }
    if (has_component(path, "enosys")) {
        errno = ENOSYS;
        return -1;
    }
    if (has_component(path, "eperm")) {
        errno = EPERM;
        return -1;
    }
    long fd = syscall(SYS_openat2, AT_FDCWD, placeholder_for(path), how, sizeof *how);
    if (fd < 0) return fd;
    forget_fake(fd);
    char *canonical = fd < FAKE_FD_MAX ? lexical_canonical(path) : NULL;
    if (!canonical) {
        close((int)fd);
        errno = ENOMEM;
        return -1;
    }
    fake_paths[fd] = canonical;
    return fd;
}

ssize_t mw_test_readlink(const char *restrict path, char *restrict buf, size_t size) {
    static const char prefix[] = "/proc/self/fd/";
    if (strncmp(path, prefix, sizeof prefix - 1) == 0) {
        char *end;
        long fd = strtol(path + sizeof prefix - 1, &end, 10);
        if (*end == '\0' && fd >= 0 && fd < FAKE_FD_MAX && fake_paths[fd]) {
            size_t len = strlen(fake_paths[fd]);
            if (len > size) len = size;
            memcpy(buf, fake_paths[fd], len);
            return (ssize_t)len;
        }
    }
    return readlink(path, buf, size);
}

static const char *const ACCEPTED[] = {
    "ro /run/mw-sbx/a",
    "rw /data/work/wt/a",
    "rw /data/work/wt/a/sub",
    "rw /data/sbx-home/a",
    "ro /app",
    "ro /etc",
    "ro /usr/local/lib",
    "ro /data/tools/bin",
    "rw /data/shared",
    "rw /data/work/wt/a\ncwd /data/work/wt/a/sub",
    "cwd /tmp",
    "rw /data/work/wt/a\nrw /data/work/wt/a/.git\nro /data/work/wt/a/.git/config\nro /data/work/wt/a/.git/hooks",
    "rw /data/work/wt/a\nrw /data/work/wt/ab",
    "rw /data/work/wt/ab\nrw /data/work/wt/a",
    "ro /data/work/wt/a\nrw /data/work/wt/a/.git",
    "rw /data/work/wt/a\nrw /data/work/wt/a/.git\nro /data/work/wt/a/.git/config\nro /data/work/wt/a/.git/hooks\nro /data/work/wt/a/.git/info\nrw /data/work/wt/a/.git/objects\nro /data/work/wt/a/.git/objects/info\ncwd /data/work/wt/a",
    "rw /data/work/wt/a\nrw /data/work/wt/ab\nrw /data/work/wt/ab/c",
    "ro /usr",
    "env FOO\nenv _x9\nrw /data/work/wt/a",
    "rw /data/agents/a/workspace",
    "rw /data/agents/a/db",
};

static const char *const SHADOWED[] = {
    "ro /data/work/wt/a/.git/config\nrw /data/work/wt/a",
    "rw /data/work/wt/a\nrw /data/work/wt/a",
    "ro /data/work/wt/a\nro /data/work/wt/a",
    "rw /data/work/wt/a/.git\nro /data/work/wt/a",
    "ro /data/work/wt/a/.git/config\nrw /data/work/wt/b\nrw /data/work/wt/a",
};
#define SHADOWED_REFUSAL "bind is shadowed by a later bind"

static const char *const REFUSED[] = {
    "rw /run/mw-sbx/a",
    "ro /run/mw-sbx/a/b",
    "ro /run/mw-sbx",
    "ro /run/mw-sbx/",
    "ro /run",
    "ro /run/user",
    "ro /tmp",
    "ro /tmp/x",
    "ro /home",
    "ro /home/rerun",
    "rw /app",
    "rw /app/x",
    "rw /etc",
    "rw /usr/local",
    "rw /usr/local/bin",
    "rw /usr",
    "rw /usr/bin",
    "rw /var",
    "ro /var",
    "ro /var/tmp",
    "rw /data/tools/bin",
    "rw /data/mcp-packages",
    "rw /data/work/wt",
    "rw /data/work",
    "rw /data/sbx-home",
    "rw /data/work/wt/a/../b",
    "rw /data/work/other/a",
    "xx /data/shared",
    "rw  /data/shared",
    "cwd /tmp/x",
    "rw /data/sharedx",
    "ro /data/sharedx",
    "rw /data/agents/a",
    "rw /data/agents/a/data",
    "ro /data/agents/a/data/system.db",
    "rw /data/agents/a/dbx",
    "rw /data/agents/a/workspacex",
};

struct expected_refusal {
    const char *spec;
    const char *needle;
};

static const struct expected_refusal PIN_REFUSED[] = {
    { "rw /data/work/wt/link/x", "path has a symlink component" },
    { "rw /data/work/wt/a//b", "path is not canonical" },
    { "rw /data/work/wt/a/./b", "path is not canonical" },
    { "rw /data/work/wt/a/", "path is not canonical" },
    { "rw /data/work/wt/a/../b", "path is not canonical" },
    { "ro /run/mw-sbx/file", "path type does not match the bind kind" },
    { "ro /run/mw-sbx/sock", "path type does not match the bind kind" },
    { "rw /data/work/wt/fifo", "path type does not match the bind kind" },
    { "ro /data/work/wt/a/sock", "path type does not match the bind kind" },
    { "rw /data/work/wt/enosys", "openat2 is not available or blocked (ENOSYS)" },
    { "rw /data/work/wt/eperm", "openat2 is not available or blocked (EPERM)" },
    { "rw /data/work/wt/a\ncwd /data/work/wt/a/file", "path type does not match the bind kind" },
};

#define NESTED_REFUSAL "nested bind's parent is not a bind"
#define ENV_NAME_REFUSAL "env name is not [A-Za-z_][A-Za-z0-9_]*"
#define ENV_DENIED_REFUSAL "env name is not allowed"
#define ENGINE_ONLY_REFUSAL "path is engine-only: "

static const struct expected_refusal RULE_REFUSED[] = {
    { "rw /data/work/wt/a\nro /data/work/wt/a/.git/objects/info", NESTED_REFUSAL },
    { "rw /data/work/wt/a\nro /data/work/wt/a/.git/config", NESTED_REFUSAL },
    { "rw /data/work/wt/a\nrw /data/work/wt/a/.git\nro /data/work/wt/a/.git/objects/info", NESTED_REFUSAL },
    { "ro /etc\nro /etc/a/b", NESTED_REFUSAL },
    { "env LD_PRELOAD", ENV_DENIED_REFUSAL },
    { "env MALLOC_CHECK_", ENV_DENIED_REFUSAL },
    { "env TMPDIR", ENV_DENIED_REFUSAL },
    { "env MW_SBX_VERIFIED", ENV_DENIED_REFUSAL },
    { "env MW_SBX_SPEC", ENV_DENIED_REFUSAL },
    { "env GIT_CONFIG_COUNT", ENV_DENIED_REFUSAL },
    { "env GIT_CONFIG_PARAMETERS", ENV_DENIED_REFUSAL },
    { "env GIT_CONFIG", ENV_DENIED_REFUSAL },
    { "env GIT_CONFIG_KEY_0", ENV_DENIED_REFUSAL },
    { "ro /data/work/repos/a", ENGINE_ONLY_REFUSAL },
    { "rw /data/work/repos/a", ENGINE_ONLY_REFUSAL },
    { "ro /data/work/repos", ENGINE_ONLY_REFUSAL },
    { "rw /data/work/repos", ENGINE_ONLY_REFUSAL },
    { "ro /data/work/repos/a/.git/config", ENGINE_ONLY_REFUSAL },
    { "rw /data/work/wt/a\ncwd /data/work/repos/a", ENGINE_ONLY_REFUSAL },
    { "env 1BAD", ENV_NAME_REFUSAL },
    { "env A B", ENV_NAME_REFUSAL },
    { "env A=B", ENV_NAME_REFUSAL },
    { "env ", ENV_NAME_REFUSAL },
    { "env FOO\nenv FOO", "env name is given twice" },
};

static int failed;
static int passed;

static void report(int ok, const char *label, const char *spec, const char *detail) {
    printf("mw-sbx-test: %s %s: ", ok ? "ok" : "FAIL", label);
    for (const char *c = spec; *c; c++) {
        if (*c == '\n') fputs("\\n", stdout);
        else putchar(*c);
    }
    printf("%s%s\n", detail[0] ? " -> " : "", detail);
    if (ok) passed++;
    else failed++;
}

typedef void (*child_fn)(const void *arg);

static int run_child(child_fn fn, const void *arg, char *err, size_t size, int *status) {
    int fds[2];
    if (pipe(fds) != 0) return 0;
    fflush(stdout);
    pid_t pid = fork();
    if (pid < 0) {
        close(fds[0]);
        close(fds[1]);
        return 0;
    }
    if (pid == 0) {
        close(fds[0]);
        if (dup2(fds[1], STDERR_FILENO) < 0) _exit(99);
        close(fds[1]);
        fn(arg);
        _exit(0);
    }
    close(fds[1]);
    size_t used = 0;
    for (;;) {
        ssize_t got = read(fds[0], err + used, size - 1 - used);
        if (got <= 0) break;
        used += (size_t)got;
        if (used == size - 1) break;
    }
    close(fds[0]);
    err[used] = '\0';
    err[strcspn(err, "\n")] = '\0';
    return waitpid(pid, status, 0) == pid;
}

static void check_child(const char *label, const char *shown, child_fn fn, const void *arg, int expected, const char *needle) {
    char err[MAX_LINE + 256];
    int status = 0;
    if (!run_child(fn, arg, err, sizeof err, &status)) {
        report(0, label, shown, strerror(errno));
        return;
    }
    if (!WIFEXITED(status)) {
        report(0, label, shown, "child did not exit normally");
        return;
    }
    int code = WEXITSTATUS(status);
    if (code != expected) {
        char detail[MAX_LINE + 320];
        snprintf(detail, sizeof detail, "exit %d, stderr: %s", code, err);
        report(0, label, shown, detail);
        return;
    }
    if (expected == 125 && strncmp(err, "mw-sbx: refused: ", 17) != 0) {
        report(0, label, shown, "stderr does not start with mw-sbx: refused: ");
        return;
    }
    if (needle && !strstr(err, needle)) {
        report(0, label, shown, "stderr does not contain the expected refusal");
        return;
    }
    report(1, label, shown, err);
}

static void parse_child(const void *arg) {
    char *copy = strdup(arg);
    if (!copy) _exit(98);
    struct bind binds[MAX_BINDS];
    memset(binds, 0, sizeof binds);
    const char *cwd = "/tmp";
    struct env_names env = { 0, { NULL } };
    parse_spec(copy, binds, &cwd, &env);
}

static void run_case(const char *spec, int expected, const char *needle) {
    check_child(expected == 0 ? "accept" : "refuse", spec, parse_child, spec, expected, needle);
}

struct pin_case {
    const char *path;
    enum pin_kind kind;
};

static void pin_child(const void *arg) {
    const struct pin_case *pin = arg;
    struct stat pinned;
    struct stat direct;
    int fd = pin_source(pin->path, pin->kind, &pinned);
    int flags = fcntl(fd, F_GETFD);
    if (stat(pin->path, &direct) != 0 || direct.st_dev != pinned.st_dev || direct.st_ino != pinned.st_ino) _exit(3);
    if (flags < 0 || (flags & FD_CLOEXEC)) _exit(4);
    if (close(fd) != 0) _exit(5);
}

static void pin_case(const char *suffix, enum pin_kind kind, int expected, const char *needle) {
    char path[FIXTURE_PATH_MAX * 2];
    snprintf(path, sizeof path, "%s%s", fixture_root, suffix);
    struct pin_case pin = { path, kind };
    check_child(expected == 0 ? "pin accept" : "pin refuse", path, pin_child, &pin, expected, needle);
}

static void verify_args_case(int argc, char **argv, int accept) {
    static struct verify_args args;
    memset(&args, 0, sizeof args);
    const char *failure = verify_parse_args(argc, argv, &args);
    char shown[256] = "";
    for (int i = 1; i < argc; i++) {
        size_t used = strlen(shown);
        snprintf(shown + used, sizeof shown - used, "%s[%s]", i > 1 ? " " : "", argv[i]);
    }
    int ok = accept ? failure == NULL : failure != NULL;
    report(ok, accept ? "verify args accept" : "verify args refuse", shown, failure ? failure : "");
}

#define VERIFY_ARGS(accept, ...) do { \
        char *argv_[] = { "mw-sbx-verify", __VA_ARGS__, NULL }; \
        verify_args_case((int)(sizeof argv_ / sizeof argv_[0]) - 1, argv_, (accept)); \
    } while (0)

static void verify_parser_cases(void) {
    VERIFY_ARGS(1, "1", "rw", "1:2", "/a", "--", "cmd");
    VERIFY_ARGS(1, "0", "--", "cmd", "x");
    VERIFY_ARGS(1, "2", "ro", "0:0", "/a", "rw", "18446744073709551615:5", "/b", "--", "c", "--");
    VERIFY_ARGS(0, "2", "rw", "1:2", "/a", "--", "c");
    VERIFY_ARGS(0, "0", "rw", "1:2", "/a", "--", "c");
    VERIFY_ARGS(0, "65", "--", "c");
    VERIFY_ARGS(0, "-1", "--", "c");
    VERIFY_ARGS(0, "+1", "rw", "1:2", "/a", "--", "c");
    VERIFY_ARGS(0, " 1", "rw", "1:2", "/a", "--", "c");
    VERIFY_ARGS(0, "1x", "rw", "1:2", "/a", "--", "c");
    VERIFY_ARGS(0, "", "--", "c");
    VERIFY_ARGS(0, "1", "rw", "1:2", "/a", "c");
    VERIFY_ARGS(0, "1", "rw", "1:2", "/a", "--");
    VERIFY_ARGS(0, "1", "RW", "1:2", "/a", "--", "c");
    VERIFY_ARGS(0, "1", "rw", "12", "/a", "--", "c");
    VERIFY_ARGS(0, "1", "rw", ":2", "/a", "--", "c");
    VERIFY_ARGS(0, "1", "rw", "1:", "/a", "--", "c");
    VERIFY_ARGS(0, "1", "rw", "1:2:3", "/a", "--", "c");
    VERIFY_ARGS(0, "1", "rw", "1:-2", "/a", "--", "c");
    VERIFY_ARGS(0, "1", "rw", "18446744073709551616:2", "/a", "--", "c");
    VERIFY_ARGS(0, "1", "rw", "1:2", "a", "--", "c");
    char *only_count[] = { "mw-sbx-verify", NULL };
    verify_args_case(1, only_count, 0);
}

static void verify_bind_case(const char *label, const char *dest, const char *id_source, int read_only, unsigned long long ino_delta, const char *needle) {
    struct stat st;
    if (stat(id_source, &st) != 0) {
        report(0, label, dest, strerror(errno));
        return;
    }
    struct verify_expect bind = { read_only, (unsigned long long)st.st_dev, (unsigned long long)st.st_ino + ino_delta, dest };
    const char *failure = verify_bind(&bind);
    int ok = needle ? failure != NULL && strstr(failure, needle) != NULL : failure == NULL;
    report(ok, label, dest, failure ? failure : "");
}

static void verify_bind_cases(void) {
    verify_bind_case("verify bind accept", "/", "/", 0, 0, NULL);
    verify_bind_case("verify bind refuse", fixture_dir, fixture_dir, 0, 0, "mount root");
    verify_bind_case("verify bind refuse", fixture_link, fixture_dir, 0, 0, "dest is a symlink");
    char through_link[FIXTURE_PATH_MAX * 2];
    snprintf(through_link, sizeof through_link, "%s/x", fixture_link);
    verify_bind_case("verify bind refuse", through_link, fixture_sub, 0, 0, "dest has a symlink component");
    verify_bind_case("verify bind refuse", fixture_dir, fixture_dir, 0, 1, "does not match the pinned source");
    verify_bind_case("verify bind refuse", "/", "/", 0, 1, "does not match the pinned source");
    verify_bind_case("verify bind refuse", "/x/enosys", "/", 0, 0, "openat2 is not available or blocked (ENOSYS)");
    verify_bind_case("verify bind refuse", "/x/eperm", "/", 0, 0, "openat2 is not available or blocked (EPERM)");
}

static void env_case(const char *spec, const char *unchecked_name, const char *const *expected, size_t expected_count) {
    char *input[] = {
        "PATH=/usr/bin", "LD_PRELOAD=/nonexistent.so", "LD_LIBRARY_PATH=/x", "LD_AUDIT=/x", "GCONV_PATH=/x",
        "GLIBC_TUNABLES=x", "LOCPATH=/x", "MALLOC_ARENA_MAX=1", "MALLOC_CHECK_=3", "HOSTALIASES=/x",
        "RES_OPTIONS=x", "LOCALDOMAIN=x", "NLSPATH=/x", "TMPDIR=/evil", "LD_BROKEN", "HOME=/h",
        "XLD_PRELOAD=keep", "GETCONF_DIR=/x", "NIS_PATH=x", "RESOLV_HOST_CONF=/x", "TZDIR=/x", "LANG=C",
        "LC_ALL=C", "TERM=xterm", "TZ=UTC", "FOO=1", "SECRET_TOKEN=x", "MW_SBX_VERIFIED=9", "PATHX=/x", "PATH",
        "GIT_CONFIG_COUNT=1", "GIT_CONFIG_KEY_0=x", "GIT_CONFIG_VALUE_0=y", "GIT_CONFIG_PARAMETERS='x'",
        "GIT_CONFIG_GLOBAL=/x", "GIT_CONFIG_SYSTEM=/x", "GIT_CONFIG=/x", NULL,
    };
    char *copy = strdup(spec);
    if (!copy) {
        report(0, "env", spec, "strdup failed");
        return;
    }
    struct bind binds[MAX_BINDS];
    struct env_names env = { 0, { NULL } };
    const char *cwd = "/tmp";
    parse_spec(copy, binds, &cwd, &env);
    if (unchecked_name) env.names[env.count++] = unchecked_name;
    char **out = scrubbed_environ(input, &env);
    size_t n = 0;
    int same = 1;
    for (; out[n]; n++) {
        if (n >= expected_count || strcmp(out[n], expected[n]) != 0) same = 0;
    }
    if (n != expected_count) same = 0;
    free(out);
    free(copy);
    report(same, "env", spec, same ? "" : "scrubbed_environ output differs from the expected list");
}

static void env_cases(void) {
    static const char *const kept[] = { "PATH=/usr/bin", "HOME=/h", "LANG=C", "LC_ALL=C", "TERM=xterm", "TZ=UTC", "TMPDIR=/tmp" };
    static const char *const named[] = { "PATH=/usr/bin", "HOME=/h", "XLD_PRELOAD=keep", "LANG=C", "LC_ALL=C", "TERM=xterm", "TZ=UTC", "FOO=1", "TMPDIR=/tmp" };
    env_case("", NULL, kept, sizeof kept / sizeof kept[0]);
    env_case("env FOO\nenv XLD_PRELOAD", "LD_PRELOAD", named, sizeof named / sizeof named[0]);
    env_case("env FOO\nenv XLD_PRELOAD", "GIT_CONFIG_COUNT", named, sizeof named / sizeof named[0]);
}

static char too_many_env[(MAX_ENV_NAMES + 1) * 16];

static void too_many_env_case(void) {
    size_t used = 0;
    for (int i = 0; i <= MAX_ENV_NAMES; i++) used += (size_t)snprintf(too_many_env + used, sizeof too_many_env - used, "env E%d\n", i);
    run_case(too_many_env, 125, "too many env lines");
}

struct verify_main_case {
    char **argv;
    const char *preset;
};

static void exit_if_marker_set(void) {
    if (getenv(VERIFIED_ENV)) _exit(124);
}

static void verify_main_child(const void *arg) {
    const struct verify_main_case *main_case = arg;
    int argc = 0;
    while (main_case->argv[argc]) argc++;
    if (main_case->preset) setenv(VERIFIED_ENV, main_case->preset, 1);
    else if (unsetenv(VERIFIED_ENV) != 0 || atexit(exit_if_marker_set) != 0) _exit(97);
    _exit(mw_verify_main(argc, main_case->argv));
}

static void verify_marker_cases(void) {
    char *set_argv[] = { "mw-sbx-verify", "0", "--", "/bin/sh", "-c", "test \"$MW_SBX_VERIFIED\" = 0", NULL };
    struct verify_main_case set_case = { set_argv, "junk" };
    check_child("verify marker set", "0 -- sh -c test MW_SBX_VERIFIED = 0", verify_main_child, &set_case, 0, NULL);
    struct stat st;
    if (stat("/", &st) != 0) {
        report(0, "verify marker unset", "/", strerror(errno));
        return;
    }
    char id[48];
    snprintf(id, sizeof id, "%llu:%llu", (unsigned long long)st.st_dev, (unsigned long long)st.st_ino + 1);
    char *refused_argv[] = { "mw-sbx-verify", "1", "rw", id, "/", "--", "/bin/sh", "-c", "exit 0", NULL };
    struct verify_main_case refused_case = { refused_argv, NULL };
    check_child("verify marker unset", "1 rw <wrong id> / -- sh", verify_main_child, &refused_case, 125, "does not match the pinned source");
}

static int fixture_path(char out[FIXTURE_PATH_MAX], const char *name) {
    int written = snprintf(out, FIXTURE_PATH_MAX, "%s/%s", fixture_root, name);
    return written > 0 && written < FIXTURE_PATH_MAX;
}

static int make_socket(const char *path) {
    struct sockaddr_un addr;
    memset(&addr, 0, sizeof addr);
    addr.sun_family = AF_UNIX;
    if (strlen(path) >= sizeof addr.sun_path) return 0;
    memcpy(addr.sun_path, path, strlen(path) + 1);
    int sock = socket(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC, 0);
    if (sock < 0) return 0;
    int bound = bind(sock, (struct sockaddr *)&addr, (socklen_t)sizeof addr) == 0;
    close(sock);
    return bound;
}

static int setup_fixtures(void) {
    snprintf(fixture_root, sizeof fixture_root, "/tmp/mw-sbx-test.XXXXXX");
    if (!mkdtemp(fixture_root)) return 0;
    if (!fixture_path(fixture_dir, "d") || !fixture_path(fixture_group_writable, "gw") || !fixture_path(fixture_sub, "d/x") || !fixture_path(fixture_file, "f")
        || !fixture_path(fixture_fifo, "q") || !fixture_path(fixture_sock, "s") || !fixture_path(fixture_link, "sl")) return 0;
    if (mkdir(fixture_dir, 0700) != 0 || mkdir(fixture_sub, 0700) != 0) return 0;
    if (mkdir(fixture_group_writable, 0700) != 0 || chmod(fixture_group_writable, 0770) != 0) return 0;
    int fd = open(fixture_file, O_CREAT | O_EXCL | O_WRONLY | O_CLOEXEC, 0600);
    if (fd < 0) return 0;
    close(fd);
    if (mkfifo(fixture_fifo, 0600) != 0 || !make_socket(fixture_sock) || symlink("d", fixture_link) != 0) return 0;
    return 1;
}

static void cleanup_fixtures(void) {
    unlink(fixture_link);
    unlink(fixture_sock);
    unlink(fixture_fifo);
    unlink(fixture_file);
    rmdir(fixture_group_writable);
    rmdir(fixture_sub);
    rmdir(fixture_dir);
    rmdir(fixture_root);
}

static void pin_cases(void) {
    pin_case("/d", PIN_TREE, 0, NULL);
    pin_case("/d/x", PIN_CWD, 0, NULL);
    pin_case("/f", PIN_TREE, 0, NULL);
    pin_case("/sl/x", PIN_TREE, 125, "path has a symlink component");
    pin_case("/sl", PIN_TREE, 125, "path type does not match the bind kind");
    pin_case("//d", PIN_TREE, 125, "path is not canonical");
    pin_case("/./d", PIN_TREE, 125, "path is not canonical");
    pin_case("/d/", PIN_TREE, 125, "path is not canonical");
    pin_case("/d/x/../x", PIN_TREE, 125, "path is not canonical");
    pin_case("/q", PIN_TREE, 125, "path type does not match the bind kind");
    pin_case("/s", PIN_TREE, 125, "path type does not match the bind kind");
    pin_case("/f", PIN_EGRESS, 125, "path type does not match the bind kind");
    pin_case("/f", PIN_CWD, 125, "path type does not match the bind kind");
    pin_case("/missing", PIN_TREE, 125, "path does not resolve");
    pin_case("/d", PIN_EGRESS, 0, NULL);
    pin_case("/gw", PIN_EGRESS, 125, "egress dir is writable by group or others");
}

static void spec_cases(void) {
    for (size_t i = 0; i < sizeof ACCEPTED / sizeof ACCEPTED[0]; i++) run_case(ACCEPTED[i], 0, NULL);
    for (size_t i = 0; i < sizeof REFUSED / sizeof REFUSED[0]; i++) run_case(REFUSED[i], 125, NULL);
    for (size_t i = 0; i < sizeof SHADOWED / sizeof SHADOWED[0]; i++) run_case(SHADOWED[i], 125, SHADOWED_REFUSAL);
    for (size_t i = 0; i < sizeof PIN_REFUSED / sizeof PIN_REFUSED[0]; i++) run_case(PIN_REFUSED[i].spec, 125, PIN_REFUSED[i].needle);
    for (size_t i = 0; i < sizeof RULE_REFUSED / sizeof RULE_REFUSED[0]; i++) run_case(RULE_REFUSED[i].spec, 125, RULE_REFUSED[i].needle);
    too_many_env_case();
}

int MW_SBX_TEST_MAIN(void) {
    if (!setup_fixtures()) {
        printf("mw-sbx-test: FAIL fixtures: %s\n", strerror(errno));
        cleanup_fixtures();
        return 1;
    }
    spec_cases();
    pin_cases();
    verify_parser_cases();
    verify_bind_cases();
    verify_marker_cases();
    env_cases();
    cleanup_fixtures();
    if (failed) {
        printf("mw-sbx-test: FAIL %d of %d\n", failed, failed + passed);
        return 1;
    }
    printf("mw-sbx-test: PASS %d\n", passed);
    return 0;
}
