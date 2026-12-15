/**
 * SpinBuild client.
 *
 * SpinBuild is the build plane that lives beside SpinForge hosting — a
 * separate service (`building/` in the SpinForge monorepo) on its own host.
 * We talk to its *customer* surface (`/_api/customer/*`), never the admin
 * surface (`/api/*`), because:
 *
 *   - the customer surface accepts the same `sfc_` token the hosting deploy
 *     already mints, since building-api shares hosting's KeyDB; and
 *   - it derives `customerId` from that token and ignores any customerId in
 *     the request body, so a workspace can never be billed to another org.
 *
 * The admin surface would require an `sfa_` token, which session-manager
 * deliberately does not hold (the admin-auth path was removed).
 */
import { Logger } from '../utils/logger.js';
import {
  getCustomerSession,
  DeployConfigError,
  type DeployCustomerContext,
} from './deploy.service.js';

const logger = new Logger('SpinBuildService');

const SPINBUILD_URL = process.env['SPINBUILD_URL'] || 'https://build.spinforge.dev';

/** Terminal build states — anything else means "keep polling". */
const TERMINAL_BUILD_STATES = new Set(['succeeded', 'failed', 'canceled', 'cancelled', 'timed_out', 'error']);

export interface SpinBuildPipeline {
  id: string;
  name?: string;
  type?: string;
  customerId?: string;
}

/**
 * How to watch this build, as SpinBuild itself reports it.
 *
 * Returned on the build-create response. Every URL here is absolute and built
 * from the origin the request actually arrived on, so it stays correct behind
 * the reverse proxy — which is exactly why we follow these rather than
 * assembling paths against SPINBUILD_URL.
 */
export interface SpinBuildMonitor {
  id: string;
  status: string;
  /** Full build record — poll this if streaming is unavailable. */
  self: string;
  events: string;
  /** SSE live tail of the whole build. */
  stream: string;
  /** Per-stage tail; `{stageId}` is a placeholder to substitute. */
  stageStream?: string;
  /** The statuses that mean "finished" — authoritative, so we don't guess. */
  terminalStatuses?: string[];
  poll?: { url: string; everyMs?: number; doneWhen?: string };
  hint?: string;
}

export interface SpinBuildBuild {
  id: string;
  pipelineId?: string;
  status: string;
  /** Present on the create response. */
  monitor?: SpinBuildMonitor;
  /** Set by BuildService on a failed/canceled build — the reason. */
  error?: string;
  stages?: Array<{
    id: string;
    status?: string;
    name?: string;
    /** Stage results. `deploy.static-site` reports the live `url` here. */
    outputs?: Record<string, unknown>;
  }>;
}

/**
 * The published URL as SpinForge reports it.
 *
 * Taken from the deploy stage's outputs rather than rebuilt from the domain:
 * SpinForge owns what the site is actually reachable at (scheme, any alias it
 * chose), so guessing here would eventually disagree with reality.
 */
export function publishedUrl(build: SpinBuildBuild): string | undefined {
  for (const stage of build.stages || []) {
    const url = stage.outputs?.['url'];
    if (typeof url === 'string' && url) return url;
  }
  return undefined;
}

export interface SpinBuildEvent {
  id?: string;
  /** Event name, e.g. "build.running" / "source.populated". */
  type?: string;
  ts?: string;
  /** JSON string (or object) of details. */
  context?: unknown;
  [k: string]: unknown;
}

/**
 * Render a build event as a line of progress.
 *
 * SpinBuild emits `{ id, type, ts, context }` where `type` is the event name
 * ("source.populated") and `context` is a JSON *string* of details. It does
 * not send `stage`/`message`, so reading those produced an empty line for
 * every event and the build appeared to stall silently after it started.
 */
export function describeEvent(ev: SpinBuildEvent): string {
  const type = String(ev.type || ev['stage'] || '').trim();
  let detail = '';
  const ctx = ev.context;
  if (typeof ctx === 'string' && ctx) {
    try {
      const parsed = JSON.parse(ctx);
      detail = parsed?.error || parsed?.message || parsed?.type || '';
    } catch {
      detail = ctx.slice(0, 120);
    }
  } else if (ctx && typeof ctx === 'object') {
    const o = ctx as Record<string, unknown>;
    detail = String(o['error'] || o['message'] || o['type'] || '');
  }
  const label = type.replace(/[._]/g, ' ');
  return [label, detail].filter(Boolean).join(' — ');
}

/** Detection result echoed back by the auto-pipeline call. */
export interface SpinBuildDetected {
  ok?: boolean;
  type?: string;
  runtime?: string;
  packageManager?: string;
  outputDir?: string;
  startCommand?: string;
}

