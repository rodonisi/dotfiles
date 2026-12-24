#!/usr/bin/env bash

DIR="$(cd "$(dirname "$0")" && pwd)"

NVIM_DIR=$HOME/.config/nvim
NVIM_CONFIG="lazyvim"

GHOSTTY_DIR=$HOME/.config/ghostty
GHOSTTY_CONFIG="ghostty"

STARSHIP_DIR=$HOME/.config
STARSHIP_CONFIG="starship"

ZSHRC_DIR=$HOME/.zshrc
ZSHRC_CONFIG="zsh/.zshrc"

SPACEMAN_DIR="$HOME/Library/Application Support/Spaceman"
SPACEMAN_CONFIG="spaceman"

WORKTRUNK_DIR=$HOME/.config/worktrunk
WORKTRUNK_CONFIG="worktrunk"

RIFT_DIR=$HOME/.config/rift
RIFT_CONFIG="rift"

XDG_CONFIG_HOME_DIR="${XDG_CONFIG_HOME:-$HOME/.config}"
REX_DIR="$XDG_CONFIG_HOME_DIR/rex"
REX_CONFIG="rex"

PI_DIR=$HOME/.pi/agent
PI_CONFIG="pi"

OPENCODE_DIR="$XDG_CONFIG_HOME_DIR/opencode"
OPENCODE_CONFIG="opencode"

VORSSAINT_DIR=$HOME/.config/vorssaint
VORSSAINT_CONFIG="vorssaint"

if [[ "$OSTYPE" == "darwin"* ]]; then
  LAZYGIT_DIR="$HOME/Library/Application Support/lazygit"
else
  LAZYGIT_DIR="$HOME/.config/lazygit"
fi

LAZYGIT_CONFIG="lazygit"

DEPS=(
  # nvim dependencies
  'fd'
  'fzf'
  'ripgrep'
  'rust'
  'clang-format'
  'lazygit'
  'neovim'
  'pi-coding-agent'
  'opencode'

  # terminal dependencies
  'starship'
  'carapace'
  'zoxide'
  'worktrunk'
  'coreutils'

  # macos setup
  'lua'
  'FelixKratz/formulae/borders'
  'vorssaint'
)

CASKS=(
  'anomalyco/tap/spaceman'
)

install_homebrew() {
  if [[ "$OSTYPE" != "darwin"* ]]; then
    echo "Homebrew installation is only supported on macOS. Skipping Homebrew installation."
    return
  fi

  if ! command -v brew >/dev/null 2>&1; then
    echo "Homebrew not found. Installing..."
    /bin/bash -c "$(curl -fsSL https://raw.githubusercontent.com/Homebrew/install/HEAD/install.sh)"
  fi
}

install_dependencies() {
  install_homebrew

  if [[ "$OSTYPE" == "darwin"* ]] || command -v brew >/dev/null 2>&1; then
    for dep in "${DEPS[@]}"; do
      echo "Checking for $dep"
      brew list "$dep" >/dev/null 2>&1 || brew install "$dep"
    done

    for cask in "${CASKS[@]}"; do
      echo "Checking for $cask"
      brew list --cask "$cask" >/dev/null 2>&1 || brew install --cask "$cask"
    done
  fi
}

setup_dotconfig_tool() {
  SOURCE_DIR=$1
  TARGET_DIR=$2

  echo "Setting up $SOURCE_DIR configuration"

  if [ -d "$TARGET_DIR" ] && [ ! -L "$TARGET_DIR" ]; then
    echo "Backing up existing configuration to $TARGET_DIR.bak"
    mv "$TARGET_DIR" "$TARGET_DIR.bak"
  fi

  if [ -e "$TARGET_DIR" ] || [ -L "$TARGET_DIR" ]; then
    echo "Cleaning up existing configuration"
    rm -rf "$TARGET_DIR"
  fi

  echo "Creating symbolic link for $SOURCE_DIR configuration"
  ln -s "$DIR/$SOURCE_DIR/" "$TARGET_DIR"

}

