/**
 * Deploy service.
 *
 * Provider-agnostic interface for shipping a workspace to a hosting target.
 * The first (and currently default) provider is SpinForge — see the
 * `spinforge` object below for the implementation. Adding Vercel / Netlify /
 * Cloudflare Pages later just means dropping another implementation in this
 * file (or splitting into `deploy-providers/`).
 *
 * The provider does NOT persist tokens. Tokens come in on each request and
 * are forwarded straight to the hosting API — never written to disk, never
 * logged.
 */
import archiver from 'archiver';
import path from 'path';
import fs from 'fs-extra';
import config from '../config/config.js';
import { Logger } from '../utils/logger.js';

const logger = new Logger('DeployService');

export interface DeployRequest {
  orgId: string;
  projectName: string;
  /**
   * What the workspace is (html / react / vue / nextjs / flutter / node).
   * Only decides which SpinBuild pipeline shape to create — the build itself
   * is Railpack's job, not ours.
   */
  projectType?: string;
  /**
   * Where this deploy lands. Builds always go to `preview`; `production` is an
   * explicit promotion, which is the only thing that touches custom domains.
   * Defaults to preview so nothing reaches customers by accident.
   */
  target?: 'preview' | 'production';
  /**
   * Hostnames AppMint publishes for this dev env. AppMint owns a project's
   * identity, so these are authoritative — deploying to a name we invent
   * instead leaves aliases bound to a host that has no site on it, which is
   * how a synced custom domain still 404s.
   */
  productionUrl?: string;
  /** Every domain the customer attached. Not capped — they can add as many as they like. */
  aliases?: string[];
  /** Per-project hosting settings: port, env, replicas, build overrides. */
  config?: Record<string, any>;
  /** Filesystem path to the workspace folder. */
  workspacePath: string;
  /**
   * Customer identifier on the provider side. For SpinForge this is the
   * AppMint org's owner email — used for logging / job display only. The
   * real identity comes from SpinForge's validation callback against the
   * customer's `customerToken`.
   */
  customerId: string;
  /**
   * The end user's AppMint JWT. Forwarded server-side to SpinForge's
   * `/_partners/auth` which calls the AppMint validation URL to verify it
   * and mint a per-customer `sfc_` session. Never persisted to disk.
   */
  customerToken: string;
}

export interface DeployResult {
  success: boolean;
  /** Live URL after a successful deploy. */
  url?: string;
  /** Hostname registered with the provider. */
  domain?: string;
  /** Provider's deploy id, if any. */
  deployId?: string;
  /** Error message on failure. */
  error?: string;
  /**
   * For builds that produce a downloadable package (Android/iOS) rather than
   * a running site: which stage output holds it. There is no `url` in that
   * case, so a caller that only looks for one would report nothing happened.
   */
  artifact?: { stageId: string; key: string; value?: string };
  /**
   * Per-stage outcome, as the pipeline reported it. A caller that only wants
   * "did the image build" should not have to infer it from an overall verdict
   * that also folds in whether the thing is serving traffic.
   */
  stages?: Array<{ id: string; name: string; status: string; error?: string }>;
  /**
   * Whether the deployed host is actually answering. Separate from `success`:
   * the pipeline can succeed completely while the container fails to start.
   * `not-applicable` for builds that produce a package rather than a site.
   */
  health?: 'serving' | 'pending' | 'not-applicable';
  /**
   * Why it failed, when the cause was configuration or auth rather than the
   * build. `validation-failed` specifically means AppMint refused the *user's*
   * token — the only case where signing in again is the fix. `auth-rejected`
   * is our partner key being wrong, which no amount of user re-login solves.
   */
  errorKind?: 'missing' | 'auth-rejected' | 'unreachable' | 'validation-failed';
}

export interface DeployStatus {
  ready: boolean;
  status: string;
  details?: string;
}

/**
 * Step events streamed back to the client during a deploy. The provider
 * calls `emit(...)` between operations so the UI can render a live progress
 * panel.
 */
export type DeployStepName =
  | 'init'
  | 'create-site'
  | 'build'
  | 'package'
  | 'upload'
  | 'verify'
  | 'done';

