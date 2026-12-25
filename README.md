# ComePress

Convert, compress and inspect tabular data in the browser. Files are processed on your device and
are never uploaded.

Supported formats: CSV, TSV, JSON, JSONL, XLSX, Parquet and Arrow IPC (Feather). CSV and TSV files
can be any size: those over 20 MB are read and written a chunk at a time, split across workers. Other
formats are limited to 20 MB and 100,000 rows per file. Gzip archives (`.gz`) of any of these can be opened, as can Parquet and Arrow
files that use Zstandard, LZ4, Brotli or Snappy compression inside.

Dates and times keep their unit (down to nanoseconds) and whether they are UTC moments or clock
times without a zone. Decimals can be stored exactly, and spellings such as `NA`, `NaN`, `Inf` and
`TRUE` are written back as the file had them. The output can be tuned for Python, R, Spark, DuckDB or
Excel, and each column can be compressed, kept lossless or left untouched.

The compression methods and the explanations shown for them are defined in `src/lib/methods.ts`.
`src/lib/fidelity.ts` plans how each column is stored, and the writers and the fidelity report follow
that plan.

## Development

You need Node.js 22.12 or later and npm.

```sh
npm install
npm run dev
```

The dev server runs at http://localhost:8080.

| Command             | What it does                                |
| ------------------- | ------------------------------------------- |
| `npm run build`     | Builds for production into `.output`        |
| `npm run preview`   | Serves the last build locally with Wrangler |
| `npm test`          | Runs the test suite                         |
| `npm run typecheck` | Checks types                                |
| `npm run lint`      | Checks code style                           |
| `npm run format`    | Formats the code                            |

## Deployment

`npm run build` targets Cloudflare Workers by default. Deploy the result with
`npx wrangler@4 deploy`.

The Worker is named `comepress` in `wrangler.jsonc`. In production every response carries a
Content-Security-Policy that only allows requests to the site itself, so a file can't be sent
anywhere from the page.

Set the `NITRO_PRESET` environment variable to build for another host. For example, the
`node-server` preset produces a server that you start with `node .output/server/index.mjs`.
