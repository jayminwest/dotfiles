# Desktop role (the Macs a human sits at): AeroSpace tiling, tldraw globals.
{ config, pkgs, ... }:

let
  link = path: config.lib.file.mkOutOfStoreSymlink "${config.home.homeDirectory}/.dotfiles/${path}";
  tldrawSync = "${config.home.homeDirectory}/.config/tldraw-global/sync.mjs";
in

{
  home.file.".config/aerospace/aerospace.toml".source = link "home/.config/aerospace/aerospace.toml";

  # Global tldraw Desktop board script (grid, stroke limit, big text). The
  # agent copies it into every open board; see home/.config/tldraw-global.
  home.file.".config/tldraw-global".source = link "home/.config/tldraw-global";
  # Claude Code mods loaded in every session (agents/mods). tldraw-agent:
  # /tldraw-listen receives the canvas "Send to agent" button. In .zshenv, not
  # sessionVariables: those are sourced once per login (guarded), so shells
  # under a terminal started before a rebuild never get a new variable.
  programs.zsh.envExtra = ''
    export CLAUDE_CODE_PLUGIN_DIRS="$HOME/.dotfiles/agents/mods/tldraw-agent"
  '';
  programs.zsh.shellAliases.tldraw-sync = "${pkgs.nodejs}/bin/node ${tldrawSync}";
  launchd.agents.tldraw-sync = {
    enable = true;
    config = {
      ProgramArguments = [ "${pkgs.nodejs}/bin/node" tldrawSync "--watch" ];
      RunAtLoad = true;
      KeepAlive = true;
      ProcessType = "Background";
      StandardOutPath = "${config.home.homeDirectory}/Library/Logs/tldraw-sync.log";
      StandardErrorPath = "${config.home.homeDirectory}/Library/Logs/tldraw-sync.log";
    };
  };
}
