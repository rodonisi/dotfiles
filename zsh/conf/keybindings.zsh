autoload -Uz up-line-or-beginning-search down-line-or-beginning-search
zle -N up-line-or-beginning-search
zle -N down-line-or-beginning-search

for km in viins emacs; do
  bindkey -M $km '^[[A' up-line-or-beginning-search
  bindkey -M $km '^[[B' down-line-or-beginning-search
  bindkey -M $km '^[OA' up-line-or-beginning-search
  bindkey -M $km '^[OB' down-line-or-beginning-search
  bindkey -M $km '^P' up-line-or-beginning-search
  bindkey -M $km '^N' down-line-or-beginning-search
done
