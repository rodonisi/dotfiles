# Prompt
eval "$(starship init zsh)"

# Carapace (after zinit's compinit so bridges register on a live compdef)
export CARAPACE_BRIDGES='zsh,fish,bash,inshellisense'
source <(carapace _carapace zsh)

# zoxide as a `cd` replacement
eval "$(zoxide init zsh --cmd cd)"

# fzf keybindings (Ctrl-R history, Ctrl-T files, Alt-C cd), after vi mode init
source <(fzf --zsh)
