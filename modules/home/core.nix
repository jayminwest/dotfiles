# Every machine, every role: shell, editor, file manager, herdr, toolchains,
# agent instructions. Keep this OS-neutral; macOS-only bits go in mac.nix.
{ config, lib, pkgs, machine, ... }:

let
  dotfiles = "${config.home.homeDirectory}/.dotfiles";
  # Edit-in-place symlink into this repo (no rebuild needed after edits).
  link = path: config.lib.file.mkOutOfStoreSymlink "${dotfiles}/${path}";
  # Same, into a repo under ~/Projects (dangles where that repo isn't cloned).
  project = name: config.lib.file.mkOutOfStoreSymlink "${config.home.homeDirectory}/Projects/${name}";
in

{
  home.username = machine.user;
  home.homeDirectory = machine.home;
  home.stateVersion = "25.05";

  # CLI tools. Add a line + ./rebuild.sh to install; delete a line to remove.
  home.packages = with pkgs; [
    # daily terminal
    herdr  # pkgs/herdr.nix
    ripgrep
    fd
    fzf
    jq
    yazi
    lazygit
    neovim
    gh
    wrangler  # Cloudflare CLI
    just
    gnupg
    eza
    bat
    tree
    wget
    btop
    w3m
    # language servers (nvim)
    (lib.hiPrio rust-analyzer)  # wins over rustup's rust-analyzer proxy
    typescript-language-server
    marksman
    gopls
    # languages
    go
    golangci-lint
    gofumpt
    nodejs
    bun
    rustup  # toolchains live in ~/.rustup (default pinned there)
    uv
    ruff
  ];

  home.sessionVariables = {
    EDITOR = "nvim";
    BUN_INSTALL = "${config.home.homeDirectory}/.bun";
    # npm -g: the default prefix is the read-only Nix store. Bins land in
    # ~/.local/bin (already on PATH), modules in ~/.local/lib/node_modules.
    NPM_CONFIG_PREFIX = "${config.home.homeDirectory}/.local";
  };

  home.sessionPath = [
    "$HOME/.local/bin"
    "$HOME/.cargo/bin"
    "$HOME/.bun/bin"
    "$HOME/go/bin"
    "$HOME/.deno/bin"
  ];

  programs.zsh = {
    enable = true;
    autosuggestion.enable = true;      # ghost text from history
    syntaxHighlighting.enable = true;  # commands turn green when valid
    defaultKeymap = "viins";           # vi editing: Esc for normal mode, i to insert
    initContent = ''
      bindkey '^f' autosuggest-accept

      # vi-mode quality of life
      KEYTIMEOUT=1                              # near-instant Esc into normal mode
      bindkey -v '^?' backward-delete-char      # backspace works past the insert point

      # word jumping: ctrl+arrows (CSI 1;5) and alt+arrows (CSI 1;3)
      bindkey '^[[1;5C' forward-word
      bindkey '^[[1;5D' backward-word
      bindkey '^[[1;3C' forward-word
      bindkey '^[[1;3D' backward-word

      export GPG_TTY=$(tty)

      # bun completions
      [ -s "$HOME/.bun/_bun" ] && source "$HOME/.bun/_bun"

      # tools that may not be installed everywhere
      command -v entire >/dev/null 2>&1 && source <(entire completion zsh)
      command -v but >/dev/null 2>&1 && eval "$(but completions zsh)"

      # herdr: keep this tab's yazi sidebar in step with `cd`
      [ -r "$HOME/.dotfiles/home/.config/herdr/yazi-sidebar/shell/follow.zsh" ] && \
        source "$HOME/.dotfiles/home/.config/herdr/yazi-sidebar/shell/follow.zsh"

      # pi: shell launcher (fresh by default; opt-in `pi --durable` / `pi --agent <name>`)
      [ -r "$HOME/.dotfiles/home/.pi/agent/shell/pi-durable.zsh" ] && \
        source "$HOME/.dotfiles/home/.pi/agent/shell/pi-durable.zsh"

      # machine-local secrets and overrides - never committed to this repo
      [ -f "$HOME/.zshrc.local" ] && source "$HOME/.zshrc.local"

      # terminal theme (dark=Kanagawa / light=Everforest). Ensure the shared
      # mode file + yazi theme symlink exist and agree (self-heals after a
      # home-manager rebuild that removes ~/.config/yazi).
      [ -f "$HOME/.config/theme-mode" ] || printf 'dark\n' > "$HOME/.config/theme-mode"
      _tm="$(tr -d '[:space:]' < "$HOME/.config/theme-mode" 2>/dev/null || echo dark)"
      mkdir -p "$HOME/.config/yazi"
      ln -sfn "$HOME/.dotfiles/home/.config/yazi/theme-''${_tm}.toml" "$HOME/.config/yazi/theme.toml" 2>/dev/null || true
      unset _tm
    '';
    shellAliases = {
      ".." = "cd ..";
      theme = "$HOME/.dotfiles/home/.config/theme/toggle";
      ls = "eza";
      ll = "eza -la --git";
      tree = "eza --tree";
    };
  };

  programs.zoxide.enable = true; # `z <dir>` jumps by frecency
  programs.direnv = {
    enable = true;
    nix-direnv.enable = true;
  };

  programs.starship = {
    enable = true;
    settings = {
      add_newline = false;
      format = "$directory$git_branch$git_status$cmd_duration$line_break$character";
      character = {
        success_symbol = "[❯](purple)";
        error_symbol = "[❯](red)";
        vimcmd_symbol = "[❮](green)";
      };
      cmd_duration.format = "[$duration]($style) ";
    };
  };

  # Identity is machine-local (~/.config/git/local: [user] name/email/signingkey)
  # so no identity lands in this public repo. Signing is on in mac.nix only.
  programs.git = {
    enable = true;
    ignores = [ "**/.claude/settings.local.json" "**/.claude/.cc-writes/" ];
    signing.format = "ssh";
    settings = {
      gpg.ssh.allowedSignersFile = "~/.ssh/allowed_signers";
      credential."https://github.com".helper = "!gh auth git-credential";
      credential."https://gist.github.com".helper = "!gh auth git-credential";
    };
    includes = [ { path = "~/.config/git/local"; } ];
  };

  # Edit-in-place: the real files live in this repo, ~/.config just points at
  # them. Editing home/.config/* takes effect immediately - no rebuild needed.
  home.file.".config/nvim".source = link "home/.config/nvim";
  # File, not dir: ~/.config/herdr also holds sockets, logs, session + plugin state.
  home.file.".config/herdr/config.toml".source = link "home/.config/herdr/config.toml";
  # yazi: per-file, not the dir - the `theme` toggle owns ~/.config/yazi/theme.toml
  # as a symlink it repoints between this repo's dark/light templates.
  home.file.".config/yazi/yazi.toml".source = link "home/.config/yazi/yazi.toml";
  home.file.".config/yazi/keymap.toml".source = link "home/.config/yazi/keymap.toml";
  home.file.".config/yazi/plugins".source = link "home/.config/yazi/plugins";
  # herdr plugins register via the CLI, not files; link the local yazi sidebar
  # (edits apply live) if missing. Never fail the switch.
  home.activation.herdrPlugins = lib.hm.dag.entryAfter [ "writeBoundary" ] ''
    herdr=${pkgs.herdr}/bin/herdr
    if ! "$herdr" plugin list 2>/dev/null | grep -q yazi-sidebar; then
      run "$herdr" plugin link "${dotfiles}/home/.config/herdr/yazi-sidebar" || true
    fi
  '';

  # Agents: one AGENTS.md for all. Per-file links only - these dirs also hold
  # auth, history, and sqlite state that must never be committed.
  # force: hosts (e.g. cloud VMs) may preinstall these as symlinks, which
  # home-manager never backs up; this repo owns them, so replace the link.
  home.file.".claude/CLAUDE.md" = { source = link "agents/AGENTS.md"; force = true; };
  home.file.".codex/AGENTS.md" = { source = link "agents/AGENTS.md"; force = true; };
  home.file.".pi/agent/AGENTS.md" = { source = link "agents/AGENTS.md"; force = true; };
  home.file.".claude/statusline-command.sh".source = link "home/.claude/statusline-command.sh";
  home.file.".claude/statusline-wrapper.sh".source = link "home/.claude/statusline-wrapper.sh";
  # settings.json is app-written, so merge just the keys this repo owns instead
  # of linking the file. Never fail the switch.
  home.activation.claudeSettings = lib.hm.dag.entryAfter [ "writeBoundary" ] ''
    f="$HOME/.claude/settings.json"
    run mkdir -p "$HOME/.claude"
    [ -s "$f" ] || run sh -c "echo '{}' > \"$f\""
    run sh -c '${pkgs.jq}/bin/jq ".statusLine = {type: \"command\", command: \"bash ~/.claude/statusline-wrapper.sh\"} | .crossSessionInbound = \"accept\" | .idleCompaction = true | .autoMemoryEnabled = false" "$1" > "$1.tmp" && mv "$1.tmp" "$1"' _ "$f" || rm -f "$f.tmp"
  '';
  home.file.".pi/agent/agents".source = link "home/.pi/agent/agents";
  home.file.".pi/agent/models.json".source = link "home/.pi/agent/models.json";
  home.file.".pi/agent/hooks.json".source = link "home/.pi/agent/hooks.json";
  home.file.".pi/agent/tools-catalog.json".source = link "home/.pi/agent/tools-catalog.json";
  home.file.".pi/agent/extensions/daffy-harness".source = link "home/.pi/agent/extensions/daffy-harness";
  # Pi settings.json is app-written (tracks changelog versions, local default
  # model, etc.), so merge the shared base settings non-destructively.
  home.activation.piSettings = lib.hm.dag.entryAfter [ "writeBoundary" ] ''
    f="$HOME/.pi/agent/settings.json"
    base="${dotfiles}/home/.pi/agent/settings.base.json"
    run mkdir -p "$HOME/.pi/agent"
    [ -s "$f" ] || run sh -c "echo '{}' > \"$f\""
    if [ -r "$base" ]; then
      run sh -c '${pkgs.jq}/bin/jq -s "
        (.[0] // {}) as \$cur | (.[1] // {}) as \$base |
        (\$cur * \$base)
        | .compaction = ((\$cur.compaction // {}) * (\$base.compaction // {}) | .modelOverrides = ((\$cur.compaction.modelOverrides // {}) * (\$base.compaction.modelOverrides // {})))
        | .packages = (((\$base.packages // []) + (\$cur.packages // [])) | unique)
        | .extensions = (((\$base.extensions // []) + (\$cur.extensions // [])) | unique)
      " "$1" "$2" > "$1.tmp" && mv "$1.tmp" "$1"' _ "$f" "$base" || rm -f "$f.tmp"
    fi
  '';
  # Skills that live in their own repos. Per-skill links: ~/.claude/skills also
  # holds app-managed dirs (synced/).
  home.file.".claude/skills/scaffold-project".source = project "scaffold-project";
  home.file.".agents/skills/scaffold-project".source = project "scaffold-project";
  home.file.".pi/agent/skills/scaffold-project".source = project "scaffold-project";
  # force: replaces a link made by hand.
  home.file.".claude/skills/fern-plan" = { source = project "fern/.agents/skills/fern-plan"; force = true; };
  home.file.".agents/skills/fern-plan" = { source = project "fern/.agents/skills/fern-plan"; force = true; };
  home.file.".pi/agent/skills/fern-plan" = { source = project "fern/.agents/skills/fern-plan"; force = true; };
  # Skills kept in this repo (agents/skills). Claude Code only: it needs
  # background subagents. force: replaces a hand-made directory.
  home.file.".claude/skills/sd-plan-delegate" = { source = link "agents/skills/sd-plan-delegate"; force = true; };
}
