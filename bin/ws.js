#!/usr/bin/env node
// Node runs the TypeScript source, except under node_modules, where a published
// package has the compiled files instead. A checkout therefore needs no build.
const published = import.meta.url.includes("/node_modules/");
if (!published && !process.features.typescript) {
  console.error(`ws needs Node 22.18 or later (23.6 or later for Node 23). This is ${process.version}.`);
  process.exit(1);
}
await import(published ? "../dist/cli/main.js" : "../src/cli/main.ts");
