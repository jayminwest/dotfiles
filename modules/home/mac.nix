# Every Mac (desktop and server roles): Homebrew on PATH, infra and media
# tools, fonts, WezTerm, signed commits, Flick.
{ config, lib, pkgs, ... }:

let
  link = path: config.lib.file.mkOutOfStoreSymlink "${config.home.homeDirectory}/.dotfiles/${path}";
  flick = "${config.home.homeDirectory}/Applications/Flick.app/Contents/MacOS/Flick";
in

{
  home.packages = with pkgs; [
    # data
    postgresql  # psql, pg_dump, pg_restore
    # infra
    flyctl
    kubectl
    kubernetes-helm
    k3d
    (google-cloud-sdk.withExtraComponents [ google-cloud-sdk.components.gke-gcloud-auth-plugin ])
    _1password-cli  # `op`
    # media
    ffmpeg
    mpv  # terminal video: yazi opens videos with mpv --profile=term
    # learning
    rustlings
    # font
    nerd-fonts.blex-mono
  ];
  fonts.fontconfig.enable = true;

  home.sessionPath = [
    "$HOME/.brv-cli/bin"
    "/Applications/Visual Studio Code.app/Contents/Resources/app/bin"
  ];

  programs.zsh.profileExtra = ''
    eval "$(/opt/homebrew/bin/brew shellenv zsh)"
  '';
  # Installed brew packages/casks/taps missing from the Nix lists.
  programs.zsh.shellAliases.brew-drift = "$HOME/.dotfiles/brew-drift.sh";
  # No sleep, lid closed too, while it runs (like caffeinate).
  programs.zsh.shellAliases.sleep-off = "$HOME/.dotfiles/sleep-off.sh";

  programs.git.signing.signByDefault = true;

  # Target dir for system.defaults.screencapture.location.
  home.file."Pictures/Screenshots/.keep".text = "";

  home.file.".config/wezterm".source = link "home/.config/wezterm";
  # mpv is installed here (media tools); yazi and the herdr sidebar call --profile=term.
  home.file.".config/mpv".source = link "home/.config/mpv";

  # Flick launcher (github.com/jayminwest/flick, installed by its
  # `scripts/bundle.sh --install`). Shared config here; a Mac's own tables go
  # in config.<LocalHostName lowercase>.toml from the private overlay.
  home.file.".config/flick/config.toml".source = link "home/.config/flick/config.toml";
  # Restarts on crash; "Quit Flick" stays quit; not installed yet = clean exit.
  launchd.agents.flick = {
    enable = true;
    config = {
      ProgramArguments = [ "/bin/sh" "-c" ''[ -x "$0" ] || exit 0; exec "$0"'' flick ];
      RunAtLoad = true;
      KeepAlive.SuccessfulExit = false;
      ProcessType = "Interactive";
      StandardErrorPath = "${config.home.homeDirectory}/Library/Logs/flick.log";
    };
  };

  # slinger's daemon (github.com/jayminwest/slinger, installed by its
  # `scripts/bundle.sh --install`): the app and the CLI dial it. Default
  # socket and data directory. A login shell, so agents get the user's PATH.
  # Restarts on a crash; not installed yet = clean exit.
  launchd.agents.slingerd = {
    enable = true;
    config = {
      ProgramArguments = [
        "/bin/zsh" "-lc" ''[ -x "$0" ] || exit 0; exec "$0"''
        "${config.home.homeDirectory}/.local/bin/slingerd"
      ];
      RunAtLoad = true;
      KeepAlive.SuccessfulExit = false;
      StandardErrorPath = "${config.home.homeDirectory}/Library/Logs/slingerd.log";
    };
  };

  # nib's daemon (github.com/jayminwest/nib): the drawing tablet's driver.
  # Installed by `cargo install --locked --git https://github.com/jayminwest/nib
  # --root ~/.local nibd nib`. It finds the tablet and its display itself and
  # idles while none is plugged in. Restarts on a crash; not installed yet =
  # clean exit.
  launchd.agents.nibd = {
    enable = true;
    config = {
      ProgramArguments = [
        "/bin/sh" "-c" ''[ -x "$0" ] || exit 0; exec "$0"''
        "${config.home.homeDirectory}/.local/bin/nibd"
      ];
      RunAtLoad = true;
      KeepAlive.SuccessfulExit = false;
      ProcessType = "Interactive";
      StandardErrorPath = "${config.home.homeDirectory}/Library/Logs/nibd.log";
    };
  };
}
