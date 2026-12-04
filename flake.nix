{
  description = "SFS 2487:2024 vakioasiakirja: Markdown to PDF";

  inputs.nixpkgs.url = "github:NixOS/nixpkgs/nixos-26.05";

  outputs = { self, nixpkgs }:
    let
      systems = [ "x86_64-linux" "aarch64-linux" "x86_64-darwin" "aarch64-darwin" ];
      eachSystem = f: nixpkgs.lib.genAttrs systems (system: f nixpkgs.legacyPackages.${system});
    in {
      packages = eachSystem (pkgs: rec {
        # TeX Live closure: the class's requirements plus the packages that
        # pandoc-generated body code can reference (tables, strikeout,
        # verbatim footnotes, syntax highlighting).
        texliveEnv = pkgs.texlive.combine {
          inherit (pkgs.texlive)
            scheme-basic
            amsfonts amsmath
            babel-finnish caption courier enumitem everyshi helvetic hyperref
            hyphen-finnish latex latexmk mathpazo metafont microtype
            pgf preview ragged2e totpages xcolor
            booktabs soul upquote fancyvrb framed;
        };

        # Documentation site tooling: mkdocs with the material theme, used
        # by `make docs` and the GitHub Pages workflow.
        docsEnv = pkgs.python3.withPackages (ps: [
          ps.mkdocs
          ps.mkdocs-material
        ]);

        # Finnish spell checking for the browser editor ("Oikoluku"): libvoikko
        # compiled to WebAssembly with Emscripten, plus the voikko-fi
        # dictionary, both built from upstream corevoikko release tags.
        # `make voikko` copies the result into web/public/voikko/, where it is
        # committed (the GitHub Pages build of the editor runs without Nix).
        #
        # libvoikko 4.3.3 (tag rel-libvoikko-4.3.3, commit 4b838726). Uses
        # upstream's own Emscripten build (libvoikko/js/configure.sh and
        # `js/build.sh plain`, see the corevoikko wiki page "JavaScript"), with
        # two flags added so the editor can load it: EXPORT_ES6 (an ES module
        # that `import()` works on in browsers and Node) and FS in the exported
        # runtime methods (so the dictionary files can be written into the
        # virtual file system before init). Upstream's CommonJS footer is
        # dropped, as it does not apply to an ES module.
        voikkoWasm = pkgs.stdenvNoCC.mkDerivation {
          pname = "libvoikko-wasm";
          version = "4.3.3";
          src = pkgs.fetchFromGitHub {
            owner = "voikko";
            repo = "corevoikko";
            rev = "rel-libvoikko-4.3.3";
            hash = "sha256-iWBIXAJKzjSP5mEBSfI+uZl0b2wRsjrYfdX2cHF/uuk=";
          };
          sourceRoot = "source/libvoikko";
          nativeBuildInputs = [
            pkgs.emscripten pkgs.autoconf pkgs.automake pkgs.libtool
            pkgs.pkg-config pkgs.python3 pkgs.gnumake pkgs.nodejs
          ];
          postPatch = ''
            substituteInPlace js/build.sh \
              --replace-fail "-o js/libvoikko.js" "-o js/libvoikko.mjs -s EXPORT_ES6=1" \
              --replace-fail "EXPORTED_RUNTIME_METHODS=\"['cwrap']\"" \
                             "EXPORTED_RUNTIME_METHODS=\"['cwrap','FS']\"" \
              --replace-fail "cat js/libvoikko.js js/commonjs-footer.js > js/js-libvoikko.js" ""
          '';
          configurePhase = ''
            runHook preConfigure
            export HOME=$TMPDIR
            # Start from the prebuilt system libraries; the store copy is read-only.
            export EM_CACHE=$TMPDIR/emcache
            mkdir -p "$EM_CACHE"
            cp -Lr ${pkgs.emscripten}/share/emscripten/cache/. "$EM_CACHE/"
            chmod -R u+rwX "$EM_CACHE"
            patchShebangs autogen.sh js
            ./autogen.sh
            js/configure.sh
            runHook postConfigure
          '';
          buildPhase = ''
            runHook preBuild
            js/build.sh plain
            runHook postBuild
          '';
          installPhase = ''
            runHook preInstall
            install -Dm644 js/libvoikko.mjs $out/libvoikko.mjs
            install -Dm644 js/libvoikko.wasm $out/libvoikko.wasm
            install -Dm644 COPYING $out/COPYING.libvoikko
            install -Dm644 LICENSE.CORE $out/LICENSE.CORE.libvoikko
            runHook postInstall
          '';
        };

        # voikko-fi 2.6 (tag rel-voikko-fi-2.6, commit d5df3d95): `make vvfst`
        # with foma and libvoikko's voikkovfstc, installed in libvoikko's
        # format-5 layout (5/mor-standard/{index.txt,mor.vfst,autocorr.vfst}).
        voikkoFi = pkgs.stdenvNoCC.mkDerivation {
          pname = "voikko-fi";
          version = "2.6";
          src = pkgs.fetchFromGitHub {
            owner = "voikko";
            repo = "corevoikko";
            rev = "rel-voikko-fi-2.6";
            hash = "sha256-yYV8DHhILpcAG9gbEO67fdrX44Z2hOqkLbp9bBTSNuk=";
          };
          sourceRoot = "source/voikko-fi";
          nativeBuildInputs = [ pkgs.foma pkgs.libvoikko pkgs.python3 pkgs.gnumake ];
          buildPhase = ''
            runHook preBuild
            make vvfst
            runHook postBuild
          '';
          installPhase = ''
            runHook preInstall
            make vvfst-install DESTDIR=$out
            install -Dm644 COPYING $out/COPYING
            runHook postInstall
          '';
        };

        # What web/public/voikko/ holds: the ES module and wasm, the dictionary
        # in the layout libvoikko searches (configure --with-dictionary-path=/),
        # and the licence texts. The hand-written web/public/voikko/NOTICE.txt
        # (sources, versions, licences) is kept next to them by `make voikko`.
        voikko = pkgs.runCommandLocal "voikko-web" { } ''
          mkdir -p $out/5
          cp ${voikkoWasm}/libvoikko.mjs ${voikkoWasm}/libvoikko.wasm $out/
          cp -r ${voikkoFi}/5/mor-standard $out/5/
          cp ${voikkoFi}/COPYING $out/COPYING
          cp ${voikkoWasm}/COPYING.libvoikko ${voikkoWasm}/LICENSE.CORE.libvoikko $out/
        '';

        # Browser editor prototype (web/): a typst.ts Markdown→PDF spike,
        # built into a static bundle. A relative base ("./") lets it be
        # served from any path — in particular GitHub Pages' project subpath
        # (datakurre.github.io/vakioasiakirja/web/), where `make docs` places
        # it under site/web/.
        web = pkgs.buildNpmPackage {
          name = "sfs-2487-2024-web-editor";
          src = ./web;
          npmDepsHash = "sha256-EO3x4gEKVfXTJO0fZb2Lx14rsUUbXXVgcEqZZGFl7+k=";
          VITE_BASE = "./";
          # Base URL of the WebRTC signaling Worker (see signaling/) that powers
          # live-preview sharing. Empty by default, which hides the "Jaa" button
          # and leaves the public build unchanged; override to wire a deployed
          # Worker, e.g. `VITE_SIGNALING_URL=https://… nix build --impure .#web`.
          VITE_SIGNALING_URL = builtins.getEnv "VITE_SIGNALING_URL";
          # vite.config.ts reads the organisation config (the spellcheck
          # allow-list) from ../association.config.ts; src is web/ alone, so
          # place the association config, or the example, next to it.
          preBuild = ''
            cp ${if builtins.pathExists ./association.config.ts
                 then ./association.config.ts
                 else ./association.config.example.ts} ../association.config.ts
          '';
          installPhase = ''
            runHook preInstall
            cp -r dist $out
            runHook postInstall
          '';
        };

        # Only the class, template and filter end up in the runtime closure,
        # not the whole repository.
        support = pkgs.runCommandLocal "sfs-2487-2024-support" { } ''
          install -Dm644 ${./sfs-2487-2024.cls} \
            $out/tex/latex/sfs-2487-2024/sfs-2487-2024.cls
          install -Dm644 ${./pandoc/sfs-2487-2024.latex} \
            $out/pandoc/sfs-2487-2024.latex
          install -Dm644 ${./pandoc/sfs-2487-2024.lua} \
            $out/pandoc/sfs-2487-2024.lua
        '';

        # Logo and figure PDFs built from the TikZ sources in examples/. The
        # LaTeX examples \includegraphics them; the typst examples embed the
        # same PDFs, so both sides show an identical logo.
        exampleLogos = pkgs.runCommandLocal "sfs-2487-2024-example-logos"
          { nativeBuildInputs = [ texliveEnv ]; } ''
            export HOME=$TMPDIR
            mkdir -p $out build && cd build
            for tex in ${./examples}/logo-*.tex; do
              cp "$tex" .
              latexmk -pdf -interaction=nonstopmode "$(basename "$tex")" >/dev/null
              cp "$(basename "$tex" .tex).pdf" $out/
            done
          '';

        # The example documents rendered through the markdown→typst pipeline
        # (web/), one PDF each, for side-by-side comparison with the LaTeX and
        # pandoc outputs in the docs site. buildNpmPackage supplies the porter's
        # node_modules reproducibly; the logo PDFs are laid out one directory
        # above the generated .typ files so the markdown's ../logo-*.pdf paths
        # resolve, and typst embeds them directly (CLI ≥ 0.13).
        examplesTypst = pkgs.buildNpmPackage {
          pname = "sfs-2487-2024-examples-typst";
          version = "2.0";
          src = ./web;
          inherit (web) npmDepsHash;
          nativeBuildInputs = [ pkgs.typst ];
          dontNpmBuild = true;
          installPhase = ''
            runHook preInstall
            export HOME=$TMPDIR
            work=$TMPDIR/typst
            mkdir -p "$work/markdown" "$out"
            cp src/sfs-2487-2024.typ "$work/sfs-2487-2024.typ"
            cp ${exampleLogos}/*.pdf "$work/"
            for md in ${./examples}/markdown/esimerkki-*.md; do
              base=$(basename "$md" .md)
              logo=$(sed -n 's/^logo:[[:space:]]*//p' "$md" | head -n1)
              logoarg=()
              [ -n "$logo" ] && logoarg=(--logo "$logo")
              node --experimental-strip-types scripts/convert.ts "$md" "''${logoarg[@]}" \
                > "$work/markdown/$base.typ"
              typst compile --root "$work" --ignore-system-fonts \
                --font-path "$PWD/public/fonts" \
                "$work/markdown/$base.typ" "$out/$base.pdf"
            done
            runHook postInstall
          '';
        };

        default = pkgs.writeShellApplication {
          name = "vakioasiakirja";
          # librsvg's rsvg-convert turns SVG logos and images into PDFs
          # that pdflatex can include (see pandoc/sfs-2487-2024.lua).
          # entr drives --watch mode.
          runtimeInputs = [ pkgs.pandoc texliveEnv pkgs.coreutils pkgs.librsvg pkgs.entr ];
          text = ''
            usage() {
              echo "usage: vakioasiakirja [--watch] <asiakirja.md>" >&2
              echo "Builds <asiakirja.pdf> next to the markdown input." >&2
              echo "  --watch  rebuild the PDF whenever the markdown file changes" >&2
              exit 2
            }
            watch=0
            args=()
            for arg in "$@"; do
              case "$arg" in
                --watch) watch=1 ;;
                -*) usage ;;
                *) args+=("$arg") ;;
              esac
            done
            if [ "''${#args[@]}" -ne 1 ] || [ "''${args[0]##*.}" != "md" ]; then
              usage
            fi
            if [ ! -f "''${args[0]}" ]; then
              echo "vakioasiakirja: ''${args[0]}: no such file" >&2
              exit 1
            fi
            input="$(realpath "''${args[0]}")"
            if [ "$watch" = 1 ]; then
              # entr builds once at startup, then re-runs this script
              # (without --watch) on every change; it also survives editors
              # that save by replacing the file.
              echo "Watching $input; press Ctrl-C to stop." >&2
              status=0
              printf '%s\n' "$input" | entr -n "$0" "$input" || status=$?
              exit "$status"
            fi
            dir="$(dirname "$input")"
            base="$(basename "$input" .md)"
            tmp="$(mktemp -d)"
            trap 'rm -rf "$tmp"' EXIT
            # Relative image and logo paths resolve against the markdown file.
            cd "$dir"
            # The Lua filter writes SVG-to-PDF conversions here.
            export SFS_2487_TMPDIR="$tmp"
            pandoc --standalone \
              --template "${support}/pandoc/sfs-2487-2024.latex" \
              --lua-filter "${support}/pandoc/sfs-2487-2024.lua" \
              --output "$tmp/document.tex" "$input"
            # -quiet keeps successful builds readable but also hides TeX
            # errors, so surface them from the log when latexmk fails.
            if ! TEXINPUTS="$dir:${support}/tex/latex/sfs-2487-2024:" \
              latexmk -pdf -interaction=nonstopmode -quiet \
                -output-directory="$tmp" "$tmp/document.tex"; then
              echo >&2
              grep -a -A 2 '^!' "$tmp/document.log" >&2 || true
              exit 1
            fi
            cp "$tmp/document.pdf" "$dir/$base.pdf"
            echo "Wrote $dir/$base.pdf"
          '';
          meta = {
            description = "Convert SFS 2487:2024 markdown documents to PDF";
            mainProgram = "vakioasiakirja";
          };
        };
      });

      apps = eachSystem (pkgs: {
        default = {
          type = "app";
          program = "${self.packages.${pkgs.stdenv.hostPlatform.system}.default}/bin/vakioasiakirja";
        };
      });
    };
}
