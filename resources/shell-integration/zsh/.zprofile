if (( _wmux_zdotdir_set )); then
  ZDOTDIR=$_wmux_zdotdir
else
  unset ZDOTDIR
fi
[[ -r ${ZDOTDIR-$HOME}/.zprofile ]] && source "${ZDOTDIR-$HOME}/.zprofile"
_wmux_zdotdir_set=${+ZDOTDIR}
_wmux_zdotdir=${ZDOTDIR-}
ZDOTDIR=$_wmux_zsh_wrapper