async function sbReadJson(res: Response): Promise<any> {
  try {
    return await res.json();
  } catch {
    return null;
  }
}

/**
 * Call SpinBuild's customer surface with the caller's `sfc_` token.
 *
 * Mirrors `sfCustomerCall` in deploy.service.ts — same session cache, same
 * one-shot refresh on 401 — but points at SPINBUILD_URL instead of the
 * hosting API. `sfc_` sessions default to a 1h TTL and a build can outlive
 * one, so the retry is load-bearing here rather than defensive.
 */
async function sbCustomerCall(
  ctx: DeployCustomerContext,
  path: string,
  init: RequestInit = {},
): Promise<Response> {
  let session = await getCustomerSession(ctx);
  const makeReq = () => {
    const headers = new Headers(init.headers);
    headers.set('Authorization', `Bearer ${session.token}`);
    return fetch(`${SPINBUILD_URL}${path}`, { ...init, headers });
  };
  let res = await makeReq();
  if (res.status === 401) {
    session = await getCustomerSession(ctx, true);
    res = await makeReq();
  }
  return res;
}

/**
 * Same auth handling as `sbCustomerCall`, but for an absolute URL SpinBuild
 * gave us (the `monitor` links). Kept separate so nothing accidentally
 * concatenates a full URL onto SPINBUILD_URL.
 */
async function sbCustomerCallAbs(
  ctx: DeployCustomerContext,
  url: string,
  init: RequestInit = {},
): Promise<Response> {
  let session = await getCustomerSession(ctx);
  const makeReq = () => {
    const headers = new Headers(init.headers);
    headers.set('Authorization', `Bearer ${session.token}`);
    return fetch(url, { ...init, headers });
  };
  let res = await makeReq();
  if (res.status === 401) {
    session = await getCustomerSession(ctx, true);
    res = await makeReq();
  }
  return res;
}

/**
 * Read an SSE body, handing each `data:` payload to `onMessage`.
 *
 * Frames are `data: <json>\n\n`; lines starting with `:` are heartbeat
 * comments and are skipped. A frame can straddle two chunks, so the buffer is
 * only consumed up to the last complete `\n\n`.
 */
async function consumeSse(
  res: Response,
  onMessage: (msg: any) => void,
): Promise<void> {
  const body = res.body;
  if (!body) throw new Error('stream had no body');
  const reader = (body as any).getReader();
  const decoder = new TextDecoder();
  let buf = '';
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += decoder.decode(value, { stream: true });
    let idx: number;
    while ((idx = buf.indexOf('\n\n')) !== -1) {
      const frame = buf.slice(0, idx);
      buf = buf.slice(idx + 2);
      for (const line of frame.split('\n')) {
        if (!line.startsWith('data:')) continue; // ": hb" heartbeats
        try {
          onMessage(JSON.parse(line.slice(5).trim()));
        } catch {
          /* a malformed frame is not worth failing a build over */
        }
      }
    }
  }
}

/** Shared failure shape so callers get SpinBuild's own message, not a status code. */
async function failure(res: Response, fallback: string): Promise<never> {
  const body = await sbReadJson(res);
  const msg = body?.message || body?.error || `${fallback} (${res.status})`;
  throw new Error(msg);
}

/**
 * Stage list matching what SpinBuild's `ManifestService.toStages()` builds for
 * a static site. Kept in that exact shape so a zip-source pipeline and a
 * git-source one run identically — same actions, same output wiring.
 *
 * The `deploy.static-site` stage is why session-manager never downloads an
 * artifact: SpinBuild publishes to hosting itself once the build succeeds.
 */
/**
 * Stages for a project, in SpinBuild's own vocabulary.
 *
 * `mode: 'railpack'` is the point: Railpack reads the workspace and works out
 * the package manager, toolchain version and output directory itself, so we
 * do not restate what the project already says. That covers Vite, Next, Vue
 * and Flutter web through one action rather than a table of build commands
 * that drifts out of date.
 *
 * A long-running service is the one thing that isn't a pile of static files —
 * it builds with `build.node` and deploys as a container.
 */
/**
 * Frameworks that keep a process running, rather than compiling to a folder
 * of files. These deploy as a container; everything else is a static site.
 *
 * Matched on substrings because the value is whatever the agent recorded
 * ("express", "nestjs", "node-express"), not a fixed enum — and getting this
 * wrong sends a server down the static path, where it fails on a build script
 * it doesn't have.
 */
