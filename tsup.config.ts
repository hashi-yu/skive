import { defineConfig } from "tsup";

export default defineConfig({
  entry: { cli: "src/cli.ts", action: "src/action/entrypoint.ts" },
  format: ["esm"],
  target: "node20",
  platform: "node",
  splitting: false,
  clean: true,
  noExternal: ["yaml"],
  // The bundled `yaml` is CommonJS and calls `require("process")`, which ESM output lacks.
  banner: { js: 'import { createRequire as __skiveCreateRequire } from "node:module";\nconst require = __skiveCreateRequire(import.meta.url);' },
});
