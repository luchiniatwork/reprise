{
  description = "Reprise development tools";

  inputs.nixpkgs.url = "github:NixOS/nixpkgs/nixpkgs-unstable";

  outputs = { nixpkgs, ... }:
    let
      inherit (nixpkgs) lib;
      package = lib.importJSON ./package.json;
      toolchain = ./formal/lean/lean-toolchain;
      version = if builtins.pathExists toolchain then
        lib.removePrefix "leanprover/lean4:v" (lib.trim (builtins.readFile toolchain))
      else "4.37.1";

      # SHA-256 digests from the official Lean release assets.
      releases = {
        x86_64-linux = {
          suffix = "linux";
          hash = "sha256-3TVNjxJBTePKnFMpDHDDj0JyvW1sm2Wdok/TQ4hzvqE=";
        };
        aarch64-linux = {
          suffix = "linux_aarch64";
          hash = "sha256-WKki35Hz/7CEY58MrMLPNwcWxSCkHSbCpNp+IvwxB48=";
        };
        aarch64-darwin = {
          suffix = "darwin_aarch64";
          hash = "sha256-DfYSOvf8dWvZ9WiK/r9wDxv2QS2ZflgbJ+NBr7RcinU=";
        };
      };

      toolsFor = system:
        let
          pkgs = nixpkgs.legacyPackages.${system};
          inherit (releases.${system}) suffix hash;
          archive = pkgs.fetchurl {
            url = "https://github.com/leanprover/lean4/releases/download/v${version}/lean-${version}-${suffix}.tar.zst";
            inherit hash;
          };
          lean = pkgs.runCommand "lean-${version}" { nativeBuildInputs = [ pkgs.zstd ]; } (''
            mkdir -p "$out"
            tar --zstd -xf ${archive} --strip-components=1 -C "$out"
          '' + lib.optionalString pkgs.stdenv.hostPlatform.isLinux ''
            # Keep Lean's bundled Clang and sysroot. Use Nix's loader both for
            # the distribution binaries and for executables built by Lake.
            loader=${pkgs.stdenv.cc.bintools.dynamicLinker}
            for bin in "$out"/bin/*; do
              if ${pkgs.patchelf}/bin/patchelf --print-interpreter "$bin" &>/dev/null; then
                chmod u+w "$bin"
                ${pkgs.patchelf}/bin/patchelf --set-interpreter "$loader" --add-rpath "$out/lib" "$bin"
              fi
            done
            echo "-Wl,--dynamic-linker,$loader" > "$out/bin/clang.cfg"
          '');
        in
        assert lib.assertMsg (package.packageManager == "bun@${pkgs.bun.version}")
          "Pin nixpkgs to a revision matching package.json's Bun version";
        [ pkgs.bun pkgs.nodejs_24 lean ];

      # Build the host FFI with the system compiler, not Lean's minimal sysroot.
      sqliteEnv = system:
        let
          pkgs = nixpkgs.legacyPackages.${system};
          inherit (pkgs) sqlite stdenv;
        in
        assert lib.assertMsg (sqlite.version == "3.54.0")
          "Review SQLite WAL fixes and update the host runtime pin before changing nixpkgs";
        {
          buildInputs = [ sqlite ];
          REPRISE_CC = "${stdenv.cc}/bin/cc";
          REPRISE_SQLITE_INCLUDE = "${lib.getDev sqlite}/include";
          REPRISE_SQLITE_LIB = "${lib.getLib sqlite}/lib";
        } // lib.optionalAttrs stdenv.hostPlatform.isLinux {
          REPRISE_LOADER = stdenv.cc.bintools.dynamicLinker;
        };

      eachSystem = lib.genAttrs (builtins.attrNames releases);
    in {
      devShells = eachSystem (system: let pkgs = nixpkgs.legacyPackages.${system}; in {
        default = pkgs.mkShell (sqliteEnv system // {
          packages = toolsFor system ++ (import ./formal/lean/host/transport/packages.nix pkgs);
        });
        browser = pkgs.mkShell {
          packages = toolsFor system ++ [ pkgs.emscripten pkgs.curl ];
          REPRISE_EMSCRIPTEN = "${pkgs.emscripten}";
        };
      });

      checks = eachSystem (system: {
        sqlite = nixpkgs.legacyPackages.${system}.runCommandCC "reprise-sqlite-check" (sqliteEnv system // {
          nativeBuildInputs = toolsFor system;
        }) ''
          bash ${./formal/lean/host/sqlite}/check.sh
          touch "$out"
        '';

        native = nixpkgs.legacyPackages.${system}.runCommand "reprise-native-check" {
          nativeBuildInputs = toolsFor system;
        } ''
          test "bun@$(bun --version)" = ${lib.escapeShellArg package.packageManager}
          node -e 'process.exit(process.versions.node.startsWith("24.") && !process.versions.bun ? 0 : 1)'
          lean --version | grep -F 'version ${version},'
          echo 'name = "smoke"' > lakefile.toml
          echo '[[lean_exe]]' >> lakefile.toml
          echo 'name = "Main"' >> lakefile.toml
          echo 'def main : IO Unit := IO.println "native"' > Main.lean
          lake build Main
          test "$(.lake/build/bin/Main)" = native
          touch "$out"
        '';
      });
    };
}