/**
 * Frameworks that keep a process running rather than compiling to a folder.
 *
 * This is a hint, not a decision. SpinForge detects static vs. container from
 * the actual source at build time and overrides whatever we declare — which is
 * the right way round, because a substring match on a free-text framework
 * string is a guess that will eventually be wrong. It is kept only to pick a
 * plausible `type` when first registering the site; if it disagrees with the
 * code, the code wins.
 */
const SERVICE_FRAMEWORKS = ['node', 'express', 'nest', 'next', 'remix', 'nuxt', 'fastify', 'koa', 'hapi'];

export function isService(projectType: string): boolean {
  const t = (projectType || '').toLowerCase();
  return SERVICE_FRAMEWORKS.some((f) => t.includes(f));
}

/**
 * Project types that compile to an installable app rather than something a
 * proxy can serve.
 *
 * These have no domain, no deploy stage and no URL — the build ends at an
 * artifact (apk / aab / ipa) which the customer downloads. Treating them like
 * a static site is what made Flutter builds fail: `deploy.static-site` has no
 * folder of files to publish.
 *
 * Matched on the *target*, not the framework: `flutter` alone still means the
 * web build, which is a normal static site.
 */
const MOBILE_TARGETS = ['android', 'apk', 'aab', 'ios', 'ipa'];

export function isMobile(projectType: string): boolean {
  const t = (projectType || '').toLowerCase();
  return MOBILE_TARGETS.some((f) => t.includes(f));
}

/** iOS and Android use different actions but the same build-only shape. */
function isIos(projectType: string): boolean {
  const t = (projectType || '').toLowerCase();
  return t.includes('ios') || t.includes('ipa');
}

/**
 * Per-project hosting settings. These are SpinForge's own stage inputs, not
 * an abstraction over them — hardcoding a port and a single replica made every
 * project take defaults that suit almost none of them.
 */
export interface HostingConfig {
  /** Port the service listens on. Ignored for static sites. */
  port?: number;
  /** Extra environment variables for the running container. */
  env?: Record<string, string>;
  /** Replica count. */
  count?: number;
  /** Override the detected build command (static builds). */
  buildCommand?: string;
  /** Override the detected output directory (static builds). */
  outputDir?: string;
  /** Subdirectory to build from, for monorepos. */
  rootDir?: string;
}

function stagesFor(
  projectType: string,
  domain: string,
  aliases: string[],
  cfg: HostingConfig = {},
) {
  const deployBase = { domain, aliases };
  const rootDir = cfg.rootDir || '.';

  if (isMobile(projectType)) {
    // Build only. There is nothing to deploy: the output is an installable
    // package, so the pipeline ends at the artifact and the customer takes it
    // from there (download now, device distribution later).
    return [
      {
        id: 'build',
        name: isIos(projectType) ? 'Build iOS app' : 'Build Android app',
        action: isIos(projectType) ? 'build.ios' : 'build.android',
        with: { mode: 'railpack', rootDir },
      },
    ];
  }

  if (isService(projectType)) {
    // A service has to keep running, so it ships as an image, not a folder.
    // `build.container` in railpack mode derives the runtime and start command
    // with no Dockerfile in the repo; `deploy.container` then registers it
    // with Nomad. (`build.node` is the wrong action here — it only collects a
    // zip artifact and never produces the imageRef deploy.container requires.)
    return [
      {
        id: 'build',
        name: 'Build image',
        action: 'build.container',
        with: { mode: 'railpack', rootDir },
      },
      {
        id: 'deploy',
        name: 'Deploy service',
        action: 'deploy.container',
        needs: ['build'],
        // `deploy.container` is additionalProperties:false and takes only
        // domain / imageRef / port / env / count — no `aliases`, which is
        // what made SpinBuild reject the whole pipeline as invalid. Domains
        // for a service are attached to the site, not the deploy stage.
        with: {
          domain,
          // Single-quoted: SpinBuild's interpolation, resolved server-side.
          imageRef: '${stages.build.outputs.imageRef}',
          port: cfg.port ?? 3000,
          // Node frameworks read PORT; keep it consistent with `port` so the
          // container listens where the proxy expects it. Project env wins.
          env: {
            PORT: String(cfg.port ?? 3000),
            HOST: '0.0.0.0',
            ...(cfg.env || {}),
          },
          ...(cfg.count ? { count: cfg.count } : {}),
        },
      },
    ];
  }

  return [
    {
      id: 'build',
      name: 'Build static site',
      action: 'build.static',
      // Railpack detects command and output dir; an explicit setting switches
      // to command mode and overrides it.
      with:
        cfg.buildCommand || cfg.outputDir
          ? {
              mode: 'command',
              rootDir,
              ...(cfg.buildCommand ? { command: cfg.buildCommand } : {}),
              ...(cfg.outputDir ? { outputDir: cfg.outputDir } : {}),
            }
          : { mode: 'railpack', rootDir },
    },
    {
      id: 'deploy',
      name: 'Deploy static site',
      action: 'deploy.static-site',
      needs: ['build'],
      with: { ...deployBase, artifact: '${stages.build.outputs.artifactPath}' },
    },
  ];
}

