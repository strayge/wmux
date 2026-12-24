# User declarations must run at top level, with their real ZDOTDIR.
_wmux_zsh_wrapper=${${(%):-%x}:A:h}
if (( ${+WMUX_USER_ZDOTDIR} )); then
  export ZDOTDIR=$WMUX_USER_ZDOTDIR
else
  unset ZDOTDIR
fi
unset WMUX_USER_ZDOTDIR
[[ -r ${ZDOTDIR-$HOME}/.zshenv ]] && source "${ZDOTDIR-$HOME}/.zshenv"
if [[ -o interactive ]]; then
  _wmux_zdotdir_set=${+ZDOTDIR}
  _wmux_zdotdir=${ZDOTDIR-}
  ZDOTDIR=$_wmux_zsh_wrapper
else
  unset _wmux_zsh_wrapper
fi
