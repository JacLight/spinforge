/**
 * Project Identity — `.vibe/project.json`
 *
 * Single, permanent, machine-readable source of truth for a workspace's
 * identity. Written at workspace creation and updated whenever metadata
 * changes (domain attach/detach, framework detected, audience changed).
 *
 * The AI reads this first on every session and the session-manager
 * imprints its key fields into every Claude prompt. Nothing in the
 * workspace should guess orgId or projectName — they come from here.
 *
 * NOT stored here: anything secret (tokens, API keys, partner keys).
 * NOT stored here: anything that belongs to AppMint as source of truth
 * and would go stale (e.g. live product lists). `domains` is cached
 * because it's small, rarely changing, and frequently referenced.
 */
import fs from 'fs-extra';
import * as path from 'path';
import { Logger } from '../utils/logger.js';

const logger = new Logger('ProjectIdentity');

export type AppAudience = 'customer' | 'staff';

/**
 * Top-level category of the workspace. Drives scaffold, imprint, preview surface,
 * and export pipeline. Set at creation, never mutated.
 *   "app"    — runnable program (web, mobile, server). Default for back-compat.
 *   "design" — parametric 3D model. Schema in `.design/`, rendered in viewport.
 */
export type ProjectKind = 'app' | 'design';

export interface ProjectOwner {
  email: string;
  /** "builder" = the Vibe Studio user who owns this workspace. */
  type: 'builder';
}

export interface ProjectIdentity {
  /** Schema version so future readers can migrate safely. */
  schemaVersion: 1;
  orgId: string;
  projectName: string;
  owner: ProjectOwner | null;
  kind: ProjectKind;
  /**
   * Who the app is for.
   *   "customer" — end-users / consumers (default for ~all apps built here)
   *   "staff"    — internal AppMint staff tool (rare; must be explicit)
   * Only meaningful when kind === "app".
   */
  appAudience: AppAudience;
  /**
   * For kind="app": e.g. "static", "vite-react", "next", "flutter-web".
   * For kind="design": always null (use `generator` instead).
   */
  framework: string | null;
  /**
   * For kind="design": the parametric generator driving this workspace
   * (e.g. "enclosure", "drone_frame", "bracket").
   * For kind="app": always null.
   */
  generator: string | null;
  /** Custom domains attached to this dev env on AppMint. Cached copy. */
  domains: string[];
  createdAt: string;
  updatedAt: string;
}

function identityPath(workspacePath: string): string {
  return path.join(workspacePath, '.vibe', 'project.json');
}

function makeDefault(orgId: string, projectName: string, kind: ProjectKind = 'app'): ProjectIdentity {
  const now = new Date().toISOString();
  return {
    schemaVersion: 1,
    orgId,
    projectName,
    owner: null,
    kind,
    appAudience: 'customer',
    framework: null,
    generator: null,
    domains: [],
    createdAt: now,
    updatedAt: now,
  };
}

/**
 * Fill in fields that older project.json files may be missing. Pure;
 * does not write — the next ensure()/update() will persist the migration.
 */
function applyDefaults(parsed: any): ProjectIdentity {
  return {
    ...parsed,
    kind: parsed.kind ?? 'app',
    generator: parsed.generator ?? null,
  };
}

export class ProjectIdentityService {
  /** Read the project identity, or null if the file doesn't exist yet. */
  async read(workspacePath: string): Promise<ProjectIdentity | null> {
    const p = identityPath(workspacePath);
    try {
      const raw = await fs.readFile(p, 'utf-8');
      const parsed = JSON.parse(raw);
      if (parsed?.schemaVersion !== 1) {
        logger.warn(`project.json at ${p} has unknown schemaVersion, ignoring`);
        return null;
      }
      return applyDefaults(parsed);
    } catch {
      return null;
    }
  }

  /**
   * Ensure `.vibe/project.json` exists with at least the base fields. If
   * present, updates only what changed. Returns the current identity.
   */
  async ensure(
    workspacePath: string,
    opts: {
      orgId: string;
      projectName: string;
      owner?: ProjectOwner | null;
      /** Only honored on first creation; existing identities keep their kind. */
      kind?: ProjectKind;
      /** Only honored on first creation. Pairs with kind="design". */
      generator?: string | null;
    },
  ): Promise<ProjectIdentity> {
    const existing = await this.read(workspacePath);
    const now = new Date().toISOString();
    let next: ProjectIdentity;

    if (!existing) {
      const kind = opts.kind ?? 'app';
      next = {
        ...makeDefault(opts.orgId, opts.projectName, kind),
        owner: opts.owner ?? null,
        generator: kind === 'design' ? (opts.generator ?? null) : null,
      };
    } else {
      next = {
        ...existing,
        orgId: opts.orgId,
        projectName: opts.projectName,
        owner: opts.owner ?? existing.owner,
        updatedAt: now,
      };
    }

    await this.write(workspacePath, next);
    return next;
  }

  /** Patch a subset of the identity. Merges; does NOT replace the whole file.
   *  `kind` is intentionally excluded — it is immutable after creation. */
  async update(
    workspacePath: string,
    patch: Partial<
      Pick<ProjectIdentity, 'owner' | 'appAudience' | 'framework' | 'generator' | 'domains'>
    >,
  ): Promise<ProjectIdentity | null> {
    const existing = await this.read(workspacePath);
    if (!existing) return null;
    const next: ProjectIdentity = {
      ...existing,
      ...patch,
      updatedAt: new Date().toISOString(),
    };
    await this.write(workspacePath, next);
    return next;
  }

  private async write(workspacePath: string, identity: ProjectIdentity): Promise<void> {
    const p = identityPath(workspacePath);
    try {
      await fs.ensureDir(path.dirname(p));
      await fs.writeJson(p, identity, { spaces: 2 });
      logger.info(`project.json written: ${p}`);
    } catch (err: any) {
      logger.warn(`project.json write failed at ${p}: ${err?.message}`);
    }
  }
}

export const projectIdentityService = new ProjectIdentityService();