/**
 * SpinBuild's pipeline vocabulary, which differs from the detector's.
 *
 * A service builds an image and deploys it as a container, so it is a
 * `container` pipeline — not `node-service`, which pairs with `build.node`
 * and its zip artifact. Labelling it node-service while emitting container
 * actions is what SpinBuild rejects as "pipeline validation failed".
 */
function pipelineTypeFor(projectType: string): string {
  if (isMobile(projectType)) return isIos(projectType) ? 'ios' : 'android';
  return isService(projectType) ? 'container' : 'static-site';
}

/**
 * Find the zip-source pipeline for this project, creating it if absent.
 *
 * Pipelines are durable and keyed by name, so a project builds through the
 * same pipeline every time and its build history stays in one place. A
 * pipeline with no `source` defaults to `{ type: 'zip' }` server-side, which
 * is what we want — the workspace arrives with each build rather than being
 * cloned from anywhere.
 */
export async function ensureZipPipeline(
  ctx: DeployCustomerContext,
  opts: {
    projectName: string;
    domain: string;
    aliases?: string[];
    projectType?: string;
    config?: HostingConfig;
  },
): Promise<SpinBuildPipeline> {
  const name = opts.projectName;

  const listRes = await sbCustomerCall(ctx, '/_api/customer/pipelines');
  if (listRes.ok) {
    const body = await sbReadJson(listRes);
    const items: SpinBuildPipeline[] = Array.isArray(body) ? body : body?.pipelines || [];
    const existing = items.find((p) => p.name === name);
    if (existing) {
      // Reuse alone isn't safe: a pipeline built when the project looked like
      // something else keeps its old stages forever, so a service stays stuck
      // on a static build that can only fail. Correct it when it no longer
      // matches what the project is.
      const wantType = pipelineTypeFor(opts.projectType || 'react');
      if (existing.type && existing.type !== wantType) {
        logger.info(
          `SpinBuild pipeline ${existing.id} is ${existing.type}, project is ${wantType} — updating`,
        );
        const upd = await sbCustomerCall(ctx, `/_api/customer/pipelines/${encodeURIComponent(existing.id)}`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            type: wantType,
            stages: stagesFor(opts.projectType || 'react', opts.domain, opts.aliases || [], opts.config),
          }),
        });
        if (upd.ok) return (await sbReadJson(upd)) as SpinBuildPipeline;
        logger.warn(`Could not update pipeline ${existing.id}; reusing it as-is`);
      }
      logger.info(`Reusing SpinBuild pipeline ${existing.id} for ${name}`);
      return existing;
    }
  }

  const res = await sbCustomerCall(ctx, '/_api/customer/pipelines', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      name,
      type: pipelineTypeFor(opts.projectType || 'react'),
      source: { type: 'zip' },
      stages: stagesFor(opts.projectType || 'react', opts.domain, opts.aliases || [], opts.config),
      metadata: { createdBy: 'vibe-studio', createdAt: new Date().toISOString() },
    }),
  });
  if (!res.ok) await failure(res, 'SpinBuild pipeline create failed');
  const created = (await sbReadJson(res)) as SpinBuildPipeline;
  logger.info(`Created SpinBuild pipeline ${created.id} for ${name}`);
  return created;
}

/**
 * Trigger a build, shipping the workspace zip with it.
 *
 * The archive rides on the trigger rather than on pipeline creation because
 * the workspace changes between builds and the pipeline does not. Server-side
 * it lands as `<workspace>/workspace.zip`, exactly where the git path leaves
 * its own archive, so every stage downstream is source-agnostic.
 */
export async function triggerZipBuild(
  ctx: DeployCustomerContext,
  pipelineId: string,
  zip: Buffer,
  filename = 'workspace.zip',
): Promise<SpinBuildBuild> {
  const form = new FormData();
  form.append(
    'workspace',
    new Blob([new Uint8Array(zip)], { type: 'application/zip' }),
    filename,
  );
  form.append('pipelineId', pipelineId);
  form.append('trigger', JSON.stringify({ type: 'manual', source: 'vibe-studio' }));

  const res = await sbCustomerCall(ctx, '/_api/customer/builds', {
    method: 'POST',
    body: form,
  });
  if (!res.ok) await failure(res, 'SpinBuild build trigger failed');
  return (await sbReadJson(res)) as SpinBuildBuild;
}

