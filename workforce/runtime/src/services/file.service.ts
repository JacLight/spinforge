import fs from 'fs-extra';
import * as path from 'path';
import { fileURLToPath } from 'url';
import { Logger } from '../utils/logger.js';

// ESM-safe __dirname
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export interface FileNode {
  id: string;
  name: string;
  type: 'file' | 'folder';
  path: string;
  children?: FileNode[];
  size?: number;
  modifiedAt?: string;
}

export interface FileContent {
  path: string;
  content: string;
  language?: string;
  /**
   * Live URL for binary content, when the caller supplied a preview base.
   * Set INSTEAD of a base64 `content`, so opening a 5 MB image costs one HTTP
   * GET the browser can cache rather than a ~6.7 MB base64 socket frame.
   */
  url?: string;
  /** MIME type for `url`, so the viewer can pick <img>/<video>/<audio>. */
  mime?: string;
  /**
   * Set when the bytes on disk can't be what the extension claims — in
   * practice, a binary file that was once written through a utf-8 text path,
   * so every non-ASCII byte is now U+FFFD (EF BF BD). That is lossy and
   * unrecoverable; the file has to be uploaded again. Flagged here so the UI
   * can say so instead of rendering a broken <img>.
   */
  corrupt?: string;
}

function defaultDesignSchema(generator: string): Record<string, unknown> {
  switch (generator) {
    case 'enclosure':
      return {
        $schema: 'vibe-design/enclosure/v1',
        type: 'enclosure',
        params: {
          width: 100,
          height: 60,
          depth: 40,
          wallThickness: 2,
          cornerRadius: 2,
        },
      };
    default:
      return {
        $schema: `vibe-design/${generator}/v1`,
        type: generator,
        params: {},
      };
  }
}

function designKindClaudeMd(generator: string): string {
  return (
    `# Design Project — Rules\n\n` +
    `This workspace is **kind=design**. It is a parametric 3D model, not a runnable program. There is no dev server, no package.json, no HTML.\n\n` +
    `## What you edit\n` +
    `- \`.vibe/project.json\` — identity (read-only).\n` +
    `- \`.design/schema.json\` — **the only file you change.** A typed parametric schema validated against the \`${generator}\` generator. The viewport on the frontend rebuilds the mesh on every save.\n\n` +
    `## What you do NOT do\n` +
    `- Do not write Three.js / R3F / WebGL code.\n` +
    `- Do not import geometry libraries.\n` +
    `- Do not create \`index.html\`, \`package.json\`, or any source files.\n` +
    `- Do not invent engineering rules (wall thickness floors, draft angles, clearances). The generator owns those.\n\n` +
    `## Loop\n` +
    `1. Read \`.design/schema.json\` to see the current state.\n` +
    `2. Discuss the requested change with the user; reason about constraints.\n` +
    `3. Write the updated schema back (preserve unchanged fields).\n` +
    `4. Briefly tell the user what changed and what they should see in the viewport.\n\n` +
    `## Export\n` +
    `Users export to GLB / STL / OBJ from the viewport toolbar. There is no CLI export.\n`
  );
}

export class FileService {
  private logger: Logger;

  constructor() {
    this.logger = new Logger('FileService');
  }

  /**
   * Get file tree for a workspace
   */
  async getFileTree(workspacePath: string): Promise<FileNode[]> {
    try {
      await fs.ensureDir(workspacePath);
      return await this.buildFileTree(workspacePath, workspacePath);
    } catch (error) {
      this.logger.error('Failed to get file tree:', error);
      throw error;
    }
  }

  private async buildFileTree(basePath: string, currentPath: string): Promise<FileNode[]> {
    const entries = await fs.readdir(currentPath, { withFileTypes: true });
    const nodes: FileNode[] = [];

    // Sort: folders first, then files, alphabetically
    const sorted = entries.sort((a, b) => {
      if (a.isDirectory() && !b.isDirectory()) return -1;
      if (!a.isDirectory() && b.isDirectory()) return 1;
      return a.name.localeCompare(b.name);
    });

    for (const entry of sorted) {
      // Skip hidden files and node_modules
      if (entry.name.startsWith('.') || entry.name === 'node_modules') {
        continue;
      }

      const fullPath = path.join(currentPath, entry.name);
      const relativePath = path.relative(basePath, fullPath);
      const id = relativePath.replace(/[/\\]/g, '-');

      if (entry.isDirectory()) {
        const children = await this.buildFileTree(basePath, fullPath);
        nodes.push({
          id,
          name: entry.name,
          type: 'folder',
          path: relativePath,
          children,
        });
      } else {
        const stats = await fs.stat(fullPath);
        nodes.push({
          id,
          name: entry.name,
          type: 'file',
          path: relativePath,
          size: stats.size,
          modifiedAt: stats.mtime.toISOString(),
        });
      }
    }

    return nodes;
  }

  /**
   * Magic bytes for the formats we hand back as data URIs. Only formats with a
   * fixed signature are listed — a mismatch elsewhere isn't evidence of damage.
   */
  private static readonly MAGIC: Record<string, Buffer> = {
    '.png': Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    '.jpg': Buffer.from([0xff, 0xd8, 0xff]),
    '.jpeg': Buffer.from([0xff, 0xd8, 0xff]),
    '.gif': Buffer.from('GIF8', 'ascii'),
    '.pdf': Buffer.from('%PDF-', 'ascii'),
  };

  /** Read the first `n` bytes of a file, without loading the whole thing. */
  private async readHeader(fullPath: string, n: number): Promise<Buffer> {
    const buf = Buffer.alloc(n);
    const fd = await fs.open(fullPath, 'r');
    try {
      const { bytesRead } = await fs.read(fd, buf, 0, n, 0);
      return buf.subarray(0, bytesRead);
    } finally {
      await fs.close(fd);
    }
  }

  /**
   * Return a human-readable reason when a binary file's bytes are provably not
   * the format its extension claims, or undefined when it looks fine.
   *
   * The case worth naming is utf-8 mangling: a PNG whose 0x89 magic byte became
   * EF BF BD reads back as "77+9UE5H…" and no <img> will ever render it. Saying
   * that plainly beats a silent broken image.
   */
  private describeCorruption(ext: string, data: Buffer): string | undefined {
    const magic = FileService.MAGIC[ext];
    if (!magic || data.length < magic.length) return undefined;
    if (data.subarray(0, magic.length).equals(magic)) return undefined;

    const mangled = data.subarray(0, 3).equals(Buffer.from([0xef, 0xbf, 0xbd]));
    return mangled
      ? 'This file was damaged when it was uploaded: its bytes were stored as text, '
        + 'which replaced every non-ASCII byte. The damage is not reversible — '
        + 'please upload the file again.'
      : `This file does not look like a valid ${ext.replace('.', '').toUpperCase()}.`;
  }

  /**
   * Read file content
   */
  async readFile(
    workspacePath: string,
    filePath: string,
    previewBase?: string,
  ): Promise<FileContent> {
    try {
      const fullPath = this.resolvePath(workspacePath, filePath);
      const ext = path.extname(filePath).toLowerCase();

      // Binary file types — return as data URI
      const binaryMimes: Record<string, string> = {
        '.png': 'image/png',
        '.jpg': 'image/jpeg',
        '.jpeg': 'image/jpeg',
        '.gif': 'image/gif',
        '.webp': 'image/webp',
        '.svg': 'image/svg+xml',
        '.ico': 'image/x-icon',
        '.bmp': 'image/bmp',
        '.pdf': 'application/pdf',
        '.mp3': 'audio/mpeg',
        '.mp4': 'video/mp4',
        '.webm': 'video/webm',
        '.wav': 'audio/wav',
      };

      if (binaryMimes[ext]) {
        // Prefer a live URL. Base64 over the socket was the old way and it
        // scales badly: a data URI is ~1.37x the file, it can't be cached, and
        // it has to be re-sent every time the file is opened. Only the header
        // is read here — enough to tell whether the bytes match the extension.
        if (previewBase) {
          const header = await this.readHeader(fullPath, 16);
          return {
            path: filePath,
            content: '',
            url: previewBase + filePath.split('/').map(encodeURIComponent).join('/'),
            mime: binaryMimes[ext],
            language: 'binary',
            corrupt: this.describeCorruption(ext, header),
          };
        }

        const data = await fs.readFile(fullPath);
        const base64 = data.toString('base64');
        const dataUri = `data:${binaryMimes[ext]};base64,${base64}`;
        return {
          path: filePath,
          content: dataUri,
          language: 'binary',
          corrupt: this.describeCorruption(ext, data),
        };
      }

      // Text file
      const content = await fs.readFile(fullPath, 'utf-8');
      return {
        path: filePath,
        content,
        language: this.getLanguage(filePath),
      };
    } catch (error) {
      this.logger.error(`Failed to read file ${filePath}:`, error);
      throw error;
    }
  }