setup_starship() {
  if [ -e "$STARSHIP_DIR/starship.toml" ] && [ ! -L "$STARSHIP_DIR/starship.toml" ]; then
    echo "Moving existing starship configuration to $STARSHIP_DIR/starship.bak"
    mv "$STARSHIP_DIR/starship.toml" "$STARSHIP_DIR/starship.bak"
  fi

  if [ -e "$STARSHIP_DIR/starship.toml" ] || [ -L "$STARSHIP_DIR/starship.toml" ]; then
    echo "Cleaning up existing starship symlink"
    rm -rf "$STARSHIP_DIR/starship.toml"
  fi

  echo "Creating symbolic links for starship"
  ln -s "$DIR/$STARSHIP_CONFIG/starship.toml" "$STARSHIP_DIR/starship.toml"

}

setup_neovim() {
  setup_dotconfig_tool "$NVIM_CONFIG" "$NVIM_DIR"
}

setup_ghostty() {
  setup_dotconfig_tool "$GHOSTTY_CONFIG" "$GHOSTTY_DIR"
}

setup_spaceman() {
  [[ "$OSTYPE" == "darwin"* ]] || return 0

  mkdir -p "$SPACEMAN_DIR"

  if [ -e "$SPACEMAN_DIR/config.toml" ] && [ ! -L "$SPACEMAN_DIR/config.toml" ]; then
    echo "Moving existing Spaceman configuration to $SPACEMAN_DIR/config.toml.bak"
    mv "$SPACEMAN_DIR/config.toml" "$SPACEMAN_DIR/config.toml.bak"
  fi

  if [ -e "$SPACEMAN_DIR/config.toml" ] || [ -L "$SPACEMAN_DIR/config.toml" ]; then
    echo "Cleaning up existing Spaceman symlink"
    rm -rf "$SPACEMAN_DIR/config.toml"
  fi

  echo "Creating symbolic link for Spaceman configuration"
  ln -s "$DIR/$SPACEMAN_CONFIG/config.toml" "$SPACEMAN_DIR/config.toml"
}

setup_lazygit() {
  setup_dotconfig_tool "$LAZYGIT_CONFIG" "$LAZYGIT_DIR"
}

setup_worktrunk() {
  setup_dotconfig_tool "$WORKTRUNK_CONFIG" "$WORKTRUNK_DIR"
}

setup_rift() {
  setup_dotconfig_tool "$RIFT_CONFIG" "$RIFT_DIR"
  rift service install
  rift service start
}

setup_rex() {
  mkdir -p "$XDG_CONFIG_HOME_DIR"
  setup_dotconfig_tool "$REX_CONFIG" "$REX_DIR"
}

setup_vorssaint() {
  setup_dotconfig_tool "$VORSSAINT_CONFIG" "$VORSSAINT_DIR"
}

setup_pi() {
  setup_dotconfig_tool "$PI_CONFIG" "$PI_DIR"

  if command -v pi >/dev/null 2>&1; then
    echo "Reconciling pi packages"
    pi update --extensions || echo "pi update --extensions failed; pi will retry on next start"
  else
    echo "pi not found. Install pi-coding-agent, then run: pi update --extensions"
  fi
}

setup_opencode() {
  if [ -f "$OPENCODE_DIR/service.json" ] && [ ! -L "$OPENCODE_DIR/service.json" ]; then
    echo "Preserving existing OpenCode service.json"
    mv "$OPENCODE_DIR/service.json" "$DIR/$OPENCODE_CONFIG/service.json"
    chmod 600 "$DIR/$OPENCODE_CONFIG/service.json"
  fi

  setup_dotconfig_tool "$OPENCODE_CONFIG" "$OPENCODE_DIR"
}

setup_zsh() {
  echo "Setting up zsh configuration"

  if [ -e "$ZSHRC_DIR" ] && [ ! -L "$ZSHRC_DIR" ]; then
    echo "Backing up existing zsh configuration to $ZSHRC_DIR.bak"
    mv "$ZSHRC_DIR" "$ZSHRC_DIR.bak"
  fi

  if [ -e "$ZSHRC_DIR" ] || [ -L "$ZSHRC_DIR" ]; then
    echo "Cleaning up existing zsh configuration"
    rm -rf "$ZSHRC_DIR"
  fi

  echo "Creating symbolic link for zsh configuration"
  ln -s "$DIR/$ZSHRC_CONFIG" "$ZSHRC_DIR"

  setup_starship
}

install_dependencies
setup_zsh
setup_neovim
setup_ghostty
setup_lazygit
setup_worktrunk
setup_spaceman
setup_pi
setup_rex
setup_vorssaint
setup_opencode
