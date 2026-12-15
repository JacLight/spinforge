/**
 * Copy non-TypeScript assets from src/ into dist/.
 *
 * `tsc` emits only what it compiles, so anything that isn't a .ts file is
 * silently dropped from the build. Two things were being lost:
 *
 *   src/mcp/project-tools.mjs  — the MCP server that gives the agent its
 *     create_project / build_project / build_logs tools. The spawn args point
 *     at dist/mcp/project-tools.mjs; with the file absent the MCP server
 *     failed to start and the agent ran with no project tools at all. It
 *     could talk about building your app but had no way to actually do it.
 *
 *   src/templates/*.html, vs-selector.js — starter templates and the element
 *     selector script, both read from dist/templates at runtime.
 *
 * Nothing warned about either: a missing MCP server is not a startup error,
 * it just leaves the tool list short.
 */
import { cp, mkdir, readdir } from 'fs/promises';
import { existsSync } from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const src = path.join(root, 'src');
const dist = path.join(root, 'dist');

/** Every extension tsc will not carry across on its own. */
const ASSET_EXT = new Set(['.mjs', '.cjs', '.html', '.css', '.json', '.txt', '.svg']);

let copied = 0;

async function walk(relDir) {
  const from = path.join(src, relDir);
  for (const entry of await readdir(from, { withFileTypes: true })) {
    const rel = path.join(relDir, entry.name);
    if (entry.isDirectory()) {
      await walk(rel);
      continue;
    }
    // .js beside .ts would be build output, not an asset — only take the
    // extensions tsc never produces.
    if (!ASSET_EXT.has(path.extname(entry.name))) continue;
    const target = path.join(dist, rel);
    await mkdir(path.dirname(target), { recursive: true });
    await cp(path.join(src, rel), target, { preserveTimestamps: true });
    console.log(`  copied src/${rel}`);
    copied += 1;
  }
}

if (!existsSync(dist)) {
  console.error('dist/ does not exist — run tsc first.');
  process.exit(1);
}
await walk('.');
console.log(`copy-assets: ${copied} file(s) into dist/`);

// The agent is useless without its tools, so fail the build loudly rather
// than shipping another image that can only talk.
const mcp = path.join(dist, 'mcp', 'project-tools.mjs');
if (!existsSync(mcp)) {
  console.error('copy-assets: FAILED — dist/mcp/project-tools.mjs is missing.');
  process.exit(1);
}