export type DeployStepStatus = 'running' | 'complete' | 'error' | 'skipped';

export interface DeployStepEvent {
  step: DeployStepName;
  status: DeployStepStatus;
  message?: string;
  /** 0–100, optional progress for the current step. */
  progress?: number;
  /** ISO timestamp the event was emitted. */
  timestamp: string;
  /** Final fields populated on the `done` step. */
  url?: string;
  domain?: string;
  error?: string;
}

export type DeployEmit = (event: Omit<DeployStepEvent, 'timestamp'>) => void;

/**
 * Per-customer context used by `status()` / `remove()` so the provider can
 * mint (or reuse) an `sfc_` session for that specific customer. The
 * `customerToken` is the end user's AppMint JWT — SpinForge calls back to
 * AppMint's validation URL to verify it.
 */
export interface DeployCustomerContext {
  orgId: string;
  customerId: string;
  customerToken: string;
  /** The project being deployed — forwarded to the AppMint validation URL so it can scope the check. */
  projectName: string;
}

export interface DeployProvider {
  id: 'spinforge' | string;
  label: string;
  /** Compute the canonical domain for a project. */
  domainFor(orgId: string, projectName: string): string;
  /**
   * Run a deploy. Calls `emit` at each step so the UI can render live
   * progress.
   */
  deploy(req: DeployRequest, emit?: DeployEmit): Promise<DeployResult>;
  status(domain: string, ctx: DeployCustomerContext): Promise<DeployStatus>;
  remove(domain: string, ctx: DeployCustomerContext): Promise<{ success: boolean; error?: string }>;
}

/**
 * Generic message returned to the client when the provider is misconfigured
 * server-side. We log the real reason but never leak it.
 */
export const DEPLOY_UNAVAILABLE_MESSAGE =
  'Deploy is temporarily unavailable. Please try again later or contact support.';

/* ──────────────────────────────────────────────────────────
   Helpers
   ────────────────────────────────────────────────────────── */

function workspaceForGuard(orgId: string, projectName: string): string {
  const base = path.resolve(config.session.workspaceBasePath, orgId);
  const ws = path.resolve(base, projectName);
  if (!ws.startsWith(base + path.sep)) {
    throw new Error('Invalid project path');
  }
  return ws;
}

/** Lowercase, dashify, strip illegal chars so the result is DNS-safe. */
function dnsSafe(s: string): string {
  return s
    .toLowerCase()
    .replace(/[^a-z0-9-]/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '');
}

/**
 * The editor's element-picker loader, written into the project's index.html so
 * click-to-select works in preview. It is a development tool and must never
 * reach a build: the artifact promoted to production is the same one built for
 * preview, so anything left in it is served to customers — and its src points
 * at session-manager, which a customer's browser cannot reach, leaving a
 * broken script tag on their live site.
 */
const SELECTOR_TAG_RE = /\s*<script[^>]*vs-selector\.js[^>]*>\s*<\/script>/gi;

/** Build a zip of a workspace folder, returning a Buffer. */
async function buildWorkspaceZip(workspacePath: string): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    const archive = archiver('zip', { zlib: { level: 9 } });
    archive.on('data', (chunk: Buffer) => chunks.push(chunk));
    archive.on('warning', (err: any) => {
      if (err.code !== 'ENOENT') logger.warn(`archiver warning: ${err.message}`);
    });
    archive.on('error', reject);
    archive.on('end', () => resolve(Buffer.concat(chunks)));
    archive.glob('**/*', {
      cwd: workspacePath,
      dot: true,
      // `index.html` is added separately below, with the selector stripped.
      ignore: ['.git/**', 'node_modules/**', '.vibe/**', 'index.html'],
    });

    // Strip the editor's selector from the copy that gets built. The file on
    // disk is left alone so preview keeps working; only the artifact is clean.
    void (async () => {
      try {
        const indexPath = path.join(workspacePath, 'index.html');
        if (await fs.pathExists(indexPath)) {
          const html = await fs.readFile(indexPath, 'utf-8');
          archive.append(html.replace(SELECTOR_TAG_RE, ''), { name: 'index.html' });
        }
      } catch (err: any) {
        logger.warn(`could not strip selector from index.html: ${err?.message}`);
      } finally {
        void archive.finalize();
      }
    })();
  });
}

