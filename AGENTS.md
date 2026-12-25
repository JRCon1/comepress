## App architecture

- Keep the npm-compatible TanStack Start web app and client-side conversion engine; dynamically import format libraries from file actions so private inputs stay in the browser and SSR stays safe.
- Files up to 20 MB and 100,000 rows are read whole in the page; larger CSV and TSV files are read and converted in chunks in `src/lib/engine.worker.ts`, split across a pool of part workers (`src/lib/scan.ts`, `src/lib/chunked.ts`, `src/lib/pool.ts`), and must give the same output as one read in order. Disclose unsupported Python-only features rather than simulating them.
- Shared ComePress workspace and session UI live in src/components/come-press; route files provide dedicated tool URLs and page metadata, while session memory holds only current files and downloads.
- Compression options, their defaults and their user-facing explanations live in `src/lib/methods.ts`; `src/lib/fidelity.ts` plans how each column is stored, and both the writers and the fidelity report follow that plan.
- Use npm; `package-lock.json` is the only lockfile.
- Do not edit a file whose header says it is automatically generated, such as `src/routeTree.gen.ts`.
- Do not put secret values in the repo.