export async function getBuild(ctx: DeployCustomerContext, buildId: string): Promise<SpinBuildBuild> {
  const res = await sbCustomerCall(ctx, `/_api/customer/builds/${encodeURIComponent(buildId)}`);
  if (!res.ok) await failure(res, 'Could not read build');
  return (await sbReadJson(res)) as SpinBuildBuild;
}

export async function getBuildEvents(
  ctx: DeployCustomerContext,
  buildId: string,
  limit = 100,
): Promise<SpinBuildEvent[]> {
  const res = await sbCustomerCall(
    ctx,
    `/_api/customer/builds/${encodeURIComponent(buildId)}/events?limit=${limit}`,
  );
  if (!res.ok) return []; // events are progress reporting, never fail the build over them
  const body = await sbReadJson(res);
  return Array.isArray(body?.events) ? body.events : [];
}

/** Terminal check that prefers what the server told us over our own guess. */
function isTerminal(status: string, monitor?: SpinBuildMonitor): boolean {
  const s = String(status).toLowerCase();
  const declared = monitor?.terminalStatuses;
  if (declared?.length) return declared.some((t) => t.toLowerCase() === s);
  return TERMINAL_BUILD_STATES.has(s);
}

/**
 * Watch a build to completion, reporting events as they happen.
 *
 * Prefers the SSE stream SpinBuild advertises in `build.monitor.stream`: it
 * opens with a snapshot plus recent history, so a subscriber that attaches
 * late still sees everything, and it ends with an explicit `end` frame rather
 * than us inferring completion.
 *
 * Falls back to polling if the build carries no monitor block or the stream
 * dies mid-build — a dropped connection shouldn't fail a deploy that is still
 * running perfectly well on the other side.
 */
export async function waitForBuild(
  ctx: DeployCustomerContext,
  build: SpinBuildBuild,
  onEvent: (event: SpinBuildEvent) => void,
  opts: { intervalMs?: number; timeoutMs?: number } = {},
): Promise<SpinBuildBuild> {
  const monitor = build.monitor;
  const timeoutMs = opts.timeoutMs ?? 30 * 60 * 1000;
  const deadline = Date.now() + timeoutMs;

  // De-duplicate across a stream drop and the poll that follows it: the
  // snapshot replays history the caller may already have seen.
  const seen = new Set<string>();
  const emit = (ev: SpinBuildEvent) => {
    const key = JSON.stringify(ev);
    if (seen.has(key)) return;
    seen.add(key);
    onEvent(ev);
  };

  if (monitor?.stream) {
    try {
      const finished = await streamBuild(ctx, monitor, emit, deadline);
      if (finished) return finished;
      logger.warn(`SpinBuild stream for ${build.id} ended without a result — polling`);
    } catch (err: any) {
      logger.warn(`SpinBuild stream for ${build.id} failed (${err?.message}) — polling`);
    }
  }

  return pollBuild(ctx, build, emit, deadline, opts.intervalMs ?? monitor?.poll?.everyMs ?? 3000);
}

/** SSE path. Resolves with the finished build, or null if the stream ended early. */
async function streamBuild(
  ctx: DeployCustomerContext,
  monitor: SpinBuildMonitor,
  emit: (ev: SpinBuildEvent) => void,
  deadline: number,
): Promise<SpinBuildBuild | null> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), Math.max(0, deadline - Date.now()));
  try {
    const res = await sbCustomerCallAbs(ctx, monitor.stream, {
      headers: { Accept: 'text/event-stream' },
      signal: controller.signal,
    });
    if (!res.ok) await failure(res, 'Could not open build stream');

    // A holder rather than a plain `let`: TS's control-flow analysis doesn't
    // track assignments made inside the callback, and narrows the variable to
    // `never` after the await.
    const result: { build: SpinBuildBuild | null; snapshot: SpinBuildBuild | null } = {
      build: null,
      snapshot: null,
    };
    await consumeSse(res, (msg) => {
      switch (msg?.kind) {
        case 'snapshot':
          // Not a log line — but keep it: when a build is already finished at
          // subscribe time the server's `end` frame carries only a status,
          // and this snapshot is then the complete final record.
          result.snapshot = (msg.build as SpinBuildBuild) || null;
          break;
        case 'event':
          emit(msg as SpinBuildEvent);
          break;
        case 'end':
          result.build =
            (msg.build as SpinBuildBuild) ||
            (msg.status ? { id: monitor.id, status: String(msg.status) } : null);
          controller.abort(); // server closes too; don't wait on the socket
          break;
        case 'error':
          throw new Error(msg.message || 'build stream error');
        default:
          break;
      }
    });

    // `end` may carry only a status; re-read so callers get stage outputs
    // (the published URL lives there).
    const finished = result.build;
    if (finished && !finished.stages) {
      // Stage outputs carry the published URL, so a stage-less record is not
      // good enough to return.
      try {
        return await getBuild(ctx, finished.id);
      } catch {
        const snap = result.snapshot;
        return snap && isTerminal(snap.status, monitor) ? snap : finished;
      }
    }
    return finished;
  } finally {
    clearTimeout(timer);
  }
}

