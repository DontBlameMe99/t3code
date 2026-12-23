{
  lib,
  stdenv,
  callPackage,
  symlinkJoin,
  makeBinaryWrapper,
  enableAzureDevOps ? false,
  azure-cli,
  azure-cli-extensions,
  enableBitbucket ? false,
  bitbucket-cli,
  enableClaude ? false,
  claude-code,
  enableCodex ? false,
  codex,
  enableCursor ? false,
  code-cursor,
  enableCursorCli ? false,
  cursor-cli,
  enableGitHub ? true,
  gh,
  enableGit ? true,
  git,
  enableGitLab ? false,
  glab,
  enableJujutsu ? false,
  jujutsu,
  enableOpencode ? false,
  opencode,
  enableCloudflared ? false,
  cloudflared,
  enableTangled ? true,
  desktop-file-utils,
  xdg-utils,
  enableResourceMonitor ? true,
  enableHeadlessShell ? false,
  playwright-driver,
  src,
}:

let
  tg = callPackage ./tg.nix {};
  t3code-unwrapped = callPackage ./unwrapped.nix {inherit src;};
  t3code-resource-monitor = callPackage ./resource-monitor.nix {inherit t3code-unwrapped;};

  headlessShell = "${playwright-driver.components.chromium-headless-shell}/chrome-headless-shell-linux64/chrome-headless-shell";

  runtimePackages =
    lib.optionals enableAzureDevOps [
      (azure-cli.withExtensions [azure-cli-extensions.azure-devops])
    ]
    ++ lib.optionals enableBitbucket [bitbucket-cli]
    ++ lib.optionals enableClaude [claude-code]
    ++ lib.optionals enableCodex [codex]
    ++ lib.optionals enableCursor [code-cursor]
    ++ lib.optionals enableCursorCli [cursor-cli]
    ++ lib.optionals enableGitHub [gh]
    ++ lib.optionals enableGit [git]
    ++ lib.optionals enableGitLab [glab]
    ++ lib.optionals enableJujutsu [jujutsu]
    ++ lib.optionals enableOpencode [opencode]
    ++ lib.optionals enableCloudflared [cloudflared]
    ++ lib.optionals enableTangled [tg];

  wrapperArgs =
    lib.optionals (runtimePackages != []) [
      "--prefix"
      "PATH"
      ":"
      (lib.makeBinPath runtimePackages)
    ]
    ++ lib.optionals enableResourceMonitor [
      "--set-default"
      "T3CODE_RESOURCE_MONITOR_PATH"
      (lib.getExe t3code-resource-monitor)
    ]
    ++ lib.optionals enableHeadlessShell [
      "--set-default"
      "T3CODE_BROWSER_EXECUTABLE_PATH"
      headlessShell
    ]
    ++ [
      "--set"
      "T3CODE_DESKTOP_LAUNCHER_PATH"
      "${placeholder "out"}/bin/t3code-desktop"
    ];

  desktopWrapperArgs = [
    "--prefix"
    "PATH"
    ":"
    (lib.makeBinPath [desktop-file-utils xdg-utils])
  ];
in
  symlinkJoin {
    pname = "t3code";
    inherit (t3code-unwrapped) version;
    __structuredAttrs = true;
    strictDeps = true;

    paths = [t3code-unwrapped];

    nativeBuildInputs = [makeBinaryWrapper];

    postBuild = ''
      for program in "$out/bin"/*; do
        extraArgs=()
        if [ "$(basename "$program")" = t3code-desktop ]; then
          extraArgs+=(${lib.escapeShellArgs desktopWrapperArgs})
        fi
        wrapProgram "$program" ${lib.escapeShellArgs wrapperArgs} "''${extraArgs[@]}"
      done
    '';

    passthru = t3code-unwrapped.passthru
      // {
        unwrapped = t3code-unwrapped;
        resourceMonitor = t3code-resource-monitor;
        inherit tg;
      };

    meta = {
      inherit (t3code-unwrapped.meta)
        description
        homepage
        downloadPage
        changelog
        license
        maintainers
        mainProgram
        platforms
        ;
    };
  }