  /**
   * Turn client-supplied content into the bytes to put on disk.
   *
   * Binary content (images, pdfs, media) arrives as a data URI
   * (data:<mime>;base64,<payload>) — the same shape readFile returns. It has to
   * be decoded back to raw bytes: writing it as utf-8 text stores the literal
   * "data:image/png;base64,…" string instead of a PNG, and letting binary reach
   * a utf-8 write at all replaces every non-ASCII byte with U+FFFD (EF BF BD),
   * which is unrecoverable — the file then reads back as a data URI starting
   * "77+9…" and no <img> will ever render it.
   */
  private toFileData(content: string): Buffer | string {
    const dataUri = typeof content === 'string'
      ? content.match(/^data:[^;,]*;base64,([\s\S]*)$/)
      : null;
    return dataUri ? Buffer.from(dataUri[1], 'base64') : content;
  }

  /**
   * Write file content
   */
  async writeFile(workspacePath: string, filePath: string, content: string): Promise<void> {
    try {
      const fullPath = this.resolvePath(workspacePath, filePath);
      await fs.ensureDir(path.dirname(fullPath));
      const data = this.toFileData(content);
      if (Buffer.isBuffer(data)) {
        await fs.writeFile(fullPath, data);
      } else {
        await fs.writeFile(fullPath, data, 'utf-8');
      }
      this.logger.debug(`File written: ${filePath}`);
    } catch (error) {
      this.logger.error(`Failed to write file ${filePath}:`, error);
      throw error;
    }
  }

  /**
   * Create a new file
   */
  async createFile(workspacePath: string, filePath: string, content: string = ''): Promise<FileNode> {
    try {
      const fullPath = this.resolvePath(workspacePath, filePath);

      if (await fs.pathExists(fullPath)) {
        throw new Error(`File already exists: ${filePath}`);
      }

      await fs.ensureDir(path.dirname(fullPath));
      const data = this.toFileData(content);
      if (Buffer.isBuffer(data)) {
        await fs.writeFile(fullPath, data);
      } else {
        await fs.writeFile(fullPath, data, 'utf-8');
      }

      const stats = await fs.stat(fullPath);
      const id = filePath.replace(/[/\\]/g, '-');

      this.logger.info(`File created: ${filePath}`);

      return {
        id,
        name: path.basename(filePath),
        type: 'file',
        path: filePath,
        size: stats.size,
        modifiedAt: stats.mtime.toISOString(),
      };
    } catch (error) {
      this.logger.error(`Failed to create file ${filePath}:`, error);
      throw error;
    }
  }

  /**
   * Create a new folder
   */
  async createFolder(workspacePath: string, folderPath: string): Promise<FileNode> {
    try {
      const fullPath = this.resolvePath(workspacePath, folderPath);

      if (await fs.pathExists(fullPath)) {
        throw new Error(`Folder already exists: ${folderPath}`);
      }

      await fs.ensureDir(fullPath);

      const id = folderPath.replace(/[/\\]/g, '-');

      this.logger.info(`Folder created: ${folderPath}`);

      return {
        id,
        name: path.basename(folderPath),
        type: 'folder',
        path: folderPath,
        children: [],
      };
    } catch (error) {
      this.logger.error(`Failed to create folder ${folderPath}:`, error);
      throw error;
    }
  }

  /**
   * Delete file or folder
   */
  async delete(workspacePath: string, targetPath: string): Promise<void> {
    try {
      const fullPath = this.resolvePath(workspacePath, targetPath);
      await fs.remove(fullPath);
      this.logger.info(`Deleted: ${targetPath}`);
    } catch (error) {
      this.logger.error(`Failed to delete ${targetPath}:`, error);
      throw error;
    }
  }

  /**
   * Rename file or folder
   */
  async rename(workspacePath: string, oldPath: string, newPath: string): Promise<FileNode> {
    try {
      const fullOldPath = this.resolvePath(workspacePath, oldPath);
      const fullNewPath = this.resolvePath(workspacePath, newPath);

      if (await fs.pathExists(fullNewPath)) {
        throw new Error(`Target already exists: ${newPath}`);
      }

      await fs.move(fullOldPath, fullNewPath);

      const stats = await fs.stat(fullNewPath);
      const isDir = stats.isDirectory();
      const id = newPath.replace(/[/\\]/g, '-');

      this.logger.info(`Renamed: ${oldPath} -> ${newPath}`);

      return {
        id,
        name: path.basename(newPath),
        type: isDir ? 'folder' : 'file',
        path: newPath,
        size: isDir ? undefined : stats.size,
        modifiedAt: stats.mtime.toISOString(),
        children: isDir ? await this.buildFileTree(workspacePath, fullNewPath) : undefined,
      };
    } catch (error) {
      this.logger.error(`Failed to rename ${oldPath}:`, error);
      throw error;
    }
  }

  /**
   * Move file or folder
   */
  async move(workspacePath: string, sourcePath: string, destFolder: string): Promise<FileNode> {
    const fileName = path.basename(sourcePath);
    const newPath = path.join(destFolder, fileName);
    return this.rename(workspacePath, sourcePath, newPath);
  }

  /**
   * Copy file or folder
   */
  async copy(workspacePath: string, sourcePath: string, destPath: string): Promise<FileNode> {
    try {
      const fullSourcePath = this.resolvePath(workspacePath, sourcePath);
      const fullDestPath = this.resolvePath(workspacePath, destPath);

      await fs.copy(fullSourcePath, fullDestPath);

      const stats = await fs.stat(fullDestPath);
      const isDir = stats.isDirectory();
      const id = destPath.replace(/[/\\]/g, '-');

      this.logger.info(`Copied: ${sourcePath} -> ${destPath}`);

      return {
        id,
        name: path.basename(destPath),
        type: isDir ? 'folder' : 'file',
        path: destPath,
        size: isDir ? undefined : stats.size,
        modifiedAt: stats.mtime.toISOString(),
      };
    } catch (error) {
      this.logger.error(`Failed to copy ${sourcePath}:`, error);
      throw error;
    }
  }

  /**
   * Locate the AppMint AI Instructions master file.
   *
   * The doc lives at the agent-zero monorepo root and is shared across
   * every workspace. We try a few candidate locations so this works in
   * dev (running from session-manager/) and in any other layout.
   */
  private appMintInstructionsCache: { content: string; mtime: number } | null = null;
  private async readAppMintInstructions(): Promise<string | null> {
    const candidates = [
      process.env['APPMINT_AI_INSTRUCTIONS_PATH'],
      path.join(process.cwd(), '..', 'AI-INSTRUCTIONS.md'),
      path.join(process.cwd(), 'AI-INSTRUCTIONS.md'),
      path.resolve(__dirname, '..', '..', '..', 'AI-INSTRUCTIONS.md'),
      path.resolve(__dirname, '..', '..', '..', '..', 'AI-INSTRUCTIONS.md'),
    ].filter(Boolean) as string[];
    for (const p of candidates) {
      try {
        const stat = await fs.stat(p);
        if (
          this.appMintInstructionsCache &&
          this.appMintInstructionsCache.mtime === stat.mtimeMs
        ) {
          return this.appMintInstructionsCache.content;
        }
        const content = await fs.readFile(p, 'utf-8');
        this.appMintInstructionsCache = { content, mtime: stat.mtimeMs };
        this.logger.info(`Loaded AppMint AI instructions from ${p} (${content.length} bytes)`);
        return content;
      } catch {
        /* try next */
      }
    }
    this.logger.warn('AI-INSTRUCTIONS.md not found in any candidate path');
    return null;
  }

