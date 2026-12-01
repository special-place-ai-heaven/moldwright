import os
import shutil
import subprocess
import tempfile


class Unavailable(RuntimeError):
    pass


def _rc(path, cmd, timeout, *, net=False, ro_extra=(), path_prefix=(), capture=False):
    with tempfile.TemporaryDirectory() as root:
        source = os.path.join(root, 'source')
        shutil.copytree(path, source, symlinks=True, ignore=shutil.ignore_patterns('.git'))
        args = ['/usr/bin/bwrap', '--unshare-all', '--die-with-parent', '--new-session', '--cap-drop', 'ALL', '--clearenv']
        if net:
            args.append('--share-net')
        for directory in ('/usr', '/bin', '/lib', '/lib64', '/sbin'):
            if os.path.isdir(directory):
                args.extend(('--ro-bind', directory, directory))
        for extra in ro_extra:
            if os.path.exists(extra):
                args.extend(('--ro-bind', os.path.realpath(extra), extra))
        search = ':'.join(list(path_prefix) + ['/usr/local/bin', '/usr/bin', '/bin'])
        sink = 'exec "$@" 2>&1' if capture else 'exec "$@" >/dev/null 2>&1'
        args.extend(('--dev', '/dev', '--proc', '/proc', '--tmpfs', '/tmp', '--dir', '/home/test',
                     '--bind', source, '/src', '--chdir', '/src', '--setenv', 'HOME', '/home/test',
                     '--setenv', 'PATH', search, '--', '/bin/sh', '-c',
                     'printf started; ' + sink, 'done-test', *cmd))
        try:
            p = subprocess.run(args, env={}, cwd=root, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                               stderr=subprocess.DEVNULL, timeout=timeout)
        except (OSError, subprocess.TimeoutExpired) as e:
            raise Unavailable('isolated done-test did not complete') from e
        if capture:
            if not p.stdout.startswith(b'started') or p.returncode < 0:
                raise Unavailable('isolated done-test did not execute')
            return p.returncode, p.stdout[len(b'started'):]
        if p.stdout != b'started' or not 0 <= p.returncode < 126:
            raise Unavailable('isolated done-test did not execute')
        return p.returncode


def run(base_path, head_path, cmd, timeout=600):
    base, head = _rc(base_path, cmd, timeout), _rc(head_path, cmd, timeout)
    verdict = 'passes_on_base' if base == 0 else 'fails_on_head' if head else 'ok'
    return {'verdict': verdict, 'base': base, 'head': head}
