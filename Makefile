TEXFILE ?= esimerkki-poytakirja
EXAMPLES := $(patsubst %.tex,%.pdf,$(wildcard examples/latex/esimerkki-*.tex))
MARKDOWN := $(wildcard examples/markdown/esimerkki-*.md)
LOGOS := $(patsubst %.tex,%.pdf,$(wildcard examples/logo-*.tex))

# The class lives at the repository root and the shared logo graphics in
# examples/; latexmk -cd compiles each document in its own directory.
export TEXINPUTS := $(CURDIR):$(CURDIR)/examples:

.PHONY: all
all: build

help:
	@grep -Eh '^[a-zA-Z0-9_-]+:.*?## .*$$' $(MAKEFILE_LIST) | sort | awk 'BEGIN {FS = ":.*?## "}; {printf "\033[36m%-30s\033[0m %s\n", $$1, $$2}' | uniq

%.pdf: %.tex sfs-2487-2024.cls
	@latexmk -cd -g -pdf -recorder -interaction=nonstopmode -shell-escape -use-make -quiet $<

build: examples/latex/$(TEXFILE).pdf  ## Build the final PDF

# Example documents include the generated logo graphics
$(EXAMPLES): $(LOGOS)

.PHONY: examples
examples: $(EXAMPLES)  ## Build every examples/latex/esimerkki-*.tex document

.PHONY: markdown
markdown: $(LOGOS)  ## Build every examples/markdown/esimerkki-*.md with the nix flake
	@for doc in $(MARKDOWN); do nix run . -- $$doc || exit 1; done

.PHONY: docs
docs: examples markdown  ## Build the documentation site into site/
	@rm -rf docs/pdf docs/src
	@mkdir -p docs/pdf/latex docs/pdf/markdown docs/pdf/typst
	@cp examples/latex/esimerkki-*.pdf docs/pdf/latex/
	@cp examples/markdown/esimerkki-*.pdf docs/pdf/markdown/
	@# The same examples rendered through the markdown->typst pipeline (web/),
	@# built reproducibly by the flake (node_modules + typst + embedded logos).
	@cp "$$(nix build .#examplesTypst --no-link --print-out-paths)"/*.pdf docs/pdf/typst/
	@# Copy the example sources next to the PDFs so the docs site can link
	@# to them. The .txt suffix makes every host (GitHub Pages included)
	@# serve them as text/plain, so browsers render them inline instead of
	@# downloading.
	@mkdir -p docs/src/latex docs/src/markdown
	@for f in examples/latex/esimerkki-*.tex; do \
		cp "$$f" "docs/src/latex/$$(basename $$f).txt"; \
	done
	@for f in examples/markdown/esimerkki-*.md; do \
		cp "$$f" "docs/src/markdown/$$(basename $$f).txt"; \
	done
	@nix shell .#docsEnv --command mkdocs build --strict
	@# Place the browser editor under site/web/ so Pages serves it at
	@# <site>/web/ (e.g. datakurre.github.io/vakioasiakirja/web/). Done after
	@# mkdocs, which cleans site/; the bundle's relative base works at any path.
	@nix build --impure .#web
	@mkdir -p site/web && cp -rL result/. site/web/ && chmod -R u+w site/web

.PHONY: watch
watch:  ## Develop PDF and watch for changes
	@latexmk -cd -pvc -pdf -recorder -interaction=nonstopmode -shell-escape -use-make examples/latex/$(TEXFILE)

.PHONY: web
web:  ## Build the browser editor prototype (nix build .#web → web/dist)
	@nix build --impure .#web --print-build-logs
	@rm -rf web/dist && cp -rL result/ web/dist && chmod -R u+w web/dist
	@echo "Built web/dist (open with any static file server)."

# Finnish speller for the browser editor: libvoikko (WebAssembly) and the
# voikko-fi dictionary, built by the flake's `voikko` output into web/public/voikko/.
VOIKKO_OUT := web/public/voikko

.PHONY: voikko-create
voikko-create:  ## First-time build of the Finnish speller into web/public/voikko/ (refuses if already present)
	@if [ -e $(VOIKKO_OUT)/libvoikko.wasm ]; then echo "$(VOIKKO_OUT) is already populated; use 'make voikko-update'." >&2; exit 1; fi
	@$(MAKE) --no-print-directory voikko-build

.PHONY: voikko-update
voikko-update:  ## Re-pin upstream (LIBVOIKKO_TAG=, VOIKKO_FI_TAG=, optional), rebuild and replace web/public/voikko/
	@if [ -n "$(LIBVOIKKO_TAG)$(VOIKKO_FI_TAG)" ]; then \
	  python3 scripts/voikko-pin.py $(if $(LIBVOIKKO_TAG),--libvoikko $(LIBVOIKKO_TAG)) $(if $(VOIKKO_FI_TAG),--voikko-fi $(VOIKKO_FI_TAG)) || exit 1; \
	fi
	@$(MAKE) --no-print-directory voikko-build
	@echo "Now update the versions and commits in $(VOIKKO_OUT)/NOTICE.txt and the comments in flake.nix, then review and commit."

.PHONY: voikko-build
voikko-build:
	@out=$$(nix build .#voikko --no-link --print-out-paths --print-build-logs) && \
	mkdir -p $(VOIKKO_OUT) && \
	find $(VOIKKO_OUT) -mindepth 1 ! -name NOTICE.txt -exec rm -rf {} + && \
	cp -rL "$$out"/. $(VOIKKO_OUT)/ && chmod -R u+w $(VOIKKO_OUT) && \
	echo "Built into $(VOIKKO_OUT)/:" && \
	sha256sum $(VOIKKO_OUT)/libvoikko.wasm $(VOIKKO_OUT)/5/mor-standard/mor.vfst

.PHONY: web-dev
web-dev:  ## Run the browser editor prototype in dev mode (npm)
	@cd web && npm install && npm run dev

.PHONY: clean
clean:
	@latexmk -cd -C -quiet examples/latex/esimerkki-*.tex examples/logo-*.tex
	@rm -f examples/latex/*.fls examples/markdown/esimerkki-*.pdf
	@rm -rf docs/pdf docs/src site web/dist

.PHONY: shell
shell:
	devenv shell