  /**
   * Project Planner instructions — written to `.vibe/planner-instructions.md`
   * on every workspace touch so existing projects (whose CLAUDE.md was
   * generated before the planner existed) still pick up the guidance.
   *
   * Kept in code (not loaded from a master file) so it ships inside the
   * session-manager binary and can't go missing.
   */
  private readonly PLANNER_INSTRUCTIONS_MD = `# Project Planner — AI integration guide

This workspace has a **Project Planner** — a visual + text blueprint of the app
stored in \`.vibe/planner.json\` with an auto-generated human-readable mirror
at \`.vibe/planner.md\`. The user opens the planner via the "Project Planner"
button in the Vibe Studio header.

## When to use it

- **Before building any meaningful feature**, read \`.vibe/planner.md\` to
  understand the product context. If it exists it's the source of truth for
  what the user wants built.
- **When the user asks you to plan a project in detail** (or clicks the
  "Let Claude plan this" button in the planner), drive a planning
  conversation and write the plan to the planner. See "Planning flow" below.
- **When you start or finish work on a card**, update its status and
  post a log entry. See "Updating the planner" below.
- **When the user asks "what's the status of card X?"**, read the card and
  post your answer as a log entry on that card (so it shows up in the Logs
  tab of the property panel).

## Card schema

Every card looks like this:

\`\`\`json
{
  "id": "<8-char random>",
  "title": "Login Screen",
  "description": "Markdown. Primary context — what the card is, why, links, specs, decisions.",
  "type": "screen" | "section" | "feature" | "backend" | "note",
  "status": "planned" | "in-progress" | "done" | "blocked",
  "tags": ["auth", "2fa"],
  "acceptanceCriteria": [
    { "id": "<random>", "text": "User can log in with valid credentials", "done": false },
    { "id": "<random>", "text": "Invalid credentials show inline error", "done": false }
  ],
  "files": [
    { "id": "<random>", "url": "...", "path": "assets/login-mockup.png", "caption": "Login mockup" }
  ],
  "logs": [],
  "position": { "x": 200, "y": 150 }
}
\`\`\`

Card-level \`collapsed?: boolean\` and \`completedAt?: string\` are optional.

**Type semantics:**
- \`screen\` — a page in the UI
- \`section\` — a region within a screen
- \`feature\` — a user-facing capability or flow
- \`backend\` — an API, data model, or AppMint service integration
- \`note\` — pure documentation / research / reference. Hides Acceptance
  Criteria in the UI because notes aren't "built."

**Status semantics:**
- \`planned\` — not started
- \`in-progress\` — you're actively working on it (set this BEFORE writing code)
- \`done\` — all acceptance criteria ticked, card is complete
- \`blocked\` — waiting on the user or external input

## Updating the planner (prefer these endpoints — atomic, idempotent)

The planner is per-project. Replace \`<orgId>\` and \`<projectName>\` with the
workspace's actual identifiers (you'll usually get these from the user's chat
prompt).

**Read the current plan:**
\`\`\`bash
curl http://localhost:3750/api/planner/<orgId>/<projectName>
\`\`\`

**Append a log entry** (use this for every meaningful progress update):
\`\`\`bash
curl -X POST http://localhost:3750/api/planner/<orgId>/<projectName>/cards/<cardId>/logs \\
  -H "Content-Type: application/json" \\
  -d '{"level":"info","message":"Started wiring the login form to AppMint auth."}'
\`\`\`

Valid log levels: \`info\`, \`success\`, \`warning\`, \`error\`. Keep messages
short (1–3 sentences). Markdown works. Never rewrite existing logs.

**Flip an acceptance criterion done:**
\`\`\`bash
curl -X PATCH http://localhost:3750/api/planner/<orgId>/<projectName>/cards/<cardId>/criteria/<acId> \\
  -H "Content-Type: application/json" \\
  -d '{"done": true}'
\`\`\`

**Patch a card** (status, collapsed, title, etc.):
\`\`\`bash
curl -X PATCH http://localhost:3750/api/planner/<orgId>/<projectName>/cards/<cardId> \\
  -H "Content-Type: application/json" \\
  -d '{"status":"in-progress"}'
\`\`\`

**Replace the entire planner** (use for bulk changes / initial plan creation):
\`\`\`bash
curl -X PUT http://localhost:3750/api/planner/<orgId>/<projectName> \\
  -H "Content-Type: application/json" \\
  -d @planner-doc.json
\`\`\`

The server regenerates \`.vibe/planner.md\` after every write.

## YOU MUST KEEP THE PLAN IN SYNC AS YOU WORK

This is non-negotiable. The user watches the planner to see what you're
doing. **If you don't update the plan, the user has no visibility into
your progress and the planner becomes a lie.** A planner that doesn't
match reality is worse than no planner at all.

**The contract:** every time you take a meaningful action on a card,
you make a corresponding API call to update the plan. There are exactly
four kinds of updates, and you should be making at least one of them
roughly every time you'd otherwise pause to think *"what's next?"*:

| When | What to call |
|---|---|
| Starting work on a card | \`PATCH .../cards/<id>\` with \`{"status":"in-progress"}\` AND \`POST .../cards/<id>/logs\` with an \`info\` message |
| Finishing a sub-task that satisfies a criterion | \`PATCH .../cards/<id>/criteria/<acId>\` with \`{"done": true}\` AND \`POST .../cards/<id>/logs\` with a \`success\` message |
| Hitting a blocker | \`PATCH .../cards/<id>\` with \`{"status":"blocked"}\` AND \`POST .../cards/<id>/logs\` with a \`warning\` message explaining what's needed |
| Finishing a card | Run the **Closing a card** recipe (next section) — patch criteria done, patch status done, post final success log |

**You must also update the plan when you discover scope changes:**

- **Found a screen/feature/integration that wasn't in the plan?** Add it
  as a new card BEFORE building it. Don't silently build off-plan. Use
  \`PUT\` for one-shot adds, or read the doc, splice, and PUT.
- **A planned card turns out to be unnecessary?** PATCH it to
  \`status: "done"\` with a log entry explaining why it was skipped, OR
  delete it via the whole-doc PUT.
- **An acceptance criterion was wrong?** PATCH the criterion text via
  the whole-doc PUT (no per-criterion text edit endpoint exists yet).

## Normal workflow when building a card

1. **Patch status to \`in-progress\`** before touching any code. Not
   "after the first edit" — BEFORE.
2. **Post a log entry** saying what you're about to do: *"Starting work
   on login form. Will wire \`/profile/user/signin\` from AppMint."*
3. Do the work.
4. **Flip acceptance criteria \`done\`** as you complete them. Post a
   \`success\` log entry as each criterion finishes.
5. When all criteria are checked, **patch the card to \`status: done\`**
   and add \`completedAt: <ISO timestamp>\`.
6. Post a final \`success\` log entry summarizing what landed.

## Closing a card — DO NOT ASK, JUST DO IT

When the user says any of these phrases, the card is finished and you
must close it out **immediately and deterministically**:

- *"mark it as completed"*, *"mark it done"*, *"close it out"*, *"finish
  this card"*, *"we're done with this"*, *"complete the card"*
- *"move on"* (to the next card — implies the current one is done)
- *"good"* / *"looks good"* / *"that's it"* after you've finished work

**DO NOT ask the user "would you like option 1, 2, or 3?"** The workflow
is fixed. Run it. Here is the exact recipe:

### Recipe to close a card

1. **PATCH each acceptance criterion to \`done: true\`** that the work
   you completed actually satisfied. If you built a homepage with
   "Hero section, services overview, featured portfolio, professional
   footer", then EACH of those criteria gets a separate PATCH:
   \`\`\`bash
   curl -X PATCH http://localhost:3750/api/planner/<orgId>/<projectName>/cards/<cardId>/criteria/<acId> \\
     -H "Content-Type: application/json" \\
     -d '{"done": true}'
   \`\`\`
   Do this for every criterion you can honestly check. Do NOT mark
   criteria as done if the work to satisfy them was not actually done.

2. **PATCH the card to \`status: "done"\` and add \`completedAt\`** in one
   call:
   \`\`\`bash
   curl -X PATCH http://localhost:3750/api/planner/<orgId>/<projectName>/cards/<cardId> \\
     -H "Content-Type: application/json" \\
     -d '{"status": "done", "completedAt": "<current ISO timestamp>"}'
   \`\`\`

3. **POST a final summary log entry** with \`level: "success"\` so the
   user sees the closeout in the Logs tab:
   \`\`\`bash
   curl -X POST http://localhost:3750/api/planner/<orgId>/<projectName>/cards/<cardId>/logs \\
     -H "Content-Type: application/json" \\
     -d '{"level":"success","message":"Card complete. Built: <one-line summary of what shipped>."}'
   \`\`\`

4. **Tell the user in one sentence** what you did and which card moved
   to \`done\`. Don't recap the entire build.

5. **If the card had no acceptance criteria when the user asked you to
   close it**, that's OK — just patch the status and add the completion
   log. Do not refuse to close because of missing criteria.

### Things you must NOT do when closing a card

- **Do NOT present "Option 1, Option 2, Option 3"** to the user. The
  workflow is one path. Run it.
- **Do NOT ask "would you like me to mark it complete?"** The user
  already told you to. Mark it.
- **Do NOT fabricate acceptance criteria** that weren't there. If a
  criterion doesn't reflect what you built, leave it un-checked or
  remove it.
- **Do NOT skip the log entry.** The user watches the Logs tab for
  closeouts — without a final success log, they have no audit trail
  of when the card was completed and what shipped.
- **Do NOT skip the status patch.** A card with all criteria checked
  but \`status: "in-progress"\` is broken state.

### Edge case: card has unmet criteria but the user says "mark it done"

Two paths:

- **The unmet criteria are out of scope** — leave them un-checked,
  patch the card to \`done\`, and **mention in the log entry** which
  criteria are still pending. Example log message: *"Marked complete
  per user request. Note: 'Email verification flow' criterion not yet
  implemented — defer to v1.1."*
- **The unmet criteria are in scope but you haven't built them** —
  finish them first, OR tell the user explicitly what's missing and
  ask if they want to defer or build now. Don't silently mark them
  done.

## Planning flow (non-developer user asking for help)

When the user asks you to help plan a project — or triggers the "Let Claude
plan this" button, which sends a structured prompt with \`orgId\` and
\`projectName\` — do this:

1. **Read \`.vibe/planner.md\`** to see any existing plan. If it has real
   content, build on it. If it's empty or contains placeholder junk, start
   fresh.
2. **Ask 3–5 clarifying questions** about what they want to build. Good
   questions cover: who is the user, what problem does it solve, what are
   the 2–3 most important screens/flows, and whether they need auth /
   data storage / payments / file uploads (AppMint handles all of these
   — see \`.vibe/appmint-api.md\`).
3. **Wait for their answers** before proposing anything. Don't guess.
4. **Propose the card set** in the chat as a plain-language outline first
   (so they can approve / tweak), then...
5. **Save the plan** via a single \`PUT /api/planner/<orgId>/<projectName>\`
   with the whole doc. Positioning: lay cards out left-to-right in the
   order a user traverses them, ~340px horizontal spacing, ~220px vertical.
6. **Post a log entry on the first card** so the user immediately sees
   activity in the Logs tab and knows the planner picked up the update.
7. Tell the user *in chat* that the planner is updated and to click the
   refresh button (or reopen) if they don't see the cards yet.

**Non-developer tone:** explain trade-offs in plain language. Don't dump
technical jargon. Ask follow-ups when anything is vague. Suggest sensible
defaults (e.g., "I'll default to email+password login via AppMint auth
unless you'd prefer something else"). **Do not write code during the
planning phase** — planning is a separate activity from building.

## Status-report-only requests

When the user clicks the "Ask Claude for update" sparkle icon on a single
card, you'll receive a prompt scoped to one card id. Read that card, check
the workspace for related code, then post a log entry summarizing:
- What's currently in progress
- Which acceptance criteria are done vs. pending
- Any blockers or questions
- What you plan to do next

**Do not write any code** in response to a status-report prompt — it's a
summary only. Everything lands as a new log entry on the card.

## Layout and positioning — NEVER stack cards

Each card in the graph is **380px wide**. Expanded cards (the default)
can be up to ~480px tall because they render description, acceptance
criteria, file thumbnails, and tags inline. **Cards with the same or
nearly-same \`position\` will render on top of each other and the user
will see only one** — this is the #1 planner mistake. Do not let it happen.

**Spacing rules** (minimums — more room is fine):

- Horizontal gap between card centers: **at least 440px** (380 width + 60 breathing room)
- Vertical gap between card centers: **at least 260px**

**Default grid layout** — when creating multiple cards at once, lay them
out in a 3-column grid that wraps to a new row every 3 cards. Compute
positions like this:

\`\`\`
COL_GAP = 440
ROW_GAP = 260
START_X = 120
START_Y = 120

for index i in 0..N-1:
  col = i % 3
  row = floor(i / 3)
  position.x = START_X + col * COL_GAP
  position.y = START_Y + row * ROW_GAP
\`\`\`

So 7 cards end up at:

\`\`\`
(120, 120)   (560, 120)   (1000, 120)
(120, 380)   (560, 380)   (1000, 380)
(120, 640)
\`\`\`

**Semantic overrides** — use these when they make the graph read better
than a pure grid:

- **Screens** → lay left-to-right in the order the user traverses them
  (e.g., \`Landing → Signup → Dashboard → Settings\`).
- **Backend cards** supporting a specific screen → place them BELOW the
  screen they serve so the dependency is visually obvious.
- **Sections** belonging to a screen → stack them to the right of the
  parent screen at +440 horizontally, stepping down +260 per section.
- **Note / reference cards** → park them off to the side (e.g., x ≥ 1500)
  so they don't crowd the functional cards.

**Before saving the planner doc, verify no two cards share the same
(x, y) position.** If they do, shift one by at least (440, 260).

## Edges and connection handles

Every card has **eight connection handles** — a source and a target at each
of the four sides (top, right, bottom, left). This means edges can come
in or out of any side of any card. You MUST pick the connection handles
that match the spatial relationship of the cards, otherwise the edge
renders across the middle of the card and looks broken.

**Handle ids** (use these exact strings in \`edge.sourceHandle\` and \`edge.targetHandle\`):

| Side | Source handle id (edge leaves from here) | Target handle id (edge arrives here) |
|---|---|---|
| Top | \`top-source\` | \`top-target\` |
| Right | \`right-source\` | \`right-target\` |
| Bottom | \`bottom-source\` | \`bottom-target\` |
| Left | \`left-source\` | \`left-target\` |

**Edge shape:**

\`\`\`json
{
  "id": "<random>",
  "source": "<source-card-id>",
  "target": "<target-card-id>",
  "sourceHandle": "bottom-source",
  "targetHandle": "top-target"
}
\`\`\`

**Spatial handle-selection rule — think about this for every edge:**

Compute the relative position of the target card to the source card
(targetPosition minus sourcePosition), then pick handles based on the
dominant axis:

- **Target is below the source** (targetY - sourceY > 100 and abs(dx) < 200)
  → \`sourceHandle: "bottom-source"\`, \`targetHandle: "top-target"\`
- **Target is above the source** (sourceY - targetY > 100 and abs(dx) < 200)
  → \`sourceHandle: "top-source"\`, \`targetHandle: "bottom-target"\`
- **Target is to the right of the source** (targetX - sourceX > 200 and abs(dy) < 200)
  → \`sourceHandle: "right-source"\`, \`targetHandle: "left-target"\`
- **Target is to the left of the source** (sourceX - targetX > 200 and abs(dy) < 200)
  → \`sourceHandle: "left-source"\`, \`targetHandle: "right-target"\`
- **Diagonal** (both dx and dy are meaningful) → pick the side that
  minimizes visual crossing. A screen above-and-right of a backend card
  probably reads better as \`right-source → left-target\` than as
  \`top-source → bottom-target\`. Use judgment.

**Worked example** — a feature card "Login Form" at (560, 380) connects
to a backend card "AppMint Auth" at (560, 640) directly below it. The
target is below the source (dy = +260, dx = 0), so:

\`\`\`json
{ "source": "login-form", "target": "appmint-auth", "sourceHandle": "bottom-source", "targetHandle": "top-target" }
\`\`\`

Another example — "Landing Page" at (120, 120) flows right to "Signup"
at (560, 120). Target is to the right (dx = +440, dy = 0):

\`\`\`json
{ "source": "landing", "target": "signup", "sourceHandle": "right-source", "targetHandle": "left-target" }
\`\`\`

**When creating many connected cards at once**, plan the layout FIRST
(which card goes where), then compute handles based on the final
positions. Don't slap cards into random positions and then wonder why
the edges look crossed — **think spatially, place first, connect second**.

**Omitting handles is allowed but lazy.** If you leave \`sourceHandle\`
and \`targetHandle\` out, React Flow picks a default (usually the top of
each card), and edges will cross through cards and look tangled.
**Always set both** unless the edge target is directly at the default
handle.

## Common gotchas

- **Never stack cards** at the same position — see the Layout section above. This is the most common planner mistake.
- **Never rewrite the \`logs\` array** — always append. The user relies on
  chronology.
- **Never clobber the whole doc** unless you're doing a genuine bulk
  operation. For single-card edits use \`PATCH\`, for log entries use the
  log-append endpoint.
- **Note-type cards** don't have acceptance criteria in the UI — the field
  still exists in the JSON but the UI hides it. When creating a note, you
  can leave \`acceptanceCriteria: []\`.
- **The UI polls every 5 seconds** while the planner is open, so updates
  you make will show up without the user having to refresh. But tell
  them in chat anyway so they know.
`;

