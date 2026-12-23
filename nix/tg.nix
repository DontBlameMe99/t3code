{
  buildGoModule,
  fetchFromGitHub,
  installShellFiles,
  lib,
  stdenv,
}:
buildGoModule {
  pname = "tg";
  version = "0.0.0-unstable-2026-12-19";

  src = fetchFromGitHub {
    owner = "alyraffauf";
    repo = "tg";
    rev = "ab2e7ad171bd9639ccd2bc36696a64a7b7fd7a05";
    hash = "sha256-dKfe+V5wY4bAXiIW2cHmvGInHj0lI9RLVF5M17g40I8=";
  };

  vendorHash = "sha256-H9uPTUXh4vIu3DPRaJCKRcraM2WQ0EgwcHG1p9iGCnM=";

  subPackages = ["cmd/tg"];

  nativeBuildInputs = [installShellFiles];

  ldflags = [
    "-s"
    "-w"
  ];

  postInstall = lib.optionalString (stdenv.buildPlatform.canExecute stdenv.hostPlatform) ''
    manPageDir=$(mktemp -d)
    "$out/bin/tg" man "$manPageDir"
    installManPage "$manPageDir"/*

    installShellCompletion --cmd tg \
      --bash <("$out/bin/tg" completion bash) \
      --fish <("$out/bin/tg" completion fish) \
      --zsh <("$out/bin/tg" completion zsh)
  '';

  meta = {
    description = "Terminal client for Tangled";
    homepage = "https://github.com/alyraffauf/tg";
    license = lib.licenses.gpl3Plus;
    platforms = lib.platforms.unix;
    mainProgram = "tg";
  };
}
