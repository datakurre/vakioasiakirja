/// <reference types="vite/client" />

interface ImportMetaEnv {
  // Base URL of the signaling Worker (see signaling/). Empty disables sharing.
  readonly VITE_SIGNALING_URL?: string;
  // Base URL of the collaborative editing service (see signaling/). Falls back to VITE_SIGNALING_URL.
  readonly VITE_COLLAB_URL?: string;
}

// Build-time organisation config (see vite.config.ts).
declare const __ORGANIZATION_CONFIG__: {
  spellcheck?: {
    /** Words the Finnish speller accepts without checking (see association.config.example.ts). */
    allowWords?: readonly string[];
  };
};

declare module "markdown-it-deflist" {
  import type MarkdownIt from "markdown-it";
  const plugin: (md: MarkdownIt) => void;
  export default plugin;
}

declare module "markdown-it-footnote" {
  import type MarkdownIt from "markdown-it";
  const plugin: (md: MarkdownIt) => void;
  export default plugin;
}