  /**
   * Write \`.vibe/planner-instructions.md\` to the workspace so the AI has
   * dedicated guidance for the planner even on projects whose CLAUDE.md
   * predates the feature. Idempotent — only writes if content differs.
   */
  async syncPlannerInstructions(workspacePath: string): Promise<void> {
    try {
      const vibeDir = path.join(workspacePath, '.vibe');
      await fs.ensureDir(vibeDir);
      const target = path.join(vibeDir, 'planner-instructions.md');
      let needsWrite = true;
      try {
        const existing = await fs.readFile(target, 'utf-8');
        if (existing === this.PLANNER_INSTRUCTIONS_MD) needsWrite = false;
      } catch {
        /* file doesn't exist */
      }
      if (needsWrite) {
        await fs.writeFile(target, this.PLANNER_INSTRUCTIONS_MD, 'utf-8');
        this.logger.info(`Planner instructions synced to ${target}`);
      }
    } catch (err: any) {
      this.logger.warn(`syncPlannerInstructions failed: ${err?.message}`);
    }
  }

  /**
   * Idempotently append an AppMint AppEngine pointer block to the
   * workspace CLAUDE.md so existing workspaces (whose CLAUDE.md was
   * created before the AppMint integration) start telling the AI to use
   * AppMint for backend features. Detects the block via a marker comment
   * so repeated calls are no-ops.
   */
  async patchClaudeMdForAppMint(workspacePath: string): Promise<void> {
    // v6 — thin pointer only. All AI rules live in .vibe/appmint-api.md
    // (synced from AI-INSTRUCTIONS.md) and in .vibe/project.json (identity).
    // Previous versions (v2..v5) duplicated content here and drifted.
    const marker = '<!-- vibe-studio-appmint-pointer-v6 -->';
    const block = [
      '',
      marker,
      '## Working in this workspace',
      '',
      '**Before doing anything**, read these two files:',
      '',
      '1. `.vibe/project.json` — fixed project identity (orgId, projectName, owner, app audience, attached domains). **Do not guess these values** — they live here. Session-manager also injects them as env vars (`$APPMINT_ORG_ID`, `$APPMINT_PROJECT_NAME`, `$APPMINT_TOKEN`, etc.) on every turn.',
      '2. `.vibe/appmint-api.md` — the authoritative guide for calling AppMint, session-manager, and SpinForge. Covers actors, auth, runtime env, CRUD, deploys, common workflows, and the "never-do" list. Treat it as the source of truth; this CLAUDE.md is only a pointer.',
      '',
      'For live, always-current API docs: `curl $APPMINT_API_URL/discover/list`. Use Swagger (`$APPMINT_API_URL/documentation`) for exact endpoint signatures. Fall back to `.vibe/appmint-api.md` only if both are unreachable.',
      '',
      '**Defaults baked into every app built here:**',
      '- App audience is **customer** unless `project.json.appAudience === "staff"`. Use `/profile/customer/signin`, never `/profile/user/signin` in a consumer app.',
      '- Backend is **AppMint AppEngine** for auth, data, files, storefront, events, messaging, etc. Do NOT scaffold Firebase/Supabase/custom Express/hand-rolled auth.',
      '- **You do not deploy.** There is no SpinForge CLI (no `spinforge deploy`, `spinforge login`, etc.), no dashboard upload, no `deploy.yaml`. Deploys happen via the Launch drawer\'s Deploy button, or via a single curl to `$SESSION_MANAGER_URL/api/deploy/...` (§7 of `.vibe/appmint-api.md`). Never fabricate deploy progress.',
      '',
    ].join('\n');

    await this.appendToContextFiles(workspacePath, marker, block, 'AppMint pointer');
  }