/** Polling fallback — also the path when a build carries no monitor block. */
async function pollBuild(
  ctx: DeployCustomerContext,
  build: SpinBuildBuild,
  emit: (ev: SpinBuildEvent) => void,
  deadline: number,
  intervalMs: number,
): Promise<SpinBuildBuild> {
  for (;;) {
    for (const ev of await getBuildEvents(ctx, build.id)) emit(ev);

    const fresh = await getBuild(ctx, build.id);
    if (isTerminal(fresh.status, build.monitor)) return fresh;
    if (Date.now() > deadline) {
      throw new Error(
        `Build ${build.id} did not finish within ${Math.round((deadline - Date.now()) / 60000)} minutes`,
      );
    }
    await new Promise((r) => setTimeout(r, intervalMs));
  }
}

/**
 * Builds for a pipeline, newest first — SpinBuild's own durable history.
 *
 * Preferred over session-manager's in-memory job list, which is lost on every
 * restart and only ever knew about deploys this process happened to run.
 */
export async function listBuilds(
  ctx: DeployCustomerContext,
  pipelineId?: string,
  limit = 25,
): Promise<SpinBuildBuild[]> {
  const qs = new URLSearchParams({ limit: String(limit) });
  if (pipelineId) qs.set('pipelineId', pipelineId);
  const res = await sbCustomerCall(ctx, `/_api/customer/builds?${qs}`);
  if (!res.ok) await failure(res, 'Could not list builds');
  const body = await sbReadJson(res);
  const items: SpinBuildBuild[] = Array.isArray(body) ? body : body?.builds || body?.data || [];
  return items;
}

/** Find the pipeline this project builds through, by the name we create it under. */
export async function findPipeline(
  ctx: DeployCustomerContext,
  name: string,
): Promise<SpinBuildPipeline | undefined> {
  const res = await sbCustomerCall(ctx, '/_api/customer/pipelines');
  if (!res.ok) return undefined;
  const body = await sbReadJson(res);
  const items: SpinBuildPipeline[] = Array.isArray(body) ? body : body?.pipelines || [];
  return items.find((p) => p.name === name);
}

/**
 * Delete one pipeline along with its builds, artifacts and images.
 */
export async function deletePipeline(
  ctx: DeployCustomerContext,
  pipelineId: string,
): Promise<{ ok: boolean; error?: string }> {
  const res = await sbCustomerCall(
    ctx,
    `/_api/customer/pipelines/${encodeURIComponent(pipelineId)}?purgeBuilds=true`,
    { method: 'DELETE' },
  );
  if (res.ok || res.status === 404) return { ok: true };
  const body = await sbReadJson(res);
  return { ok: false, error: body?.error || body?.message || `HTTP ${res.status}` };
}

/**
 * Every pipeline belonging to a project, found by the hostnames it deploys to.
 *
 * The app id is not a usable handle here: it only ever appears on a *site*
 * record, so a project that was only ever built to preview has none, and
 * deleting by app id silently leaves its pipelines, builds and images behind.
 * The hostnames are derivable from the project name, always exist, and are what
 * the pipeline was created against — so they are the reliable key.
 *
 * Matched two ways because both can be true independently: the pipeline's name
 * (`<project>` for live, `preview-<project>`), and the domain baked into its
 * deploy stage. Name alone misses pipelines created under an older convention;
 * domain alone misses ones whose stages we cannot read.
 */
