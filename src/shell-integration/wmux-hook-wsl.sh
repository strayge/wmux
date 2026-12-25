#!/bin/sh
# wmux: Claude Code hook for a WSL distro (#428).
#
# wmux registers this in the distro's ~/.claude/settings.json (wsl-claude-hooks.ts),
# so Claude Code running INSIDE a WSL pane reports to wmux the way it does on
# Windows. Every hook command there reads
#
#   [ ! -f "${WMUX_BASH_SCRIPT%/*}/wmux-hook-wsl.sh" ] || sh "${WMUX_BASH_SCRIPT%/*}/wmux-hook-wsl.sh" <args>
#
# Outside a wmux WSL pane WMUX_BASH_SCRIPT is unset, no such file exists and the
# hook ends at once, so Claude in another terminal pays nothing. Inside one it is
# this file's /mnt path neighbour, so the command stays right when wmux moves or
# updates. The existence test, rather than `[ -z "$WMUX_BASH_SCRIPT" ]`, matters
# under a wmux that predates this file: dash exits 2 when it cannot open a
# script, and Claude Code reads exit 2 from a PreToolUse hook as "block the tool".
#
# The transport is the one the bash integration uses for its reports: Linux
# node cannot open the Windows pipe, so the Windows runtime wmux resolved for the
# pane (WMUX_WSL_NODE, a /mnt path) runs the Windows wmux-hook.js through
# interop. WSLENV carries WMUX_SURFACE_ID, WMUX_PIPE and the token back out
# (pane-browser-env.ts). Claude's payload arrives on stdin and goes straight
# through to the hook.
#
# POSIX sh, not bash: Claude Code runs hook commands with /bin/sh, which is dash
# on Debian and Ubuntu. Always exits 0, whatever happened, so a hook never fails
# or blocks a Claude turn (see the last line).

# Only the launch-local plugin passes --wmux-pane. Read Linux's effective
# settings before starting Windows interop; persistent hooks keep their old path.
# A missing JSON parser or an ambiguous configuration silently disables this
# optional report, never the user's Claude hook or tool.
for _wmux_arg do
    if [ "$_wmux_arg" = --wmux-pane ]; then
        [ "${WMUX-}" = 1 ] && [ -n "${WMUX_SURFACE_ID-}" ] && [ -n "${WMUX_PIPE-}" ] && [ -n "${WMUX_PIPE_TOKEN-}" ] || exit 0
        python3 -I -S -B - "${CLAUDE_PLUGIN_ROOT-}" >/dev/null 2>&1 <<'PY' || exit 0
import json
import os
import stat
import sys
from pathlib import Path


def permitted():
    """Fail closed rather than report twice or read a Windows home by mistake."""
    plugin = sys.argv[1]
    if not os.path.isabs(plugin):
        return False
    inherited = os.environ.get('CLAUDE_CODE_PLUGIN_DIRS', '')
    if inherited and (len(inherited.split(':')) != 1 or
                      os.path.realpath(inherited) != os.path.realpath(plugin)):
        return False
    home = os.environ.get('HOME', '')
    config = os.environ.get('CLAUDE_CONFIG_DIR') or os.path.join(home, '.claude')
    if not os.path.isabs(home) or not os.path.isabs(config):
        return False
    project = os.environ.get('CLAUDE_PROJECT_DIR') or os.getcwd()
    if not os.path.isabs(project):
        return False
    files = (Path(config) / 'settings.json', Path('/etc/claude-code/managed-settings.json'),
             Path(project) / '.claude/settings.json', Path(project) / '.claude/settings.local.json')
    for file in files:
        try:
            fd = os.open(file, os.O_RDONLY | os.O_NONBLOCK)
        except FileNotFoundError:
            if os.path.lexists(file):
                return False
            continue
        with os.fdopen(fd, 'rb') as stream:
            info = os.fstat(stream.fileno())
            if not stat.S_ISREG(info.st_mode) or not info.st_mode & 0o444 or info.st_size > 2 * 1024 * 1024:
                return False
            raw = stream.read(2 * 1024 * 1024 + 1)
            if len(raw) > 2 * 1024 * 1024:
                return False
        settings = json.loads(raw.decode('utf-8'))
        if not isinstance(settings, dict) or settings.get('disableAllHooks') is True:
            return False
        plugins = settings.get('enabledPlugins', {})
        if not isinstance(plugins, dict) or any('wmux' in name.lower() and value for name, value in plugins.items()):
            return False
        hooks = settings.get('hooks', {})
        if not isinstance(hooks, dict) or any(not isinstance(entries, list) for entries in hooks.values()):
            return False
        text = json.dumps(hooks).lower()
        if 'wmux-hook' in text or 'wmux-claude-status' in text:
            return False
    return True


try:
    sys.exit(0 if permitted() else 1)
except Exception:
    sys.exit(1)
PY
        break
    fi
done

[ -n "${WMUX_WSL_NODE-}" ] && [ -x "$WMUX_WSL_NODE" ] && [ -n "${WMUX_CLI-}" ] || exit 0

_wmux_hook_js="$(wslpath -w "${WMUX_CLI%/*}/wmux-hook.js" 2>/dev/null)"
[ -n "$_wmux_hook_js" ] || exit 0

# wmux's own binary as the runtime (no node installed, #187) runs a script only
# under ELECTRON_RUN_AS_NODE, and interop hands it only what WSLENV names.
if [ -n "${WMUX_NODE_ELECTRON-}" ]; then
    ELECTRON_RUN_AS_NODE=1
    WSLENV="${WSLENV:+$WSLENV:}ELECTRON_RUN_AS_NODE"
    export ELECTRON_RUN_AS_NODE WSLENV
fi

# `--host wsl` marks the session id as living in this distro's ~/.claude, not
# Windows'. Startup prunes ids without a transcript, and it can only read the
# Windows one; without the mark every WSL conversation looked dead there and
# restore never typed its `claude --resume` (#428).
#
# Not `exec`: the runtime's status must never become the hook's. With interop
# off (`[interop] enabled=false`, or systemd dropping the WSLInterop binfmt) the
# kernel refuses the Windows binary, and dash and busybox then retry it as a
# shell script, which ends in a syntax error: exit 2, which Claude Code reads as
# "block the tool" on PreToolUse and "do not stop" on Stop.
"$WMUX_WSL_NODE" "$_wmux_hook_js" "$@" --host wsl
exit 0
