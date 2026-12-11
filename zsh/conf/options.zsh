# history
HISTFILE=$HOME/.zsh_history
HISTSIZE=100000
SAVEHIST=100000
setopt HIST_IGNORE_ALL_DUPS HIST_SAVE_NO_DUPS HIST_REDUCE_BLANKS \
       HIST_VERIFY SHARE_HISTORY INC_APPEND_HISTORY PROMPT_SUBST

# colors
autoload -Uz colors && colors
export CLICOLOR=1
export LESS=-R
export BAT_THEME=ansi
export MANPAGER="sh -c 'col -bx | bat -pp -l man --theme=ansi'"

zinit ice \
  atclone'perl -pi -e "s/^DIR .*/DIR 38;5;63;1/" LS_COLORS; gdircolors -b LS_COLORS > c.zsh' \
  atpull'%atclone' pick'c.zsh' nocompile'!'
zinit light trapd00r/LS_COLORS

if [[ -n $LS_COLORS ]]; then
  zstyle ':completion:*' list-colors "${(s.:.)LS_COLORS}"
fi

# completions
autoload -Uz compinit && compinit

# autosuggestions
ZSH_AUTOSUGGEST_HIGHLIGHT_STYLE='fg=8'
ZSH_AUTOSUGGEST_STRATEGY=(history)
ZSH_AUTOSUGGEST_USE_ASYNC=1
ZSH_AUTOSUGGEST_BUFFER_MAX_SIZE=20
ZSH_AUTOSUGGEST_HISTORY_IGNORE='?(#c50,)'
