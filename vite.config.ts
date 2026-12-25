import tailwindcss from "@tailwindcss/vite";
import { tanstackStart } from "@tanstack/react-start/plugin/vite";
import viteReact from "@vitejs/plugin-react";
import { nitro } from "nitro/vite";
import { defineConfig, type Plugin } from "vite";

// Keeps packages that only a lazy import() reaches (exceljs, apache-arrow, ...) out of the
// server chunks loaded at startup.
function lazyServerChunks(): Plugin {
  return {
    name: "lazy-server-chunks",
    applyToEnvironment: (environment) => environment.name === "nitro",
    outputOptions(output) {
      if (typeof output.codeSplitting !== "object") return;
      for (const group of output.codeSplitting.groups ?? []) group.entriesAware ??= true;
    },
  };
}

// unzipper, which exceljs uses, can open zip files from Amazon S3 through an optional
// require("@aws-sdk/client-s3"). ComePress never does, and a Worker cannot resolve a missing
// module at runtime, so the server build gets a stub that fails clearly if it is ever reached.
const UNUSED_OPTIONAL = new Set(["@aws-sdk/client-s3"]);
function stubUnusedOptional(): Plugin {
  const prefix = "\0unused-optional:";
  return {
    name: "stub-unused-optional",
    applyToEnvironment: (environment) => environment.name !== "client",
    resolveId: (id) => (UNUSED_OPTIONAL.has(id) ? prefix + id : null),
    load(id) {
      if (!id.startsWith(prefix)) return null;
      const name = JSON.stringify(id.slice(prefix.length));
      return `export default new Proxy({}, { get() { throw new Error(${name} + " is not available in ComePress"); } });`;
    },
  };
}

export default defineConfig(({ command }) => ({
  server: { port: 8080 },
  css: { transformer: "lightningcss" },
  resolve: {
    tsconfigPaths: true,
    dedupe: ["react", "react-dom", "@tanstack/react-query", "@tanstack/query-core"],
  },
  plugins: [
    tailwindcss(),
    tanstackStart({
      // src/server.ts wraps the default server entry with our SSR error page.
      server: { entry: "server" },
      importProtection: {
        behavior: "error",
        client: { files: ["**/server/**"], specifiers: ["server-only"] },
      },
    }),
    // Builds a Cloudflare Worker unless NITRO_PRESET selects another host (e.g. node-server).
    // The Worker cannot resolve modules at runtime, so never set ssr.external.
    command === "build" && [
      nitro({ defaultPreset: "cloudflare-module" }),
      lazyServerChunks(),
      stubUnusedOptional(),
    ],
    viteReact(),
  ],
}));