export async function findPipelinesFor(
  ctx: DeployCustomerContext,
  opts: { projectName: string; domains: string[] },
): Promise<SpinBuildPipeline[]> {
  const res = await sbCustomerCall(ctx, '/_api/customer/pipelines');
  if (!res.ok) return [];
  const body = await sbReadJson(res);
  const items: any[] = Array.isArray(body) ? body : body?.pipelines || [];

  const names = new Set([opts.projectName, `preview-${opts.projectName}`]);
  const domains = new Set(opts.domains.filter(Boolean));

  return items.filter((p) => {
    if (p?.name && names.has(p.name)) return true;
    // The deploy stage records the hostname it publishes to. Stringifying the
    // stage list is deliberate: `with.domain` sits at a different depth for
    // static sites and containers, and a substring check covers both without
    // hard-coding either shape.
    const blob = JSON.stringify(p?.stages ?? p ?? '');
    for (const d of domains) if (blob.includes(d)) return true;
    return false;
  });
}

/**
 * A stage's real build output.
 *
 * The stage endpoint returns two different things and only one of them is the
 * build: `events` is scheduling chatter ("alloc is pending", and on failure a
 * bare "Nomad alloc … terminated failed: unknown"), while `log` holds the
 * actual npm/vite output that says what broke. Reading `events` and concluding
 * there were no logs is exactly the mistake SpinForge documents.
 */
export async function fetchStageLog(
  ctx: DeployCustomerContext,
  buildId: string,
  stageId: string,
  limit = 60,
): Promise<string[]> {
  const res = await sbCustomerCall(
    ctx,
    `/_api/customer/builds/${encodeURIComponent(buildId)}/stages/${encodeURIComponent(stageId)}`,
  );
  if (!res.ok) return [];
  const body = await sbReadJson(res);
  const log = body?.log;
  if (!Array.isArray(log)) return [];
  return log
    .slice(-limit)
    .map((l: any) => (typeof l === 'string' ? l : String(l?.line ?? '')))
    // Strip ANSI: the colour codes make the tail unreadable wherever we show it.
    .map((l: string) => l.replace(/\x1b\[[0-9;]*m/g, ''))
    .filter(Boolean);
}

/**
 * The reason a build failed, as a human would state it.
 *
 * Prefers the failing stage's `error`, then falls back to the tail of its log.
 * The top-level status alone is never enough — "build failed" tells nobody
 * anything.
 */
export async function failureReason(
  ctx: DeployCustomerContext,
  build: SpinBuildBuild,
): Promise<string> {
  const bad = (build.stages || []).find(
    (st) => st.status && !['succeeded', 'skipped'].includes(st.status),
  );
  if (!bad) return build.error || `Build ${build.status}`;

  const log = await fetchStageLog(ctx, build.id, bad.id, 40).catch(() => []);
  // The last non-empty lines are where the compiler says what it could not do.
  const tail = log.filter((l) => l.trim()).slice(-12).join('\n');
  const label = bad.name || bad.id;
  const err = (bad as any).error;
  if (tail) return `${label} failed:\n${tail}`;
  return `${label}: ${err || bad.status}`;
}

/**
 * Delete an entire project by the hostname it is served at.
 *
 * One call removes hosting, pipelines, builds, artifacts, images and the
 * app's aliases — no app id lookup needed, which is what made the previous
 * approach miss projects that had only ever built to preview.
 */
export async function deleteAppByDomain(
  ctx: DeployCustomerContext,
  domain: string,
): Promise<{ ok: boolean; error?: string; manifest?: unknown }> {
  const res = await sbCustomerCall(
    ctx,
    `/_api/customer/apps/by-domain/${encodeURIComponent(domain)}`,
    { method: 'DELETE' },
  );
  if (res.ok || res.status === 404) {
    const body = await sbReadJson(res).catch(() => null);
    return { ok: true, manifest: body };
  }
  const body = await sbReadJson(res);
  return { ok: false, error: body?.error || body?.message || `HTTP ${res.status}` };
}

/**
 * Whether the deploy actually ended up serving traffic.
 *
 * SpinForge's deploy stage polls Consul health to its own deadline and reports
 * the outcome in the stage outputs, so this is its answer rather than ours:
 *   serving true  — the container passed its health check
 *   serving false — every stage succeeded but nothing is answering
 *
 * That distinction is the whole point. A deploy stage succeeding only means
 * the job was accepted; an app that crashes at startup produces exactly the
 * same "succeeded". Probing the host ourselves was a workaround for not
 * having this, and it guessed wrong in both directions.
 *
 * Returns undefined when the stage reports neither, so callers can fall back
 * rather than treat "unknown" as "down".
 */
export function servingState(
  build: SpinBuildBuild,
): { serving?: boolean; healthy?: boolean; url?: string } | undefined {
  for (const stage of build.stages || []) {
    const out = stage.outputs || {};
    if ('serving' in out || 'healthy' in out) {
      return {
        serving: typeof out['serving'] === 'boolean' ? (out['serving'] as boolean) : undefined,
        healthy: typeof out['healthy'] === 'boolean' ? (out['healthy'] as boolean) : undefined,
        url: typeof out['url'] === 'string' ? (out['url'] as string) : undefined,
      };
    }
  }
  return undefined;
}

/** Which stage/key holds the downloadable output, by pipeline shape. */
export function artifactRef(
  build: SpinBuildBuild,
): { stageId: string; key: string; value?: string } | undefined {
  for (const stage of build.stages || []) {
    const out = stage.outputs || {};
    // The full documented set. Mobile builds produce ipa/aab/apk and signed
    // archives; picking only the web ones made those builds look artifact-less.
    for (const key of [
      'artifactZip',
      'artifactPath',
      'imageRef',
      'ipaPath',
      'aab',
      'apkPath',
      'signedPath',
      'archivePath',
      'url',
    ]) {
      // The value comes back too: matching it against what the live site is
      // running is how we tell which build is actually serving, rather than
      // keeping our own record of it that can drift.
      if (out[key]) return { stageId: stage.id, key, value: String(out[key]) };
    }
  }
  return undefined;
}

/**
 * Roll back to an earlier build by re-running its deploy stage.
 *
 * Every build's image/artifact is retained, so this re-deploys that stored
 * output and repoints the site — no rebuild. Returns the build record, which
 * goes back to `queued` and can be watched like any other.
 */
export async function redeployBuild(
  ctx: DeployCustomerContext,
  buildId: string,
  overrides?: Record<string, unknown>,
): Promise<SpinBuildBuild> {
  // A stage retry re-runs with the inputs it was created with. That build's
  // deploy stage has the *preview* host baked into `with.domain`, so promoting
  // without an override would redeploy to preview and report success — the
  // live site would never change. `with` overrides those inputs.
  const body = overrides ? JSON.stringify({ with: overrides }) : '{}';
  const res = await sbCustomerCall(
    ctx,
    `/_api/customer/builds/${encodeURIComponent(buildId)}/stages/deploy/retry`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body,
    },
  );
  if (!res.ok) await failure(res, 'Deploy failed');
  return (await sbReadJson(res)) as SpinBuildBuild;
}

