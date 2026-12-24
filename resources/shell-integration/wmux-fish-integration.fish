# wmux fish integration. Loaded by fish --init-command after the user's config.
if set -q __wmux_fish_loaded
    return
end
set -g __wmux_fish_loaded 1
set -e WMUX_FISH_SCRIPT
set -gx WMUX 1
if set -q WMUX_CLI_BIN
    fish_add_path --path --move $WMUX_CLI_BIN
end
set -g __wmux_git_script (status dirname)/wmux-bash-integration.sh
set -g __wmux_fish_seq 0
set -g __wmux_first_prompt 1
set -g __wmux_last_status 0

function __wmux_report
    set -l message "$argv[1]"
    if test -z "$message"; or not command -q wmux
        return
    end
    command wmux raw-v1 "$message" >/dev/null 2>&1 &
    disown $last_pid 2>/dev/null
end

function __wmux_next_seq
    set -g __wmux_fish_seq (math $__wmux_fish_seq + 1)
end

function __wmux_report_prompt
    set -l exit_code $argv[1]
    if not set -q WMUX_SURFACE_ID
        return
    end
    /bin/zsh -fc 'source "$1"; _wmux_report_git' wmux "$__wmux_git_script" >/dev/null 2>&1 &
    disown $last_pid 2>/dev/null

    set -l cwd_suffix " $PWD"
    # A line-framed report cannot represent these names; still deliver the state.
    if string match -rq '[\r\n]' -- "$PWD"
        set cwd_suffix ''
    end
    __wmux_next_seq
    if contains -- $exit_code 130 137 143
        __wmux_report "report_shell_state $WMUX_SURFACE_ID seq=$__wmux_fish_seq interrupted$cwd_suffix"
    else
        __wmux_report "report_shell_state $WMUX_SURFACE_ID seq=$__wmux_fish_seq idle$cwd_suffix"
    end
end

function __wmux_fish_preexec --on-event fish_preexec
    if not set -q WMUX_SURFACE_ID
        return
    end
    printf '\e]133;C\e\\'
    __wmux_next_seq
    __wmux_report "report_shell_state $WMUX_SURFACE_ID seq=$__wmux_fish_seq running"

    set -l command_line "$argv[1]"
    set -l first (string split -m 1 ' ' -- $command_line)[1]
    set -l base (string split -r -m 1 '/' -- $first)[-1]
    if test "$base" = ssh; or test "$base" = ssh.exe
        __wmux_next_seq
        __wmux_report "report_command $WMUX_SURFACE_ID seq=$__wmux_fish_seq $command_line"
    end
end

function __wmux_fish_postexec --on-event fish_postexec
    set -g __wmux_last_status $status
    set -l exit_code $__wmux_last_status
    if set -q WMUX_SURFACE_ID
        printf '\e]133;D;%s\e\\' $exit_code
    end
    __wmux_report_prompt $exit_code
end

function __wmux_restore_status
    return $argv[1]
end

if functions -q fish_prompt; and not functions -q __wmux_original_fish_prompt
    functions --copy fish_prompt __wmux_original_fish_prompt
    function fish_prompt
        set -l exit_code $__wmux_last_status
        if test -n "$__wmux_first_prompt"
            set -g __wmux_first_prompt ''
            __wmux_report_prompt $exit_code
        end
        if set -q WMUX_SURFACE_ID
            printf '\e]133;A\e\\'
        end
        __wmux_restore_status $exit_code
        __wmux_original_fish_prompt
        if set -q WMUX_SURFACE_ID
            printf '\e]133;B\e\\'
        end
    end
end
