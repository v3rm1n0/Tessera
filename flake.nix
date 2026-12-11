{
  description = "Tessera - entry monitoring app";

  inputs.nixpkgs.url = "github:NixOS/nixpkgs/nixos-unstable";

  outputs = { self, nixpkgs }:
    let
      systems = [ "x86_64-linux" "aarch64-linux" "x86_64-darwin" "aarch64-darwin" ];
      forAll = f: nixpkgs.lib.genAttrs systems (system: f nixpkgs.legacyPackages.${system});
    in
    {
      # nix run .#browser-check   (needs the dependencies installed: bun install)
      apps = nixpkgs.lib.genAttrs [ "x86_64-linux" "aarch64-linux" ] (system:
        let
          pkgs = nixpkgs.legacyPackages.${system};
          check = pkgs.writeShellApplication {
            name = "browser-check";
            runtimeInputs = [ pkgs.nodejs_24 ];
            text = ''
              # the host library path breaks the browser on NixOS
              unset LD_LIBRARY_PATH NIX_LD_LIBRARY_PATH
              export CHROMIUM_PATH=${pkgs.chromium}/bin/chromium
              exec node test/browser/ui-check.mjs
            '';
          };
        in
        { browser-check = { type = "app"; program = "${check}/bin/browser-check"; }; });

      devShells = forAll (pkgs: {
        default = pkgs.mkShell {
          packages = [ pkgs.nodejs_24 pkgs.bun ];
        };
      });
    };
}