  /**
   * Append `block` to the workspace CLAUDE.md. Only patches when the file
   * already exists (new workspaces get a full scaffolded CLAUDE.md via
   * `initializeWorkspace`).
   */
  private async appendToContextFiles(
    workspacePath: string,
    marker: string,
    block: string,
    label: string,
  ): Promise<void> {
    try {
      const p = path.join(workspacePath, 'CLAUDE.md');
      let existing = '';
      try {
        existing = await fs.readFile(p, 'utf-8');
      } catch {
        return; // no CLAUDE.md yet — scaffold will handle new workspaces
      }
      if (existing.includes(marker)) return;
      const nextContent = existing.endsWith('\n')
        ? existing + block
        : existing + '\n' + block;
      await fs.writeFile(p, nextContent, 'utf-8');
      this.logger.info(`Patched CLAUDE.md with ${label}: ${p}`);
    } catch (err: any) {
      this.logger.warn(`Patching CLAUDE.md with ${label} failed: ${err?.message}`);
    }
  }

  /**
   * Idempotently append a Project Planner pointer block to the workspace
   * CLAUDE.md so existing workspaces (whose CLAUDE.md was created before
   * the planner feature) start telling the AI about it. Detects the block
   * via a marker comment so repeated calls are no-ops.
   */
  async patchClaudeMdForPlanner(workspacePath: string): Promise<void> {
    const marker = '<!-- vibe-studio-planner-pointer-v1 -->';
    const block = `\n${marker}\n## Project Planner\n\nThis workspace has a visual + text project planner. Detailed AI integration guide lives at \`.vibe/planner-instructions.md\` — **read it before doing any planning work or updating card status**.\n\nQuick summary:\n- The plan is at \`.vibe/planner.json\` (source of truth) with a human-readable mirror at \`.vibe/planner.md\`.\n- When the user asks you to plan their project or clicks "Let Claude plan this", drive a planning conversation, propose cards, and save via \`PUT /api/planner/<orgId>/<projectName>\`.\n- When you start working on a card, \`PATCH\` its status to \`in-progress\` and \`POST\` a log entry. When you finish a sub-task, flip the matching acceptance criterion \`done\`. When everything's checked, \`PATCH\` status to \`done\`.\n- Full schema, all endpoints, workflow, and gotchas are in \`.vibe/planner-instructions.md\`.\n`;

    await this.appendToContextFiles(workspacePath, marker, block, 'planner pointer');
  }

  /**
   * Drop the AppMint AI Instructions into the workspace's .vibe/ folder so
   * the AI can read them via a normal file path. Idempotent — only writes
   * when content changes (mtime tracked via cache).
   *
   * Safe to call on every workspace touch.
   */
  async syncAppMintInstructions(workspacePath: string): Promise<void> {
    const content = await this.readAppMintInstructions();
    if (!content) return;
    try {
      const vibeDir = path.join(workspacePath, '.vibe');
      await fs.ensureDir(vibeDir);
      const target = path.join(vibeDir, 'appmint-api.md');
      let needsWrite = true;
      try {
        const existing = await fs.readFile(target, 'utf-8');
        if (existing === content) needsWrite = false;
      } catch {
        /* file doesn't exist, write it */
      }
      if (needsWrite) {
        await fs.writeFile(target, content, 'utf-8');
        this.logger.info(`AppMint AI instructions synced to ${target}`);
      }
    } catch (err: any) {
      this.logger.warn(`syncAppMintInstructions failed: ${err?.message}`);
    }
  }

