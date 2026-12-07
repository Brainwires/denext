# denext for Nix

A Nix flake for [denext](https://denext.dev), the write-once framework for Deno: web, iOS, Android
and desktop from one app. It packages the prebuilt `denext` CLI of each stable release for
`x86_64-linux`, `aarch64-linux`, `x86_64-darwin` and `aarch64-darwin`, NixOS included.

## Install

Run it once, without installing:

```sh
nix run github:Brainwires/nix-denext -- --version
nix run github:Brainwires/nix-denext -- create my-app
```

Install it into your profile, and upgrade it later:

```sh
nix profile install github:Brainwires/nix-denext
nix profile upgrade denext
```

Use it from your own flake (a NixOS or home-manager configuration, or a dev shell):

```nix
{
  inputs.nixpkgs.url = "github:NixOS/nixpkgs/nixos-unstable";
  inputs.denext.url = "github:Brainwires/nix-denext";
  inputs.denext.inputs.nixpkgs.follows = "nixpkgs";

  outputs = { nixpkgs, denext, ... }:
    let
      system = "x86_64-linux";
      pkgs = nixpkgs.legacyPackages.${system};
    in {
      devShells.${system}.default = pkgs.mkShell {
        packages = [ denext.packages.${system}.default ];
      };
    };
}
```

`overlays.default` adds `pkgs.denext` instead, for a configuration that uses overlays.

## What the package contains

denext runs project code on its own Deno build (the toolchain), which the CLI otherwise downloads
and verifies on first use. On NixOS a downloaded Linux binary cannot run (there is no `/lib64`
loader), so this package fetches that toolchain itself, by the URL and SHA-256 the release pins,
patches both binaries for the Nix store, and hands the toolchain to `denext` through
`DENEXT_PACKAGED_TOOLCHAIN`. denext then runs it with no download, after checking that its
`deno --version` is the pinned build. You need no separate `deno` install.

Upgrading the package upgrades the toolchain with it: `DENEXT_RUNTIME`, a project's runtime pin
and `denext runtime use` do not apply to a Nix-installed denext (a notice says so when one names
another version), and when denext's revoked-runtimes list revokes the packaged toolchain it warns
and names the fix, `nix profile upgrade denext`. Set `DENEXT_DENO=<path>` to run another Deno
explicitly.

Known gaps (also in denext's
[KNOWN-LIMITATIONS.md](https://github.com/Brainwires/denext/blob/main/KNOWN-LIMITATIONS.md)):

- Deno Desktop apps (`denext desktop dev | run | package`) download a desktop runtime that does
  not run on NixOS yet.
- `denext build --compile` downloads its `denort` on first use as it does elsewhere; the
  executable it writes is for ordinary Linux distributions and needs `patchelf` (or
  `autoPatchelfHook` in a derivation) to run on NixOS.

## How this repository is updated

denext's release workflow commits `flake.nix`, `package.nix` and `sources.json` here for every
stable release (`scripts/publish-package-manifests.ts` in denext). Only `sources.json` (the
version, URLs and SRI hashes) changes between releases; `flake.lock` is this repository's own
(`nix flake update`). `package.nix` is a plain `callPackage` derivation, ready to start a nixpkgs
submission from.
