import { defineConfig } from "vite";
import { existsSync } from "node:fs";

// Build-time organisation config, injected as __ORGANIZATION_CONFIG__. Read
// from ../association.config.ts, or the example when there is none; the nix
// build lays the chosen file out at ../association.config.ts.
async function organizationConfig() {
  const source = ["../association.config.ts", "../association.config.example.ts"]
    .map((p) => new URL(p, import.meta.url))
    .find((u) => existsSync(u));
  const mod = source
    ? ((await import(source.href)) as {
        config?: { spellcheck?: { allowWords?: readonly string[] } };
      })
    : undefined;
  return {
    spellcheck: {
      allowWords: [...(mod?.config?.spellcheck?.allowWords ?? [])],
    },
  };
}

// Served under a subpath on GitHub Pages (next to the mkdocs site); BASE_URL
// drives the font URLs in src/main.ts. Override with `vite build --base=/…/`.
export default defineConfig({
  base: process.env.VITE_BASE ?? "/",
  define: {
    __ORGANIZATION_CONFIG__: JSON.stringify(await organizationConfig()),
  },
  build: {
    target: "es2022",
    // The Typst compiler WASM is large; this is expected for the prototype.
    chunkSizeWarningLimit: 30000,
  },
  worker: {
    format: "es",
  },
});