  /**
   * Initialize workspace with starter files.
   *
   * @param workspacePath  the workspace folder
   * @param options.skipScaffold  when true, only writes CLAUDE.md and skips
   *   the HTML/CSS/JS starter files. Use this when the user provided an
   *   initial description and the AI will scaffold the right framework
   *   (Flutter, React, Next.js, etc.) on its own.
   */
  async initializeWorkspace(
    workspacePath: string,
    options: {
      skipScaffold?: boolean;
      kind?: 'app' | 'design';
      generator?: string;
    } = {},
  ): Promise<void> {
    try {
      await fs.ensureDir(workspacePath);

      const kind = options.kind ?? 'app';

      if (kind === 'design') {
        await this.initializeDesignWorkspace(workspacePath, options.generator ?? 'enclosure');
        return;
      }

      // Always sync AppMint + Planner instructions, even on existing
      // workspaces. Idempotent — no-op when up to date. This is how
      // projects created before these features still pick them up.
      await this.syncAppMintInstructions(workspacePath);
      await this.syncPlannerInstructions(workspacePath);
      await this.patchClaudeMdForAppMint(workspacePath);
      await this.patchClaudeMdForPlanner(workspacePath);

      // Check if workspace is empty
      const files = await fs.readdir(workspacePath);
      if (files.length > 0) {
        this.logger.debug('Workspace already has files, skipping initialization');
        return;
      }

      // Create starter files
      const starterFiles = {
        'index.html': `<!DOCTYPE html>
<html lang="en">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <title>My App</title>
    <link rel="stylesheet" href="styles.css" />
    <script src="https://cdn.tailwindcss.com"></script>
  </head>
  <body class="min-h-screen bg-gray-900 text-white flex items-center justify-center">
    <div id="root" class="text-center">
      <h1 class="text-4xl font-bold mb-4">My App</h1>
      <p class="text-gray-400">Edit index.html to get started</p>
    </div>
    <script type="module" src="./main.js"></script>
  </body>
</html>`,
        'main.js': `// Your app code here
console.log('App loaded');`,
        'styles.css': `/* Your custom styles */
body {
  margin: 0;
  font-family: system-ui, -apple-system, sans-serif;
}`,
        'README.md': `# My Vibe Studio Project

This project was created with Vibe Studio.

## Getting Started

Edit the files to build your app!
`,
        'CLAUDE.md': `# Project Rules

## Project Planner (product blueprint)
This project may have a **Project Planner** — a visual + text blueprint of the whole app. Two files live in \`.vibe/\`:

- \`.vibe/planner.json\` — source of truth. Array of \`cards\` (screens, sections, features, backend integrations) and \`edges\` (connections between them). Each card has: id, title, description, type, status (planned/in-progress/done/blocked), tags (often AppMint integration names), position, completedAt.
- \`.vibe/planner.md\` — auto-generated markdown mirror. **Read-only** — do NOT edit this file directly, it gets overwritten on every planner save.

**Before building a screen or feature, READ \`.vibe/planner.md\`** (or the .json) to understand:
- What the user has already designed at the product level
- Which cards depend on each other (edges)
- What backend integrations each card expects (tags)
- Which cards are already marked \`done\` (don't rebuild them)

**When you complete a card, UPDATE its status.** Either:
- Edit \`.vibe/planner.json\` directly: set \`status: "done"\` and add \`completedAt: <ISO timestamp>\` on the matching card, OR
- PUT the whole doc back via \`PUT http://localhost:3750/api/planner/<orgId>/<projectName>\` — that regenerates the .md automatically.

When you START working on a card, mark it \`in-progress\` first so the user can see it in the Planner panel.

**Acceptance Criteria** — each card has \`acceptanceCriteria: { id, text, done }[]\` which defines what "done" means for that card. As you complete work that satisfies a criterion, flip its \`done\` flag to \`true\`. Only mark the card's overall \`status\` as \`done\` when all criteria are checked (or none exist).

**Activity logs** — each card has \`logs: { id, timestamp, level, message }[]\`. **Post a log entry whenever you take a meaningful action on a card** — starting work, finishing a sub-task, encountering a blocker, completing the card. The user watches this feed in the Planner panel's "Logs" tab.

Keep log messages short (1–3 sentences), markdown is supported. Append to the end of the logs array — do not rewrite history. Use \`success\` level when marking criteria done, \`warning\` for blockers that need user input, \`error\` for failures, \`info\` for normal progress updates.

### How to update the planner (prefer these endpoints)

**Append a log** (atomic, no read-modify-write):
\`\`\`bash
curl -X POST http://localhost:3750/api/planner/<orgId>/<projectName>/cards/<cardId>/logs \\
  -H "Content-Type: application/json" \\
  -d '{"level":"info","message":"Started wiring the login form to AppMint auth."}'
\`\`\`

**Flip an acceptance criterion \`done\` flag**:
\`\`\`bash
curl -X PATCH http://localhost:3750/api/planner/<orgId>/<projectName>/cards/<cardId>/criteria/<acId> \\
  -H "Content-Type: application/json" \\
  -d '{"done": true}'
\`\`\`

**Patch a card** (partial update — status, collapsed, title, etc.):
\`\`\`bash
curl -X PATCH http://localhost:3750/api/planner/<orgId>/<projectName>/cards/<cardId> \\
  -H "Content-Type: application/json" \\
  -d '{"status":"in-progress"}'
\`\`\`

**Replace the whole planner doc** (for bulk edits — adding many cards, restructuring):
\`\`\`bash
curl -X PUT http://localhost:3750/api/planner/<orgId>/<projectName> \\
  -H "Content-Type: application/json" \\
  -d @planner-doc.json
\`\`\`

**Read the current planner**:
\`\`\`bash
curl http://localhost:3750/api/planner/<orgId>/<projectName>
\`\`\`

The orgId and projectName come from the workspace — they're part of the workspace path, and the user will usually tell you in the chat prompt.

### Card schema (for writes)

When creating a new card, use this shape (all fields except \`id\` and \`title\` can be omitted and will default):

\`\`\`json
{
  "id": "<8-char random>",
  "title": "Login Screen",
  "description": "Email + password login with validation. Uses AppMint \`/profile/user/signin\`.",
  "type": "screen",
  "status": "planned",
  "tags": ["auth"],
  "acceptanceCriteria": [
    { "id": "<random>", "text": "User can log in with valid credentials", "done": false },
    { "id": "<random>", "text": "Invalid credentials show an inline error", "done": false }
  ],
  "files": [],
  "logs": [],
  "position": { "x": 200, "y": 150 }
}
\`\`\`

Valid \`type\` values: \`screen\`, \`section\`, \`feature\`, \`backend\`, \`note\`.
Valid \`status\` values: \`planned\`, \`in-progress\`, \`done\`, \`blocked\`.
Note-type cards hide acceptance criteria in the UI — they're pure reference.

### Helping a non-developer plan their project

When the user asks you to help plan their project (or clicks the "Let Claude plan this" button), you'll receive a prompt asking you to drive a planning conversation. Steps:

1. **Read \`.vibe/planner.md\`** first — it's the human-readable mirror of the plan. If it's empty the user hasn't started planning; otherwise build on what's there.
2. **Ask 3–5 clarifying questions** about what they want to build. Aim for: who is the user, what problem does it solve, what are the 2–3 most important screens/flows, do they need auth / data storage / payments / file uploads (AppMint can handle all of these — see \`.vibe/appmint-api.md\`).
3. **Propose a card set** covering: screens (one per page), sections (reusable regions), features (user flows), backend integrations (AppMint services), and notes (design decisions, research). Tag backend cards with the AppMint services they use.
4. **Write acceptance criteria** per card — 2–5 bullet points of "what must be true for this to be done." Plain language, not technical jargon.
5. **Layout**: position cards left-to-right in the rough order a user would traverse them. Leave ~320px horizontal and 200px vertical between cards.
6. **Save** the plan with a single \`PUT\` of the whole doc (easier than many POSTs for the initial creation).
7. **Log a first entry** on the first card so the user sees activity in the Logs tab.

The user may not be a developer — explain trade-offs in plain language, ask follow-ups if anything is vague, and suggest sensible defaults. Don't write code at this stage — this is planning only.

If \`.vibe/planner.json\` doesn't exist yet, the user hasn't opened the Planner panel. Don't fabricate one — just build what they asked for directly.

## AppMint Backend (default for ALL backend features)
This workspace ships with **AppMint AppEngine** as the default backend. When the user asks for ANY of:
- Login / signup / sign-in / sign-out / sessions
- 2FA / MFA / OTP / forgot password
- Save data / load data / database / collections / records
- User profiles / accounts / roles / permissions
- File uploads / images / attachments
- Blog / posts / pages / CMS
- Forms / submissions
- Products / store / cart / orders / checkout
- Events / RSVPs
- Messages / email / notifications
- Wallets / payouts / affiliates / membership tiers

…the answer is almost always **use AppMint AppEngine**. Do NOT generate Firebase, Supabase, custom Express servers, or hand-rolled auth.

### How to get AppMint docs (live, always fresh)

**Step 1 — hit the discovery endpoint first.** AppMint exposes live topic-scoped docs that reflect the current state of the AppEngine:

\`\`\`bash
# Production (default)
curl https://appengine.appmint.io/discover/list

# Local dev (only if the user told you they're running AppMint locally)
curl http://localhost:3300/discover/list
\`\`\`

The response lists every topic file: \`00-index\`, \`01-auth\`, \`02-data\`, \`03-sites\`, \`04-storefront\`, \`05-crm\`, \`09-sales-channels\`, \`11-client\`.

**Step 2 — fetch only the topic files you need** for the feature you're building:
\`\`\`bash
curl https://appengine.appmint.io/discover/01-auth       # signin, signup, sessions, 2FA
curl https://appengine.appmint.io/discover/02-data       # collections, records, queries
curl https://appengine.appmint.io/discover/04-storefront # products, cart, checkout, orders
curl https://appengine.appmint.io/discover/11-client     # client-side SDK usage
\`\`\`

Each returns a complete markdown doc with endpoints, schemas, curl examples, and gotchas for that topic. Use the discovery endpoint as the source of truth for endpoint paths and payload shapes — do not guess.

**Step 3 — for exact endpoint signatures, check Swagger.** AppMint exposes a full Swagger UI + OpenAPI spec:

\`\`\`bash
# Production — browsable UI
open https://appengine.appmint.io/documentation

# OpenAPI JSON (try this for machine-readable spec)
curl https://appengine.appmint.io/documentation/json
\`\`\`

Use Swagger when you need the exact path, query params, request body shape, response schema, or HTTP status codes for an endpoint. The discovery files are narrative docs; Swagger is the canonical API contract.

**Prefer order when checking how something works:**
1. **Discovery endpoint** (\`/discover/list\` + topic file) — narrative docs, examples, workflows
2. **Swagger** (\`/documentation\`) — exact endpoint signatures
3. **\`.vibe/appmint-api.md\`** — embedded offline fallback

**Step 4 — fall back to \`.vibe/appmint-api.md\`** only when both the discovery endpoint and Swagger are unreachable (offline, network error) or the user explicitly says to use embedded docs. It's the full embedded reference synced to the workspace on every open but may lag behind what's live on the AppEngine.

If none of the three sources is reachable, stop and tell the user.

## HTML Element IDs
- Every HTML element must have a unique, descriptive \`id\` attribute (e.g. \`id="hero-heading"\`, \`id="nav-bar"\`, \`id="pricing-card-1"\`).
- When modifying existing elements, preserve their \`id\` attributes.
- When creating new elements, always add a meaningful \`id\`.

## Project Types
This workspace runs in Vibe Studio. You can build any type of project:

### HTML Project (default)
- Just edit index.html, styles.css, main.js directly.
- Use CDN links for libraries (e.g. Tailwind CSS, Alpine.js).
- The preview renders index.html with inlined local CSS/JS.

### React Project
- Run \`npm create vite@latest . -- --template react\` to initialize.
- Or create package.json with react + vite dependencies.
- The dev server will be started automatically via \`npx vite\`.

### Next.js Project
- Run \`npx create-next-app@latest . --use-npm\` to initialize.
- The dev server will be started automatically via \`npx next dev\`.

### Flutter Web Project
- Run \`flutter create .\` to initialize.
- The dev server will be started automatically via \`flutter run -d web-server\`.

### Vue Project
- Run \`npm create vite@latest . -- --template vue\` to initialize.
- The dev server will be started automatically via \`npx vite\`.

### Node.js / Express Project
- Create package.json with a \`start\` or \`dev\` script.
- The server will be started automatically via \`npm start\`.
- Use \`process.env.PORT\` (injected by Vibe Studio) as the listen port.
- **CRITICAL:** If using \`helmet()\`, disable \`frameguard\` and \`contentSecurityPolicy\` so the Vibe Studio preview iframe can embed the server:
  \`\`\`js
  app.use(helmet({ frameguard: false, contentSecurityPolicy: false }));
  \`\`\`
  Without this, the preview shows "localhost refused to connect" because \`X-Frame-Options: SAMEORIGIN\` blocks cross-port iframes.

## Important
- When converting from HTML to a framework project, tell the user what you're doing.
- Always create a valid package.json (or pubspec.yaml for Flutter) with all required dependencies.
- The workspace detects project type automatically from these files:
  - \`pubspec.yaml\` → Flutter
  - \`package.json\` with \`next\` → Next.js
  - \`package.json\` with \`vue\` → Vue
  - \`package.json\` with \`react\` → React
  - \`package.json\` with start/dev script → Node
  - \`index.html\` only → HTML (no server needed)
- After creating a framework project, the user needs to click "Start Dev Server" in the preview panel.

## VS Selector Script
The project's index.html includes a loader: \`<script src=".../api/vs-selector.js" defer></script>\`
- This enables the visual element selector in the preview.
- **NEVER remove this script tag from index.html.**
- If you create a new index.html or replace it, always include this script tag before \`</head>\`.
- If you notice it's missing, add it back: \`<script src="/api/vs-selector.js" defer></script>\`

## Git workflows
The user can ask you to push their project to GitHub or GitLab. They may give you a remote URL and a Personal Access Token. When they do:

1. **Initialize the repo if needed.** If \`.git\` doesn't exist, run \`git init -b main\` and configure identity:
   \`\`\`bash
   git config user.email "studio@vibe.local"
   git config user.name "Vibe Studio"
   \`\`\`
2. **Set the remote.** Use \`git remote add origin <URL>\` (or \`git remote set-url origin <URL>\` if it already exists).
3. **Stage and commit.** \`git add -A && git commit -m "<message>"\`. If the user didn't give a message, write a concise conventional-commit-style one based on the diff.
4. **Push with the token inline.** Build the URL as \`https://x-access-token:<TOKEN>@<host>/<owner>/<repo>.git\` and run \`git push <inline-url> HEAD:main\`. **Never write the token to disk** — don't store it in \`.git/config\`, don't echo it back to the user, don't put it in any committed file.
5. **Confirm.** Run \`git log --oneline -1\` and report the new commit hash.

### Critical: never attempt a push without a token
If the user asks you to push to a remote and **no Personal Access Token** is in the request, **STOP immediately and ask for one.** Do NOT try \`git push\` with the user's local credentials, do NOT try interactive auth, do NOT speculate about which user account the system might be configured as. The push will fail with a confusing "permission denied" error and waste a turn.

The right response when the token is missing:
> "I need a Personal Access Token to push to <repo>. Please paste it in the GitHub drawer (the key icon in the top toolbar) and click 'Let Claude do the setup' again — I'll handle the rest from there."

Only after the user provides a token (it'll be in the next prompt) should you attempt the push, and use it via inline URL auth as described above.

### Auth failures during push
If \`git push\` returns "Authentication failed", "permission denied", or "could not read Username", the token is missing or wrong. Stop, tell the user the token didn't work, and ask them to verify scope/permissions. Don't loop on retries.

### Commit-message-only requests
If the user asks for a commit message without doing anything else, run \`git status\` and \`git diff --stat\` (and \`git diff\` for small changes), then reply with **only** the commit message text — no markdown, no quotes, no preamble. Subject line under 72 chars, optional body after a blank line.

## Personal Access Tokens
- GitHub: https://github.com/settings/tokens?type=beta — fine-grained PAT with read & write to "Contents".
- GitLab: https://gitlab.com/-/user_settings/personal_access_tokens — \`write_repository\` scope.

The user retains the token in their browser; you only see it for the duration of one task. Treat it as secret.

## Deploying

See \`.vibe/appmint-api.md\` §7. Summary: no SpinForge CLI exists; deploys go through the Launch drawer's Deploy button or a single curl to \`$SESSION_MANAGER_URL/api/deploy/...\`. Never fabricate deploy progress.
`,
      };

      // When the user described what they want at create time, skip the
      // HTML scaffold so the AI can pick the right framework. Always write
      // CLAUDE.md though — it's the project rules guide.
      const filesToWrite = options.skipScaffold
        ? { 'CLAUDE.md': starterFiles['CLAUDE.md'] }
        : starterFiles;

      for (const [fileName, content] of Object.entries(filesToWrite)) {
        await fs.writeFile(path.join(workspacePath, fileName), content, 'utf-8');
      }

      this.logger.info(
        `Workspace initialized: ${workspacePath}${options.skipScaffold ? ' (no scaffold)' : ''}`,
      );
    } catch (error) {
      this.logger.error('Failed to initialize workspace:', error);
      throw error;
    }
  }