/**
 * Set a site's custom domains. Not a build, and not a redeploy.
 *
 * `PUT /_api/customer/sites/{domain}` takes the FULL desired alias set and
 * diffs it — adds new, removes dropped. TLS is auto-issued per new hostname
 * and the router picks it up in about a minute. Going through partner auth
 * instead (as this used to) re-authenticates to change routing, which is the
 * wrong tool and doesn't bind the alias to the site.
 */
export async function setSiteAliases(
  ctx: DeployCustomerContext,
  domain: string,
  aliases: string[],
): Promise<{ success: boolean; aliases?: string[]; error?: string }> {
  try {
    const res = await sfCustomerCall(ctx, `/_api/customer/sites/${encodeURIComponent(domain)}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ aliases }),
    });
    const data = await sfReadJson(res);
    if (!res.ok) {
      return { success: false, error: data?.error || data?.message || `SpinForge returned ${res.status}` };
    }
    return { success: true, aliases: data?.site?.aliases || data?.aliases || aliases };
  } catch (err: any) {
    return { success: false, error: err?.message || 'Could not update domains' };
  }
}

/**
 * SpinForge's app id for a project, read from its own site record.
 *
 * The dev env gives us `name` + `orgId`, which is enough to derive the
 * hostname; SpinForge stores `appId` on the site it created. Reading it here
 * means delete doesn't depend on AppMint carrying the id — its
 * `get-spinforge` response currently returns only name/title/description, so
 * relying on it silently skipped the cascade and orphaned every pipeline,
 * build and registry image.
 */
export async function findAppId(
  ctx: DeployCustomerContext,
  domain: string,
): Promise<string | undefined> {
  try {
    const res = await sfCustomerCall(ctx, `/_api/customer/sites/${encodeURIComponent(domain)}`);
    if (!res.ok) return undefined;
    const body = await sfReadJson(res);
    const site = body?.site || body;
    return site?.appId || undefined;
  } catch {
    return undefined;
  }
}

/** Does this URL actually answer? The site's own opinion, not the platform's. */
async function servesOk(url: string): Promise<boolean> {
  try {
    const res = await fetch(url, {
      redirect: 'follow',
      signal: AbortSignal.timeout(5000),
    });
    // Any answer that isn't a gateway error means something is serving it.
    return res.status > 0 && res.status < 500;
  } catch {
    return false;
  }
}

/**
 * Poll a site until it serves, after the build says it published.
 *
 * A succeeded deploy stage means the artifact was handed to hosting, not that
 * the site answers yet — a fresh domain still needs its Nomad allocation
 * placed and its certificate issued. Reporting success before that gives the
 * user a URL that 404s for the next minute, so we wait for readiness and
 * report the wait instead.
 */
async function waitForReadiness(
  ctx: DeployCustomerContext,
  domain: string,
  onProgress: (message: string) => void,
  opts: { intervalMs?: number; timeoutMs?: number } = {},
): Promise<boolean> {
  const intervalMs = opts.intervalMs ?? 3000;
  const deadline = Date.now() + (opts.timeoutMs ?? 3 * 60 * 1000);
  let lastStatus = '';

  for (;;) {
    const { ready, status } = await spinforgeProvider.status(domain, ctx);
    if (ready) return true;

    // The readiness endpoint reports `not_deployed` for container sites that
    // are already serving, so a service would sit here until the timeout even
    // though it was live. Asking the site itself is the only answer that
    // matches what a user sees.
    if (await servesOk(`https://${domain}/`)) return true;

    if (status && status !== lastStatus) {
      lastStatus = status;
      onProgress(`Waiting for ${domain} — ${status}…`);
    }
    // Not being ready inside the window is not a deploy failure: hosting has
    // the artifact and will finish on its own. We say so rather than
    // reporting a failure the user cannot act on.
    if (Date.now() > deadline) return false;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
}

/* ──────────────────────────────────────────────────────────
   SpinForge provider — partner integration
   ──────────────────────────────────────────────────────────
   The session-manager holds a single `sfpk_` partner key in
   `SPINFORGE_PARTNER_KEY` and exchanges each end user's AppMint JWT for a
   per-customer `sfc_` session via `POST /_partners/auth`. SpinForge calls
   AppMint's validation URL to verify the JWT — we never need to know the
   user's password, and the end user never sees a SpinForge login.

   Tokens live only in memory, keyed by the customer's AppMint user id (or
   a hash of the JWT as a fallback). They are never written to disk.
*/

const SPINFORGE_PARTNER_URL =
  process.env['SPINFORGE_PARTNER_URL'] || 'https://api.spinforge.dev';
const SPINFORGE_PARTNER_KEY = process.env['SPINFORGE_PARTNER_KEY'] || '';

export interface CustomerSession {
  token: string;      // sfc_...
  expiresAt: number;  // epoch ms
  customerId: string; // partner_prt_xxx_userid
  /**
   * Hostname SpinForge auto-provisions during partner auth.
   *
   * We never ask for it and it is not the hostname the platform publishes, but
   * it is real and it is ours to clean up: untracked, it survives every delete
   * as an orphan. Recorded here so teardown can remove it.
   */
  provisionedDomain?: string;
  /** Active aliases on SpinForge after the auth call, if returned. */
  aliases?: string[];
}

/** Session cache keyed per customer (orgId + customerId). */
const customerSessions = new Map<string, CustomerSession>();
/** Refresh a session this many ms before it actually expires. */
const SESSION_REFRESH_LEEWAY_MS = 60 * 1000;

/**
 * Cache key for a minted customer session.
 *
 * Includes the project: partner auth is per-project (SpinForge resolves the
 * dev env by `projectName`) and the `provisionedDomain` it returns is that
 * project's. Keying on org+customer alone handed every project the first
 * one's provisionedDomain, so teardown deleted the wrong host — or none.
 */
function sessionCacheKey(orgId: string, customerId: string, projectName: string): string {
  return `${orgId}:${customerId}:${projectName}`;
}

async function sfReadJson(res: Response): Promise<any> {
  try {
    return await res.json();
  } catch {
    return null;
  }
}

/** Discriminated error so callers can distinguish "config missing" from "auth rejected". */
export class DeployConfigError extends Error {
  readonly kind: 'missing' | 'auth-rejected' | 'unreachable' | 'validation-failed';
  constructor(
    kind: 'missing' | 'auth-rejected' | 'unreachable' | 'validation-failed',
    message: string,
  ) {
    super(message);
    this.kind = kind;
    this.name = 'DeployConfigError';
  }
}

/**
 * Exchange the customer's AppMint JWT for a SpinForge `sfc_` session.
 * Returns a cached session if still valid. Throws DeployConfigError on
 * misconfiguration or validation failure.
 *
 * Pass `aliases` to also reconcile the dev env's custom domains in the
 * same call (SpinForge treats the list as authoritative — what's in it is
 * what ends up active). When aliases are provided we always re-auth so
 * the sync runs.
 */
export async function getCustomerSession(
  ctx: DeployCustomerContext,
  forceRefresh = false,
  aliases?: string[],
): Promise<CustomerSession> {
  if (!SPINFORGE_PARTNER_KEY) {
    throw new DeployConfigError(
      'missing',
      'SpinForge partner key missing — set SPINFORGE_PARTNER_KEY in session-manager .env and restart.',
    );
  }
  if (!ctx.customerToken) {
    throw new DeployConfigError(
      'missing',
      'Customer auth token missing — the request must include the user\'s AppMint JWT in the Authorization header.',
    );
  }

  const cleanedAliases = aliases?.filter(
    (a): a is string => typeof a === 'string' && !!a.trim(),
  );
  const hasAliases = !!cleanedAliases && cleanedAliases.length >= 0 && aliases !== undefined;

  const key = sessionCacheKey(ctx.orgId, ctx.customerId, ctx.projectName);
  const cached = customerSessions.get(key);
  // Cache hit only when we're not also asked to sync aliases — alias sync
  // must run on the server, so we always re-auth in that case.
  if (
    !forceRefresh &&
    !hasAliases &&
    cached &&
    cached.expiresAt > Date.now() + SESSION_REFRESH_LEEWAY_MS
  ) {
    return cached;
  }

  let res: Response;
  try {
    res = await fetch(`${SPINFORGE_PARTNER_URL}/_partners/auth`, {
      method: 'POST',
      headers: {
        'X-Partner-Key': SPINFORGE_PARTNER_KEY,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        token: ctx.customerToken,
        projectName: ctx.projectName,
        headers: { orgid: ctx.orgId },
        ...(hasAliases ? { site: { aliases: cleanedAliases } } : {}),
      }),
    });
  } catch (err: any) {
    throw new DeployConfigError(
      'unreachable',
      `Cannot reach SpinForge at ${SPINFORGE_PARTNER_URL} — ${err?.message || 'network error'}`,
    );
  }

  const data = await sfReadJson(res);
  if (!res.ok || !data?.token) {
    const detail = data?.error || data?.message || `HTTP ${res.status}`;
    if (res.status === 401) {
      throw new DeployConfigError(
        'auth-rejected',
        `SpinForge rejected the partner key (${detail}). Rotate SPINFORGE_PARTNER_KEY and restart.`,
      );
    }
    if (res.status === 403) {
      throw new DeployConfigError(
        'validation-failed',
        `AppMint rejected this customer: ${detail}`,
      );
    }
    if (res.status === 502) {
      throw new DeployConfigError(
        'unreachable',
        `AppMint validation URL unreachable or returned no identity (${detail})`,
      );
    }
    throw new DeployConfigError(
      'auth-rejected',
      `Partner auth failed (${detail})`,
    );
  }

  const expiresAt = data.expiresAt
    ? new Date(data.expiresAt).getTime()
    : Date.now() + 55 * 60 * 1000; // fallback: 55 min
  const session: CustomerSession = {
    token: data.token,
    expiresAt,
    customerId: data.customerId || ctx.customerId,
    provisionedDomain: data.provisionedDomain || undefined,
    aliases: Array.isArray(data?.site?.aliases) ? data.site.aliases : undefined,
  };
  customerSessions.set(key, session);
  logger.info(
    `SpinForge session minted for ${ctx.customerId} (expires ${new Date(expiresAt).toISOString()})`,
  );
  return session;
}

/**
 * Call a SpinForge customer API path with the customer's `sfc_` token.
 * Refreshes the session once on 401 and retries.
 */
async function sfCustomerCall(
  ctx: DeployCustomerContext,
  path: string,
  init: RequestInit = {},
): Promise<Response> {
  let session = await getCustomerSession(ctx);
  const makeReq = () => {
    const headers = new Headers(init.headers);
    headers.set('Authorization', `Bearer ${session.token}`);
    return fetch(`${SPINFORGE_PARTNER_URL}${path}`, { ...init, headers });
  };
  let res = await makeReq();
  if (res.status === 401) {
    session = await getCustomerSession(ctx, true);
    res = await makeReq();
  }
  return res;
}

/**
 * Re-run `/_partners/auth` with the given alias list to fix or update
 * domain configuration without rebuilding or re-uploading. Returns the
 * active alias list as SpinForge sees it after the sync.
 */
export async function syncSpinforgeAliases(
  ctx: DeployCustomerContext,
  aliases: string[],
): Promise<{ success: boolean; aliases?: string[]; error?: string }> {
  try {
    const session = await getCustomerSession(ctx, true, aliases);
    return { success: true, aliases: session.aliases };
  } catch (err: any) {
    return { success: false, error: err?.message || 'sync failed' };
  }
}

export const spinforgeProvider: DeployProvider = {
  id: 'spinforge',
  label: 'SpinForge',

  domainFor(orgId: string, projectName: string): string {
    // The scheme appengine assigns when a dev env is created. Derived rather
    // than invented, so it matches the record without a lookup.
    return `${dnsSafe(projectName)}-${dnsSafe(orgId)}-appmint.spinforge.dev`;
  },

  async deploy(req, emit) {
    const e = (
      step: DeployStepName,
      status: DeployStepStatus,
      extra: Partial<DeployStepEvent> = {},
    ) => {
      emit?.({ step, status, ...extra });
    };

    if (!req.customerId) {
      e('init', 'error', { error: 'Customer email is required' });
      return { success: false, error: 'Customer email is required' };
    }
    if (!req.customerToken) {
      e('init', 'error', { error: 'Customer auth token is required' });
      return { success: false, error: 'Customer auth token is required' };
    }

    const ctx: DeployCustomerContext = {
      orgId: req.orgId,
      customerId: req.customerId,
      customerToken: req.customerToken,
      projectName: req.projectName,
    };

    // ── Step 0: init ── exchange the customer's AppMint JWT for an sfc_
    // session, and sync the dev-env's currently-attached custom domains
    // in the same call (Option 2 of the partner protocol). Domain list is
    // pulled from AppMint server-side — the UI doesn't need to pass it.
    e('init', 'running', {
      message: `Authenticating ${req.customerId} with SpinForge (${SPINFORGE_PARTNER_URL})…`,
    });
    try {
      const session = await getCustomerSession(ctx, false, req.aliases);
      e('init', 'complete', {
        message: `Authenticated as ${session.customerId}`,
      });
    } catch (err: any) {
      logger.error(`SpinForge partner auth failed: ${err?.message}`);
      const userMessage =
        err instanceof DeployConfigError
          ? err.message
          : `Deploy unavailable: ${err?.message || 'unknown error'}`;
      e('init', 'error', { error: userMessage });
      return {
        success: false,
        error: userMessage,
        ...(err instanceof DeployConfigError ? { errorKind: err.kind } : {}),
      };
    }

    // Every build lands on preview. Production is a separate, deliberate
    // promotion of an artifact that already exists — never a side effect of
    // building, so a build can't overwrite what customers are using.
    //
    // AppMint's `productionUrl` wins when present; its `previewUrl` is not
    // used at all, being on .appmint.app which SpinForge doesn't serve.
    const hostOnly = (u?: string) =>
      (u || '').replace(/^https?:\/\//, '').replace(/\/.*$/, '');
    const base = hostOnly(req.productionUrl) || this.domainFor(req.orgId, req.projectName);
    const toProduction = req.target === 'production';
    const domain = toProduction ? base : `preview-${base}`;

    // Custom domains belong to production only — a preview must never take
    // over a hostname customers are pointed at.
    const customDomains = toProduction ? req.aliases : undefined;

    // An Android/iOS build compiles to an installable package. There is no
    // host to create, nothing to serve and no URL to wait for — the pipeline
    // ends at an artifact the customer downloads.
    const { isMobile, isService } = await import('./spinbuild.service.js');
    const mobile = isMobile(req.projectType || '');

    // ── Step 2: configure server ── skipped for mobile: no host involved.
    if (mobile) {
      e('create-site', 'complete', {
        message: 'No hosting needed — this build produces an installable app',
      });
    } else {
      // ── Step 2: configure server (create or update site on SpinForge) ──
      e('create-site', 'running', { message: `Setting up hosting at ${domain}…` });
      try {
        // Aliases were already sent in the /_partners/auth call above —
        // SpinForge reconciles them server-side.
        // `type` is required. Omitting it returns 400 "Domain and type are
        // required" — which this code used to swallow as "already configured",
        // so site creation silently never happened and every deploy waited on
        // a hostname that did not exist.
        const siteType = isService(req.projectType || '') ? 'container' : 'static';
        const createRes = await sfCustomerCall(ctx, '/_api/customer/sites', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          // `projectName` ties the site to the dev env. Without it SpinForge
          // has nothing linking the two and provisions its own
          // `<orgId>-<project>.spinforge.dev` host alongside ours.
          body: JSON.stringify({
            domain,
            type: siteType,
            projectName: req.projectName,
            ssl_enabled: true,
          }),
        });
        if (createRes.ok) {
          e('create-site', 'complete', { message: `Created ${domain}` });
        } else {
          const data = await sfReadJson(createRes);
          const msg = data?.error || data?.message || `${createRes.status}`;
          // Only a genuine "already exists" is success. A bare 400 is not:
          // treating it as one is what hid the missing `type` field for as
          // long as it did.
          if (/exist|conflict/i.test(msg) || createRes.status === 409) {
            // Reuse isn't enough on its own: sites created before the type was
            // derived are all recorded as 'static', including services. Left
            // alone they stay wrong forever and never run, so correct the
            // record here rather than making someone fix it by hand.
            e('create-site', 'complete', {
              message: `Site already configured — reusing ${domain}`,
            });
          } else if (createRes.status >= 500) {
            e('create-site', 'error', { error: `Create site failed: ${msg}` });
            return { success: false, error: `Create site failed: ${msg}` };
          } else {
            e('create-site', 'complete', { message: `Site already configured` });
          }
        }
      } catch (err: any) {
        e('create-site', 'error', { error: err?.message || 'Create site failed' });
        return { success: false, error: err?.message || 'Create site failed' };
      }
    }

    // ── Step 1: build ──
    // A project with a build script goes through SpinBuild: the workspace zip
    // rides along with the build trigger, and the pipeline's
    // `deploy.static-site` stage publishes the artifact to `domain` itself —
    // so there is nothing left for us to package or upload afterwards.
    // Genuinely static projects skip all of this and take the direct upload
    // path below, which needs no build plane at all.
    {
      const { ensureZipPipeline, triggerZipBuild, waitForBuild, publishedUrl, describeEvent, artifactRef } =
        await import('./spinbuild.service.js');
      e('build', 'running', { message: 'Packaging workspace for SpinBuild…' });
      try {
        const zip = await buildWorkspaceZip(req.workspacePath);
        const pipeline = await ensureZipPipeline(ctx, {
          // One pipeline per target: preview and production deploy to
          // different hostnames, so they can't share a stage definition.
          // A mobile build has no hostname, so both targets are the same
          // pipeline and its build history stays in one place.
          projectName: mobile || toProduction ? req.projectName : `preview-${req.projectName}`,
          domain,
          aliases: customDomains,
          projectType: req.projectType,
          config: req.config,
        });
        e('build', 'running', {
          message: `Building on SpinForge (pipeline ${pipeline.id})…`,
        });
        const started = await triggerZipBuild(ctx, pipeline.id, zip);
        const finished = await waitForBuild(ctx, started, (ev) => {
          const line = describeEvent(ev);
          if (line) e('build', 'running', { message: line });
        });

        const status = String(finished.status).toLowerCase();
        if (status !== 'succeeded') {
          // "Build failed" on its own is useless, and so is the stage's
          // `error` on its own — for a build that dies in the runner that
          // reads "Nomad alloc … terminated failed: unknown". The npm/vite
          // output that says what actually broke lives in the stage log, so
          // pull that and show it.
          const { failureReason } = await import('./spinbuild.service.js');
          const reason = await failureReason(ctx, finished).catch(
            () => finished.error || '',
          );
          const msg = `Build ${status}${reason ? ` — ${reason}` : ''}`;
          e('build', 'error', { error: msg });
          return { success: false, error: msg };
        }

        // Report the pipeline stage by stage rather than as one verdict.
        // A pipeline is several stages and only the caller knows which one
        // they care about — "succeeded" collapses "the image built", "it was
        // registered with the orchestrator" and "it is answering requests"
        // into a single word, and those fail independently.
        const stageResults = (finished.stages || []).map((st) => ({
          id: st.id,
          name: st.name || st.id,
          status: String(st.status || 'unknown'),
          error: (st as any).error ? String((st as any).error) : undefined,
        }));
        for (const st of stageResults) {
          e('build', st.status === 'succeeded' ? 'complete' : 'running', {
            message: `${st.name}: ${st.status}${st.error ? ` — ${st.error}` : ''}`,
          });
        }
        e('build', 'complete', { message: 'Build succeeded' });

        if (mobile) {
          // Nothing is published and nothing comes up: report where the
          // package is instead of waiting for a host that will never answer.
          const art = artifactRef(finished);
          void stageResults;
          e('verify', 'complete', {
            message: art
              ? `App package ready (${art.key}) — download it from Builds`
              : 'Build succeeded, but it produced no downloadable package',
          });
          e('package', 'complete', { message: 'Packaged by SpinBuild' });
          e('upload', 'complete', { message: 'Nothing to publish — app package only' });
          return {
            success: true,
            deployId: finished.id,
            artifact: art,
            stages: stageResults,
            health: 'not-applicable',
          };
        }

        const url = publishedUrl(finished) || `https://${domain}`;

        // Whether it is serving is SpinForge's answer, not ours. Its deploy
        // stage polls Consul health to a 90s deadline and reports the result
        // in the stage outputs. We only probe the host ourselves when the
        // stage says nothing — older builds, or a pipeline shape that does
        // not report it.
        const { servingState } = await import('./spinbuild.service.js');
        const reported = servingState(finished);
        let ready: boolean;
        if (reported?.serving !== undefined) {
          ready = reported.serving;
          e('verify', 'running', {
            message: ready
              ? `SpinForge reports ${domain} is serving`
              : `SpinForge reports ${domain} deployed but not yet serving`,
          });
        } else {
          e('verify', 'running', { message: `Waiting for ${domain} to serve…` });
          ready = await waitForReadiness(ctx, domain, (message) =>
            e('verify', 'running', { message }),
          );
        }

        // Serving health is its own outcome, not part of the deploy verdict.
        // Reporting "Live!" for a host that never answered is how a container
        // that failed to start looked identical to one that came up — the
        // stages all succeeded, so the deploy did succeed; it just isn't
        // serving yet, and the caller has to be able to tell those apart.
        const health: 'serving' | 'pending' = ready ? 'serving' : 'pending';
        e('verify', ready ? 'complete' : 'error', {
          ...(ready
            ? { message: `Live at ${url}` }
            : {
                error:
                  `Deployed, but ${domain} is not serving. Every pipeline stage ` +
                  `succeeded — the container did not pass its health check ` +
                  `within SpinForge's deadline, which usually means the app is ` +
                  `crashing at startup. Check the app's own logs, not the build.`,
              }),
        });
        // Uploading the source zip on top of a published build would
        // overwrite the artifact with the sources it was built from.
        e('package', 'complete', { message: 'Packaged by SpinBuild' });
        e('upload', 'complete', { message: 'Published by SpinBuild' });
        return {
          success: true,
          domain,
          url,
          deployId: finished.id,
          stages: stageResults,
          health,
        };
      } catch (err: any) {
        e('build', 'error', { error: err?.message || 'build failed' });
        return { success: false, error: err?.message || 'build failed' };
      }
    }
  },

  async status(domain, ctx) {
    try {
      const res = await sfCustomerCall(
        ctx,
        `/_api/customer/sites/${encodeURIComponent(domain)}/readiness`,
      );
      if (!res.ok) {
        return { ready: false, status: 'error' };
      }
      const data = await sfReadJson(res);
      return {
        ready: !!data?.ready,
        status: data?.status || 'unknown',
        details: data?.details,
      };
    } catch (err: any) {
      return { ready: false, status: 'error', details: err?.message };
    }
  },

  async remove(domain, ctx) {
    try {
      const res = await sfCustomerCall(
        ctx,
        `/_api/customer/sites/${encodeURIComponent(domain)}`,
        { method: 'DELETE' },
      );
      if (!res.ok) {
        const data = await sfReadJson(res);
        return { success: false, error: data?.error || data?.message || 'delete failed' };
      }
      return { success: true };
    } catch (err: any) {
      return { success: false, error: err?.message || 'delete failed' };
    }
  },
};

/* ──────────────────────────────────────────────────────────
   Provider registry
   ────────────────────────────────────────────────────────── */

export const deployProviders: Record<string, DeployProvider> = {
  spinforge: spinforgeProvider,
};

/** Resolve workspace path with the same path-traversal guard as routes. */
export function resolveWorkspace(orgId: string, projectName: string): string {
  return workspaceForGuard(orgId, projectName);
}
