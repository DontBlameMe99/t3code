{
  lib,
  stdenv,
  callPackage,
  copyDesktopItems,
  electron_44,
  installShellFiles,
  libsecret,
  makeBinaryWrapper,
  makeDesktopItem,
  node-gyp,
  nodejs_26,
  pkg-config,
  python3,
  spdx-license-list-data,
  fetchPnpmDeps,
  pnpmConfigHook,
  pnpmBuildHook,
  cacert,
  src,
}:

stdenv.mkDerivation (finalAttrs: let
  electron = electron_44;
  nodejs = nodejs_26;
  pnpm = callPackage ./pnpm.nix {};
in {
  pname = "t3code-unwrapped";
  version = lib.removeSuffix "\n" (builtins.readFile ./version);

  strictDeps = true;
  __structuredAttrs = true;

  inherit src;

  patches = [
    ./patches/browser-executable-path.patch
    ./patches/desktop-resources-path.patch
  ];

  postPatch = ''
    mkdir -p .generated/third-party-licenses/spdx/v3.28.0
    cp ${spdx-license-list-data.json}/json/details/*.json \
      .generated/third-party-licenses/spdx/v3.28.0
  '';

  nativeBuildInputs = [
    installShellFiles
    makeBinaryWrapper
    node-gyp
    nodejs
    python3
    pnpmConfigHook
    pnpmBuildHook
    pnpm
    cacert
    copyDesktopItems
    pkg-config
  ];

  buildInputs = [libsecret];

  pnpmWorkspaces = [
    "@t3tools/monorepo"
    "t3..."
    "@t3tools/desktop..."
    "@t3tools/scripts..."
  ];

  prePnpmInstall = ''
    pnpm config set fetchRetries 8
    pnpm config set networkConcurrency 3
    pnpm config set fetchWarnTimeoutMs 600000
    pnpm config set fetchMinSpeedKiBps 0
  '';

  pnpmDeps = fetchPnpmDeps {
    inherit pnpm;
    inherit (finalAttrs)
      pname
      version
      src
      pnpmWorkspaces
      prePnpmInstall
      ;

    fetcherVersion = 5;
    hash = "sha256-XEEruvWFiB6VXTfv8c8GZ6VjpOglqZfB0DD3tc7CXKQ=";
  };

  preBuild = ''
    export pnpm_config_verify_deps_before_run=false

    node scripts/update-release-package-versions.ts ${finalAttrs.version}

    export npm_config_nodedir=${nodejs}
    export npm_config_build_from_source=true
    export ELECTRON_SKIP_BINARY_DOWNLOAD=1
    pnpm rebuild --pending "''${pnpmInstallFlags[@]}" --filter '!@t3tools/monorepo'

    cp .env.example .env
  '';

  pnpmBuildScript = "build:desktop";

  postBuild = ''
    pnpm vp cache clean
  '';

  dontPatchELF = true;
  noAuditTmpdir = true;

  installPhase = ''
    runHook preInstall

    desktopWrapperArgs=()

    mkdir --parents "$out"/libexec/t3code/apps/desktop "$out"/libexec/t3code/apps/server
    node ${./scripts/install-runtime-deps.mjs} . "$out"/libexec/t3code
    chmod --recursive u+w "$out"/libexec/t3code/node_modules
    cp --recursive --no-preserve=mode apps/server/dist "$out"/libexec/t3code/apps/server
    cp --recursive --no-preserve=mode \
      apps/desktop/{package.json,dist-electron} \
      "$out"/libexec/t3code/apps/desktop

    node -e '
      const fs = require("node:fs");
      const [destination, version] = process.argv.slice(1);
      const { productName } = JSON.parse(fs.readFileSync("apps/desktop/package.json", "utf8"));
      const manifest = {
        name: "t3code",
        version,
        productName,
        private: true,
        main: "apps/desktop/dist-electron/boot.cjs",
      };
      fs.writeFileSync(destination, JSON.stringify(manifest, null, 2) + "\n");
    ' "$out"/libexec/t3code/package.json ${finalAttrs.version}

    find "$out"/libexec/t3code \( -name '*.map' -o -name '*.d.cts' \) -delete
    rm --recursive --force "$out"/libexec/t3code/node_modules/.pnpm/node-pty@*/node_modules/node-pty/third_party/conpty

    mkdir --parents "$out"/libexec/t3code/apps/desktop/prod-resources
    install --mode=444 assets/prod/black-universal-1024.png \
      "$out"/libexec/t3code/apps/desktop/prod-resources/icon.png

    install -Dm755 \
      native/browser-secret/build/${stdenv.hostPlatform.node.arch}/t3-browser-secret \
      "$out"/libexec/t3code-resources/browser-secret/t3-browser-secret

    find "$out"/libexec/t3code \
      -path '*/@koromix/koffi-linux-*/linux_*/koffi.node' \
      -exec patchelf --add-rpath ${lib.getLib stdenv.cc.cc}/lib {} +

    desktopWrapperArgs+=(
      --set ELECTRON_FORCE_IS_PACKAGED true
      --set T3CODE_DESKTOP_RESOURCES_PATH "$out"/libexec/t3code-resources
      --set T3CODE_DISABLE_AUTO_UPDATE 1
      --set-default T3CODE_DESKTOP_LAUNCHER_PATH "$out"/bin/t3code-desktop
    )

    find "$out"/libexec/t3code -xtype l -delete

    makeWrapper ${lib.getExe nodejs} "$out"/bin/t3 \
      --add-flags "$out"/libexec/t3code/apps/server/dist/bin.mjs

    makeWrapper ${lib.getExe electron} "$out"/bin/t3code-desktop \
      --add-flags "$out"/libexec/t3code \
      --inherit-argv0 \
      "''${desktopWrapperArgs[@]}"

    mkdir --parents \
      "$out"/share/icons/hicolor/{1024x1024,scalable}/apps
    install --mode=444 assets/prod/black-universal-1024.png \
      "$out"/share/icons/hicolor/1024x1024/apps/t3code.png
    install --mode=444 assets/prod/logo.svg \
      "$out"/share/icons/hicolor/scalable/apps/t3code.svg

    runHook postInstall
  '';

  postInstall = lib.optionalString (stdenv.buildPlatform.canExecute stdenv.hostPlatform) ''
    for shell in bash fish zsh; do
      installShellCompletion --cmd t3 --"$shell" <("$out/bin/t3" --completions "$shell")
    done
  '';

  desktopItems = [
    (makeDesktopItem {
      name = "t3code";
      desktopName = "T3 Code";
      comment = "Minimal web GUI for coding agents";
      exec = "t3code-desktop %U";
      terminal = false;
      icon = "t3code";
      startupWMClass = "t3code";
      categories = ["Development"];
    })
  ];

  passthru = {
    resourceMonitor = callPackage ./resource-monitor.nix {
      t3code-unwrapped = finalAttrs.finalPackage;
    };
    pnpmDeps = finalAttrs.pnpmDeps;
  };

  meta = {
    description = "Minimal web GUI for coding agents";
    homepage = "https://t3.codes";
    downloadPage = "https://t3.codes/download";
    changelog = "https://github.com/DontBlameMe99/t3code/commits/main";
    license = lib.licenses.mit;
    maintainers = [];
    mainProgram = "t3code-desktop";
    inherit (nodejs.meta) platforms;
  };
})