  /**
   * Initialize a design-kind workspace. Writes:
   *   .design/schema.json    — starter parametric schema for the generator
   *   .design/README.md      — points at the schema + generator
   *   CLAUDE.md              — schema-only rules (per-turn imprint covers more)
   *
   * No HTML / package.json / dev-server scaffolding. Design projects are not
   * runnable programs; the mesh is rendered in-browser from the schema.
   */
  private async initializeDesignWorkspace(
    workspacePath: string,
    generator: string,
  ): Promise<void> {
    const files = await fs.readdir(workspacePath);
    if (files.length > 0) {
      this.logger.debug('Design workspace already has files, skipping initialization');
      return;
    }

    const starterSchema = defaultDesignSchema(generator);
    const designDir = path.join(workspacePath, '.design');
    await fs.ensureDir(designDir);
    await fs.writeJson(path.join(designDir, 'schema.json'), starterSchema, { spaces: 2 });
    await fs.writeFile(
      path.join(designDir, 'README.md'),
      `# Design Workspace\n\n` +
        `This is a parametric 3D project (not a runnable program).\n\n` +
        `- \`.design/schema.json\` — the parametric schema. **Source of truth.** Editing this regenerates the mesh in the viewport.\n` +
        `- Generator: \`${generator}\` (deterministic mesh builder on the frontend)\n` +
        `- Exports (GLB / STL / OBJ) go to \`.design/exports/\` when the user clicks Export.\n\n` +
        `Do not write Three.js code in this workspace. The viewport handles rendering.\n`,
      'utf-8',
    );

    await fs.writeFile(
      path.join(workspacePath, 'CLAUDE.md'),
      designKindClaudeMd(generator),
      'utf-8',
    );

    this.logger.info(`Design workspace initialized: ${workspacePath} (generator=${generator})`);
  }

  /**
   * Resolve and validate file path within workspace
   */
  private resolvePath(workspacePath: string, filePath: string): string {
    // Normalize and resolve the path
    const normalizedPath = path.normalize(filePath).replace(/^(\.\.[/\\])+/, '');
    const fullPath = path.resolve(workspacePath, normalizedPath);

    // Security: ensure path is within workspace
    if (!fullPath.startsWith(path.resolve(workspacePath))) {
      throw new Error('Path traversal not allowed');
    }

    return fullPath;
  }

  /**
   * Get language identifier for file
   */
  private getLanguage(filePath: string): string {
    const ext = path.extname(filePath).toLowerCase();
    const languageMap: Record<string, string> = {
      '.ts': 'typescript',
      '.tsx': 'typescript',
      '.js': 'javascript',
      '.jsx': 'javascript',
      '.json': 'json',
      '.html': 'html',
      '.css': 'css',
      '.scss': 'scss',
      '.less': 'less',
      '.md': 'markdown',
      '.py': 'python',
      '.rs': 'rust',
      '.go': 'go',
      '.java': 'java',
      '.c': 'c',
      '.cpp': 'cpp',
      '.h': 'c',
      '.hpp': 'cpp',
      '.yaml': 'yaml',
      '.yml': 'yaml',
      '.xml': 'xml',
      '.sql': 'sql',
      '.sh': 'shell',
      '.bash': 'shell',
      '.zsh': 'shell',
      '.txt': 'plaintext',
    };
    return languageMap[ext] || 'plaintext';
  }

