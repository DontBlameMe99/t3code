{
  description = "T3 Code fork with Tangled support";

  inputs = {
    nixpkgs.url = "github:nixos/nixpkgs/nixos-unstable";
  };

  outputs = {self, nixpkgs}: let
    system = "x86_64-linux";
    pkgs = import nixpkgs {inherit system;};
    t3code = pkgs.callPackage ./nix/package.nix {src = ./.;};
  in {
    packages.${system} = {
      default = t3code;
      t3code = t3code;
      t3code-unwrapped = t3code.unwrapped;
      t3code-resource-monitor = t3code.resourceMonitor;
      t3code-pnpm-deps = t3code.pnpmDeps;
      tg = t3code.tg;
    };

    apps.${system}.default = {
      type = "app";
      program = "${t3code}/bin/t3code-desktop";
      meta.description = "Run T3 Code";
    };
  };
}
