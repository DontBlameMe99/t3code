{
  autoPatchelfHook,
  fetchurl,
  lib,
  nodejs-slim,
  stdenv,
}:
stdenv.mkDerivation {
  pname = "pnpm";
  version = "12.26.0";

  src = fetchurl {
    url = "https://registry.npmjs.org/@pnpm/exe.linux-x64/-/exe.linux-x64-12.26.0.tgz";
    hash = "sha256-Zy9oQsxn8hQbHUUvRW2NyyYtCR5Gca+qPGEmZ4BuVM4=";
  };

  nativeBuildInputs = [autoPatchelfHook];
  buildInputs = [stdenv.cc.cc.lib];

  dontConfigure = true;
  dontBuild = true;

  installPhase = ''
    mkdir --parents "$out/bin"
    install --mode=755 pnpm "$out/bin/pnpm"
    ln --symbolic pnpm "$out/bin/pn"
    ln --symbolic pnpm "$out/bin/pnpx"
    ln --symbolic pnpm "$out/bin/pnx"
  '';

  passthru = {
    inherit nodejs-slim;
  };
  meta = {
    description = "Fast, disk space efficient package manager for JavaScript";
    homepage = "https://pnpm.io/";
    license = lib.licenses.mit;
    mainProgram = "pnpm";
  };
}