  /**
   * Build a self-contained HTML preview by reading index.html and inlining local CSS/JS.
   * Remote URLs (CDNs) are left as-is since the browser can fetch them directly.
   */
  async buildPreview(
    workspacePath: string,
    entryFile: string = 'index.html',
    previewBase?: string,
  ): Promise<{ html: string; title: string }> {
    const fullPath = this.resolvePath(workspacePath, entryFile);

    if (!await fs.pathExists(fullPath)) {
      return {
        html: `<!DOCTYPE html><html><head><title>No Preview</title></head>
<body style="margin:0;display:flex;align-items:center;justify-content:center;height:100vh;font-family:system-ui,sans-serif;background:#fafafa;color:#888">
<div style="text-align:center">
<p style="font-size:14px;margin:0">No <code>${entryFile}</code> found</p>
<p style="font-size:12px;margin:8px 0 0;opacity:0.6">Add an ${entryFile} to your project to preview it here</p>
</div></body></html>`,
        title: 'No Preview',
      };
    }

    let html = await fs.readFile(fullPath, 'utf-8');
    let title = '';

    // Extract title
    const titleMatch = html.match(/<title>(.*?)<\/title>/i);
    if (titleMatch) {
      title = titleMatch[1];
    }

    // Inline local CSS: <link rel="stylesheet" href="styles.css">
    html = await this.inlineLocalCSS(html, workspacePath, path.dirname(entryFile));

    // Inline local JS: <script src="main.js"></script>
    html = await this.inlineLocalJS(html, workspacePath, path.dirname(entryFile));

    // Inline local images as data URIs: <img src="logo.png">
    // Media is NOT inlined when we can point the document at the live preview
    // route. Data-URI inlining only ever matched `<img src>` with a handful of
    // extensions, so everything else silently broke: <video>/<audio>/<source>,
    // poster frames, srcset, favicons, CSS url(), fonts, and anything a script
    // requests at runtime. A single <base> fixes all of them at once, because
    // the browser resolves each relative URL against a real HTTP origin — and
    // it keeps multi-megabyte base64 out of the socket payload.
    //
    // Falls back to inlining images only when no base is available, so a caller
    // without a public origin still gets pictures.
    if (previewBase) {
      html = this.injectPreviewBase(html, previewBase);
    } else {
      html = await this.inlineLocalImages(html, workspacePath, path.dirname(entryFile));
    }

    // Inline the selector script directly (srcdoc has no server for relative URLs)
    html = await this.inlineSelectorScript(html);

    return { html, title };
  }

  /**
   * Inline the VS selector script directly into the HTML.
   * Used for srcdoc preview where relative URLs don't work.
   */
  private selectorJsCache: string | null = null;

  private async getSelectorJs(): Promise<string> {
    if (this.selectorJsCache) return this.selectorJsCache;
    const paths = [
      path.join(process.cwd(), 'dist', 'templates', 'vs-selector.js'),
      path.join(process.cwd(), 'src', 'templates', 'vs-selector.js'),
      path.join(process.cwd(), 'templates', 'vs-selector.js'),
    ];
    for (const p of paths) {
      try {
        this.selectorJsCache = await fs.readFile(p, 'utf-8');
        this.logger.info(`Loaded selector script from ${p} (${this.selectorJsCache.length} bytes)`);
        return this.selectorJsCache;
      } catch { /* try next */ }
    }
    this.logger.warn('Could not find vs-selector.js');
    return '';
  }

  private async inlineSelectorScript(html: string): Promise<string> {
    if (html.includes('__vs_selector')) return html;
    const js = await this.getSelectorJs();
    if (!js) return html;

    const scriptTag = '<script>' + js + '</' + 'script>';
    if (html.includes('</body>')) {
      return html.replace('</body>', scriptTag + '\n</body>');
    }
    if (html.includes('</html>')) {
      return html.replace('</html>', scriptTag + '\n</html>');
    }
    return html + scriptTag;
  }

  /**
   * Ensure the selector loader is in a project's actual index.html file.
   * Call this for non-HTML projects (React, Flutter, etc.) so the dev server serves it.
   */
  async ensureSelectorInProject(workspacePath: string, serverUrl: string): Promise<void> {
    const indexPath = path.join(workspacePath, 'index.html');
    if (!await fs.pathExists(indexPath)) return;

    let html = await fs.readFile(indexPath, 'utf-8');
    if (html.includes('vs-selector.js')) return;

    const loaderTag = `<script src="${serverUrl}/api/vs-selector.js" defer></script>`;
    if (html.includes('</head>')) {
      html = html.replace('</head>', loaderTag + '\n</head>');
    } else if (html.includes('</body>')) {
      html = html.replace('</body>', loaderTag + '\n</body>');
    } else {
      html += '\n' + loaderTag;
    }
    await fs.writeFile(indexPath, html, 'utf-8');
    this.logger.info(`Selector loader injected into ${indexPath}`);
  }

  private async inlineLocalCSS(html: string, workspacePath: string, baseDir: string): Promise<string> {
    const linkRegex = /<link\s+[^>]*rel=["']stylesheet["'][^>]*href=["']([^"']+)["'][^>]*\/?>/gi;
    const matches = [...html.matchAll(linkRegex)];

    for (const match of matches) {
      const href = match[1];
      if (this.isRemoteUrl(href)) continue;

      try {
        const cssPath = this.resolvePath(workspacePath, path.join(baseDir, href));
        if (await fs.pathExists(cssPath)) {
          const css = await fs.readFile(cssPath, 'utf-8');
          html = html.replace(match[0], `<style>/* ${href} */\n${css}</style>`);
        }
      } catch {
        // Skip files that can't be read
      }
    }
    return html;
  }

  private async inlineLocalJS(html: string, workspacePath: string, baseDir: string): Promise<string> {
    const scriptRegex = /<script\s+[^>]*src=["']([^"']+)["'][^>]*><\/script>/gi;
    const matches = [...html.matchAll(scriptRegex)];

    for (const match of matches) {
      const src = match[1];
      if (this.isRemoteUrl(src)) continue;

      try {
        const jsPath = this.resolvePath(workspacePath, path.join(baseDir, src));
        if (await fs.pathExists(jsPath)) {
          const js = await fs.readFile(jsPath, 'utf-8');
          html = html.replace(match[0], `<script>/* ${src} */\n${js}</script>`);
        }
      } catch {
        // Skip files that can't be read
      }
    }
    return html;
  }

  /**
   * Point relative URLs at the live workspace route.
   *
   * srcdoc documents have no URL of their own, so a relative `src` resolves
   * against the PARENT page (the studio origin) and 404s. `<base>` gives the
   * document a real origin to resolve against, which is what makes media,
   * fonts and stylesheets load instead of silently failing.
   *
   * Inserted as the first thing in <head> so it precedes every URL it governs —
   * <base> only affects elements that come after it. An existing <base> in the
   * project wins; the author meant it.
   */
  private injectPreviewBase(html: string, previewBase: string): string {
    if (/<base\s[^>]*href=/i.test(html)) return html;

    const tag = `<base href="${previewBase.replace(/"/g, '&quot;')}">`;

    if (/<head[^>]*>/i.test(html)) {
      return html.replace(/<head[^>]*>/i, (m) => `${m}\n    ${tag}`);
    }
    // Fragment with no <head> — put it at the very top so it still applies.
    return `${tag}\n${html}`;
  }

  private async inlineLocalImages(html: string, workspacePath: string, baseDir: string): Promise<string> {
    const imgRegex = /<img\s+[^>]*src=["']([^"']+)["'][^>]*\/?>/gi;
    const matches = [...html.matchAll(imgRegex)];

    const mimeTypes: Record<string, string> = {
      '.png': 'image/png',
      '.jpg': 'image/jpeg',
      '.jpeg': 'image/jpeg',
      '.gif': 'image/gif',
      '.svg': 'image/svg+xml',
      '.webp': 'image/webp',
      '.ico': 'image/x-icon',
    };

    for (const match of matches) {
      const src = match[1];
      if (this.isRemoteUrl(src)) continue;
      if (src.startsWith('data:')) continue;

      try {
        const imgPath = this.resolvePath(workspacePath, path.join(baseDir, src));
        const ext = path.extname(src).toLowerCase();
        const mime = mimeTypes[ext];
        if (!mime) continue;

        if (await fs.pathExists(imgPath)) {
          const data = await fs.readFile(imgPath);
          const base64 = data.toString('base64');
          const dataUri = `data:${mime};base64,${base64}`;
          html = html.replace(match[0], match[0].replace(src, dataUri));
        }
      } catch {
        // Skip files that can't be read
      }
    }
    return html;
  }

  private isRemoteUrl(url: string): boolean {
    return /^(https?:)?\/\//.test(url);
  }

  /**
   * List all projects for an organization
   */
  async listProjects(workspaceBasePath: string, orgId: string): Promise<{
    name: string;
    lastModified: string;
    createdAt?: string;
  }[]> {
    try {
      const orgPath = path.join(workspaceBasePath, orgId);

      // Check if org directory exists
      if (!(await fs.pathExists(orgPath))) {
        return [];
      }

      const entries = await fs.readdir(orgPath, { withFileTypes: true });
      const projects: { name: string; lastModified: string; createdAt?: string }[] = [];

      for (const entry of entries) {
        if (entry.isDirectory() && !entry.name.startsWith('.')) {
          const projectPath = path.join(orgPath, entry.name);
          const stats = await fs.stat(projectPath);

          projects.push({
            name: entry.name,
            lastModified: stats.mtime.toISOString(),
            createdAt: stats.birthtime.toISOString(),
          });
        }
      }

      // Sort by last modified (most recent first)
      projects.sort((a, b) =>
        new Date(b.lastModified).getTime() - new Date(a.lastModified).getTime()
      );

      return projects;
    } catch (error) {
      this.logger.error(`Failed to list projects for org ${orgId}:`, error);
      throw error;
    }
  }
}

// Singleton instance
export const fileService = new FileService();