/**
 * Delete an app and everything under it, in one call.
 *
 * Resolves the app to its domain, tears down hosting — site, Nomad job,
 * aliases, TLS certs, pointers — then deletes every pipeline that deploys to
 * it along with their builds, artifact directories and registry images.
 * Returns a manifest of what was removed.
 *
 * Pass `keepBuilds` to keep the build records for audit while still removing
 * hosting, pipelines and artifacts.
 */
export async function deleteApp(
  ctx: DeployCustomerContext,
  appId: string,
  opts: { keepBuilds?: boolean } = {},
): Promise<{ ok?: boolean; manifest?: Record<string, unknown> }> {
  const qs = opts.keepBuilds ? '?keepBuilds=true' : '';
  const res = await sbCustomerCall(
    ctx,
    `/_api/customer/apps/${encodeURIComponent(appId)}${qs}`,
    { method: 'DELETE' },
  );
  // An app that was never deployed is already in the desired state.
  if (res.status === 404) return { ok: true };
  if (!res.ok) await failure(res, 'Delete failed');
  return (await sbReadJson(res)) as { ok?: boolean; manifest?: Record<string, unknown> };
}

/** Download a build artifact as a zip buffer. */
export async function fetchArtifact(
  ctx: DeployCustomerContext,
  buildId: string,
  stageId: string,
  key = 'artifactPath',
): Promise<Buffer> {
  const res = await sbCustomerCall(
    ctx,
    `/_api/customer/builds/${encodeURIComponent(buildId)}/artifacts/${encodeURIComponent(stageId)}/${encodeURIComponent(key)}`,
  );
  if (!res.ok) await failure(res, 'Artifact download failed');
  return Buffer.from(await res.arrayBuffer());
}

/** True when SpinBuild is reachable — used to fail deploys early with a clear message. */
export async function isReachable(): Promise<boolean> {
  try {
    const res = await fetch(`${SPINBUILD_URL}/health`, { signal: AbortSignal.timeout(5000) });
    return res.ok;
  } catch (err: any) {
    logger.warn(`SpinBuild unreachable at ${SPINBUILD_URL}: ${err?.message || err}`);
    return false;
  }
}

export { SPINBUILD_URL, DeployConfigError };
