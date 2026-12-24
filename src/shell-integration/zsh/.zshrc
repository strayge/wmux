if (( _wmux_zdotdir_set )); then
  ZDOTDIR=$_wmux_zdotdir
else
  unset ZDOTDIR
fi
# /etc/zshrc picked the wrapper directory before zsh reached this file.
if [[ ${HISTFILE-} == "$_wmux_zsh_wrapper/.zsh_history" ]]; then
  HISTFILE=${ZDOTDIR:-$HOME}/.zsh_history
fi
[[ -r ${ZDOTDIR-$HOME}/.zshrc ]] && source "${ZDOTDIR-$HOME}/.zshrc"
path=("$WMUX_CLI_BIN" ${path:#"$WMUX_CLI_BIN"})
source "$_wmux_zsh_wrapper/../wmux-bash-integration.sh"
unset _wmux_zdotdir_set _wmux_zdotdir _wmux_zsh_wrapper
