/**
 * BuildService — executes a Pipeline as a Build.
 *
 * Relationship to the older JobService / DeploymentService:
 *   Jobs = single Nomad batch run (still used for plain `POST /api/jobs`).
 *   Deployments = hardcoded build+deploy pair (kept for existing static
 *                 demos — do not touch).
 *   Builds = general N-stage execution of a Pipeline. This is the
 *            model we're moving toward.
 *
 * KeyDB layout:
 *   build:<id>                              JSON record (stage-by-stage state)
 *   build:<id>:events                       stream — build-level lifecycle
 *   build:<id>:stage:<stageId>:events       stream — per-stage structured events
 *   build:<id>:stage:<stageId>:log          stream — per-stage stdout/stderr
 *   build:<id>:stage:<stageId>:output       JSON — resolved outputs, for retry/resume
 *   builds:recent                           ZSET global
 *   pipeline:<pid>:builds                   ZSET per pipeline
 *   customer:<cid>:builds                   ZSET per customer
 *
 * Handler contract (runner.kind === 'inproc'):
 *   async handler({ build, stage, inputs, workspace, logger, emit, log })
 *     → returns the outputs object (validated against action.outputs
 *       schema before being committed).
 *   `emit(level, phase, message, ctx)` writes a structured event.
 *   `log(line, stream='stdout')` appends a raw log line.
 *
 * Handler contract (runner.kind === 'nomad' | 'mac-runner'):
 *   For this cut, these are stubbed — BuildService marks the stage as
 *   `skipped_unimplemented` with a clear reason. The executor shape is
 *   the same, so wiring them in later is mechanical.
 */

const { ulid } = require('ulid');
const path = require('path');
const fs = require('fs/promises');
const fsSync = require('fs');
const os = require('os');
const { execFile } = require('child_process');
const { promisify } = require('util');
const pexecFile = promisify(execFile);

const STAGE_EVENTS_MAXLEN = 2000;
const STAGE_LOG_MAXLEN = 10_000;
const BUILD_EVENTS_MAXLEN = 2000;

const STAGE_TERMINAL = new Set(['succeeded', 'failed', 'skipped', 'skipped_unimplemented']);
const BUILD_TERMINAL = new Set(['succeeded', 'failed', 'canceled']);

// ─── Admission control ────────────────────────────────────────────────
//
// Builds used to be fire-and-forget: create() wrote status 'queued' and
// immediately executed. "Queued" was a label, not a queue — ten pushes in
// ten seconds started ten concurrent builds, each asking Nomad for a
// 2000 MHz / 2048 MB stage on the same three nodes that serve hosting.
//
// Slots are claimed with SET NX so the three building-api replicas can't
// hand out the same one. A build that can't get a slot is pushed onto
// `builds:pending` and drained when a slot frees, so a git push is never
// rejected for being unlucky about timing.
//
// The TTL is the leak guard: if a replica dies mid-build its slot would
// otherwise be held forever. It must exceed the longest plausible build —
// the Nomad stage wait alone is 10 minutes.
const BUILD_MAX_CONCURRENT = Number(process.env.BUILD_MAX_CONCURRENT || 4);
const BUILD_MAX_PER_CUSTOMER = Number(process.env.BUILD_MAX_CONCURRENT_PER_CUSTOMER || 2);
const BUILD_SLOT_TTL_SEC = Number(process.env.BUILD_SLOT_TTL_SEC || 3600);
const BUILD_PENDING_KEY = 'builds:pending';
const DRAIN_SWEEP_MS = 30_000;
const slotKey = (n) => `buildslot:${n}`;
const customerActiveKey = (cid) => `customer:${cid}:builds:active`;

class BuildService {
  constructor(redis, { logger, events, pipelines, actions, handlers, nomadStop, detector, repoDetect, manifests } = {}) {
    this.redis = redis;
    this.logger = logger || console;
    this.events = events || null;
    this.pipelines = pipelines;
    this.actions = actions;
    // Build-type detection: decide static vs container from the ACTUAL code at
    // build time, overriding whatever the caller declared. All optional and
    // best-effort — if any are missing or detection fails, the declared stages
    // are used unchanged (a build can never be made worse by this).
    this.detector = detector || null;     // AiDetectService (zip → sidecar)
    this.repoDetect = repoDetect || null; // RepoDetectService (git)
    this.manifests = manifests || null;   // ManifestService.toStages
    // Stop a leaked stage job on cancel. Injected so tests can stub it and
    // non-nomad deployments can omit it. Signature: ({buildId, stageId}) => Promise.
    this.nomadStop = nomadStop || null;
    // Action-id → async handler function. Supplied from outside so
    // tests can inject stubs and server.js can wire real ones.
    this.handlers = handlers || new Map();

    // Slot index currently held per in-flight build, so release knows
    // which key to drop without re-reading it.
    this._slots = new Map();

    // Backstop drain. Releases normally drain inline; this catches the
    // case where every replica was idle when a slot expired by TTL.
    this._sweep = setInterval(() => {
      this._drain().catch((err) => {
        this.logger.error(`[builds] drain sweep failed: ${err.message}`);
      });
    }, DRAIN_SWEEP_MS);
    if (this._sweep.unref) this._sweep.unref();
  }

  /** Stop the background drain sweep. Called on shutdown and in tests. */
  stop() {
    if (this._sweep) clearInterval(this._sweep);
    this._sweep = null;
  }

  // ─── CRUD ─────────────────────────────────────────────────────────────

  async create({ pipelineId, trigger = { type: 'manual' }, inputs = {}, customerId, uploadedZipPath = null } = {}) {
    if (!pipelineId) throw bad('pipelineId required');
    const pipeline = await this.pipelines.get(pipelineId);
    if (!pipeline) throw notFound('pipeline_not_found');

    const id = 'b_' + ulid();
    const now = new Date().toISOString();
    const workspace = path.join(
      process.env.BUILD_WORKSPACE_ROOT || process.env.WORKSPACE_ROOT || '/data/workspaces',
      'builds',
      id,
    );

    // Resolve the source once — frozen into the record below and used to
    // decide how the workspace gets populated. For a zip-source pipeline the
    // archive is uploaded at trigger time and handed to us as
    // `uploadedZipPath`; we stage it as <workspace>/workspace.zip, the exact
    // spot the git branch of _populateSource produces one. From there on the
    // build is source-agnostic: git and zip reach every stage identically.
    const source = pipeline.source || { type: 'zip' };
    if (source.type === 'zip') {
      if (!uploadedZipPath) {
        throw bad('zip source: upload a .zip archive when you trigger this build');
      }
      await fs.mkdir(workspace, { recursive: true });
      const dest = path.join(workspace, 'workspace.zip');
      try {
        await fs.rename(uploadedZipPath, dest);
      } catch {
        // Temp upload can live on a different mount than the Ceph workspace
        // root, so a cross-device rename fails EXDEV → fall back to copy.
        await fs.copyFile(uploadedZipPath, dest);
        await fs.rm(uploadedZipPath, { force: true }).catch(() => {});
      }
    } else if (uploadedZipPath) {
      // A file was uploaded but this pipeline pulls from git — discard it.
      await fs.rm(uploadedZipPath, { force: true }).catch(() => {});
    }

    // Snapshot the pipeline's stages into the build. Later edits to the
    // pipeline don't rewrite this build's record — audit trail stays
    // pinned to what actually ran.
    const stages = pipeline.stages.map((s) => ({
      id: s.id,
      name: s.name,
      action: s.action,
      actionVersion: s.actionVersion || null,
      with: s.with || {},
      needs: s.needs || [],
      enabled: s.enabled !== false,
      continueOnError: !!s.continueOnError,
      timeoutSec: s.timeoutSec || null,
      // Execution state
      status: 'pending',
      attempt: 0,
      startedAt: null,
      completedAt: null,
      durationMs: null,
      outputs: null,
      error: null,
    }));

    // Decide the build type from the actual code, overriding what the caller
    // declared. Best-effort: any failure leaves `stages` exactly as snapshotted.
    await this._retypeFromDetection({ stages, source, workspace, pipeline }).catch((err) =>
      this.logger.warn(`[builds] type detection skipped: ${err.message}`));

    const record = {
      id,
      pipelineId,
      customerId: customerId || pipeline.customerId,
      pipelineSnapshot: {
        name: pipeline.name,
        updatedAt: pipeline.updatedAt,
        // Freeze type + source onto the build too — retries and audit
        // should use the source that was in effect at dispatch time,
        // not whatever the pipeline looks like now.
        type: pipeline.type || 'custom',
        source,
      },
      // Hoist source to the top level for convenient access in _populateSource
      // without reaching into the snapshot each time.
      source,
      type: pipeline.type || 'custom',
      trigger,
      inputs,            // build-level inputs, referenceable as ${inputs.foo}
      workspace,
      stages,
      status: 'queued',
      createdAt: now,
      startedAt: null,
      completedAt: null,
      durationMs: null,
      error: null,
    };

    await this.redis.set(`build:${id}`, JSON.stringify(record));
    const score = Date.now();
    await this.redis.zAdd('builds:recent', { score, value: id });
    await this.redis.zAdd(`pipeline:${pipelineId}:builds`, { score, value: id });
    await this.redis.zAdd(`customer:${record.customerId}:builds`, { score, value: id });

    await this._emitBuild(id, 'build.created', {
      pipelineId, customerId: record.customerId, trigger: trigger.type,
    });

    // Drive it forward if there's capacity, otherwise leave it genuinely
    // queued. Either way the route returns immediately — admission is a
    // handful of KeyDB ops, the build itself is fire-and-forget.
    await this._admit(id, record.customerId);
    return record;
  }

  async get(id) {
    const raw = await this.redis.get(`build:${id}`);
    return raw ? JSON.parse(raw) : null;
  }

  async list({ customerId = null, pipelineId = null, status = null, limit = 50, offset = 0 } = {}) {
    const indexKey = pipelineId
      ? `pipeline:${pipelineId}:builds`
      : customerId
        ? `customer:${customerId}:builds`
        : 'builds:recent';
    const total = await this.redis.zCard(indexKey);
    const ids = await this.redis.zRange(
      indexKey,
      -(offset + limit),
      -(offset + 1),
      { REV: true }
    );
    const builds = [];
    for (const id of ids) {
      const b = await this.get(id);
      if (!b) continue;
      if (status && b.status !== status) continue;
      builds.push(b);
    }
    return { builds, total };
  }

  // ─── Execution ────────────────────────────────────────────────────────

  // ─── Admission control ──────────────────────────────────────────────

  /**
   * Run `id` now if a slot is free, otherwise leave it queued.
   *
   * Never throws for capacity reasons: a deferred build is a normal
   * outcome, not an error. Callers get their record back either way and
   * the UI reads `status: 'queued'` until a slot frees.
   */
  async _admit(id, customerId) {
    const slot = await this._acquireSlot(id, customerId);
    if (slot === null) {
      await this.redis.rPush(BUILD_PENDING_KEY, id);
      const depth = await this.redis.lLen(BUILD_PENDING_KEY).catch(() => null);
      await this._emitBuild(id, 'build.queued', {
        reason: 'at_capacity',
        limit: BUILD_MAX_CONCURRENT,
        perCustomerLimit: BUILD_MAX_PER_CUSTOMER,
        queueDepth: depth,
      });
      return false;
    }
    this._runGuarded(id, customerId, slot);
    return true;
  }

  /**
   * Claim a concurrency slot. Returns the slot index, or null when the
   * cluster (or this customer) is already at its limit.
   *
   * SET NX is the whole interlock — three building-api replicas race for
   * the same keys and exactly one wins each. The per-customer set is
   * checked first so one noisy account can't occupy every global slot;
   * that check is read-then-write and can overshoot by one under a tight
   * race, which the global cap bounds.
   */
  async _acquireSlot(buildId, customerId) {
    if (customerId && BUILD_MAX_PER_CUSTOMER > 0) {
      const active = await this.redis.sCard(customerActiveKey(customerId)).catch(() => 0);
      if (active >= BUILD_MAX_PER_CUSTOMER) return null;
    }

    for (let n = 0; n < BUILD_MAX_CONCURRENT; n += 1) {
      const won = await this.redis.set(slotKey(n), buildId, {
        NX: true,
        EX: BUILD_SLOT_TTL_SEC,
      });
      if (!won) continue;

      this._slots.set(buildId, n);
      if (customerId) {
        await this.redis.sAdd(customerActiveKey(customerId), buildId).catch(() => {});
        // Backstop: the set is maintained by release, but a hard crash
        // shouldn't strand a customer at their limit forever.
        await this.redis.expire(customerActiveKey(customerId), BUILD_SLOT_TTL_SEC * 2).catch(() => {});
      }
      return n;
    }
    return null;
  }

  async _releaseSlot(buildId, customerId, slot) {
    const n = slot != null ? slot : this._slots.get(buildId);
    this._slots.delete(buildId);
    if (n != null) await this.redis.del(slotKey(n)).catch(() => {});
    if (customerId) {
      await this.redis.sRem(customerActiveKey(customerId), buildId).catch(() => {});
    }
  }

  /**
   * Execute a build with its slot released no matter how it ends, then
   * pull the next queued build forward. The finally is load-bearing: an
   * executor crash that skipped release would permanently shrink cluster
   * build capacity by one.
   */
  _runGuarded(id, customerId, slot) {
    this._execute(id)
      .catch((err) => {
        this.logger.error(`[build ${id}] executor crashed: ${err.message}`);
      })
      .finally(async () => {
        try {
          await this._releaseSlot(id, customerId, slot);
          await this._drain();
        } catch (err) {
          this.logger.error(`[build ${id}] slot release failed: ${err.message}`);
        }
      });
  }

  /**
   * Start queued builds until slots run out or the queue empties.
   *
   * Builds that went terminal while waiting (cancelled, or deleted) are
   * dropped rather than run — cancel() doesn't reach into the list.
   */
  async _drain() {
    for (let i = 0; i < BUILD_MAX_CONCURRENT; i += 1) {
      const id = await this.redis.lPop(BUILD_PENDING_KEY);
      if (!id) return;

      const build = await this.get(id);
      if (!build || BUILD_TERMINAL.has(build.status)) continue;

      const slot = await this._acquireSlot(id, build.customerId);
      if (slot === null) {
        // No capacity — put it back at the head so ordering holds.
        await this.redis.lPush(BUILD_PENDING_KEY, id);
        return;
      }
      await this._emitBuild(id, 'build.dequeued', { slot });
      this._runGuarded(id, build.customerId, slot);
    }
  }

  async _execute(id) {
    const build = await this.get(id);
    if (!build) return;
    if (BUILD_TERMINAL.has(build.status)) return;

    await fs.mkdir(build.workspace, { recursive: true });

    await this._patchBuild(id, {
      status: 'running',
      startedAt: build.startedAt || new Date().toISOString(),
    });
    await this._emitBuild(id, 'build.running', { workspace: build.workspace });

    // Populate workspace from pipeline source BEFORE any stage runs. If
    // this fails the build fails outright — stages depend on a
    // populated workspace and retrying source is a build-level concern,
    // not a stage concern.
    try {
      await this._populateSource(id);
    } catch (err) {
      const msg = err && err.message ? err.message : String(err);
      await this._emitBuild(id, 'source.failed', {
        type: build.source?.type || 'unknown',
        error: msg,
      });
      const completedAt = new Date().toISOString();
      const durationMs = build.startedAt ? new Date(completedAt) - new Date(build.startedAt) : null;
      await this._patchBuild(id, {
        status: 'failed',
        completedAt,
        durationMs,
        error: `source_failed: ${msg}`,
      });
      return;
    }

    // Mark disabled stages up-front so the DAG scan never considers
    // them. Disabled stages are transparently bypassed — downstream
    // `needs` that reference a disabled stage will observe status
    // `skipped_disabled` and be skipped themselves (since their input
    // templates against ${stages.<disabled>.outputs.*} won't resolve).
    for (const stage of build.stages) {
      if (stage.enabled === false && stage.status === 'pending') {
        await this._markStage(id, stage.id, {
          status: 'skipped',
          error: 'stage disabled in pipeline config',
          completedAt: new Date().toISOString(),
        });
        await this._emitStage(id, stage.id, 'warn', 'stage.disabled',
          'stage skipped — toggled off in the pipeline config',
          { enabled: false });
      }
    }

    // Simple DAG executor — repeated scans picking up stages whose needs
    // are all satisfied. Stops when no stage made progress and something
    // is still pending (means a cycle or a missed dependency, treat as
    // build failure). Concurrency left at 1 for the first cut; going
    // parallel later is safe because stages write to disjoint workspace
    // subdirs keyed by stageId.
    let progressed = true;
    while (progressed) {
      progressed = false;
      const current = await this.get(id);
      if (!current) return;
      if (BUILD_TERMINAL.has(current.status)) return;

      for (const stage of current.stages) {
        if (stage.status !== 'pending') continue;
        if (stage.enabled === false) continue; // already marked skipped

        // Disabled dependencies are treated as transparently bypassed —
        // they count as "satisfied" so downstream stages that don't
        // actually reference the skipped stage's outputs still run. If
        // they DO reference outputs they'll fail post-resolution schema
        // validation, which is the correct signal to the user.
        const needsMet = stage.needs.every((n) => {
          const dep = current.stages.find((s) => s.id === n);
          if (!dep) return false;
          if (dep.enabled === false) return true;
          return dep.status === 'succeeded';
        });
        const needsFailed = stage.needs.some((n) => {
          const dep = current.stages.find((s) => s.id === n);
          if (!dep || dep.enabled === false) return false;
          return dep.status === 'failed';
        });
        const needsSkippedNonDisabled = stage.needs.some((n) => {
          const dep = current.stages.find((s) => s.id === n);
          if (!dep || dep.enabled === false) return false;
          return dep.status === 'skipped';
        });
        if (needsFailed || needsSkippedNonDisabled) {
          await this._markStage(id, stage.id, {
            status: 'skipped',
            error: 'upstream dependency failed or was skipped',
            completedAt: new Date().toISOString(),
          });
          await this._emitStage(id, stage.id, 'error', 'schedule', 'stage skipped — upstream dependency failed');
          progressed = true;
          continue;
        }
        if (!needsMet) continue;

        progressed = true;
        await this._runStage(id, stage.id);
      }
    }

    // Build outcome
    const final = await this.get(id);
    if (!final) return;
    const anyFailed = final.stages.some((s) => s.status === 'failed' && !s.continueOnError);
    const anyPending = final.stages.some((s) => !STAGE_TERMINAL.has(s.status));
    let outcome;
    if (anyFailed) outcome = 'failed';
    else if (anyPending) outcome = 'failed'; // cycle / deadlock
    else outcome = 'succeeded';

    const completedAt = new Date().toISOString();
    const durationMs = final.startedAt ? new Date(completedAt) - new Date(final.startedAt) : null;
    await this._patchBuild(id, {
      status: outcome,
      completedAt,
      durationMs,
      error: outcome === 'failed' && anyPending && !anyFailed
        ? 'dag_deadlock: no runnable stages but some remained pending (check stage.needs)'
        : null,
    });
    await this._emitBuild(id, `build.${outcome}`, {
      durationMs,
      stageCount: final.stages.length,
      failedStages: final.stages.filter((s) => s.status === 'failed').map((s) => s.id),
    });
  }

  // Extract a human-legible failure reason from a stage's (merged) log, so the
  // build/stage record's `error` shows what actually went wrong (a vite/npm/
  // railpack error) instead of a generic "alloc terminated failed" message.
  async _failureReason(buildId, stageId) {
    const log = await this.recentStageLog(buildId, stageId, 500).catch(() => []);
    if (!log || !log.length) return null;
    const strip = (s) => String(s)
      .replace(/\[[0-9;]*m/g, '')      // ANSI colour
      .replace(/^#\d+\s+[\d.]+\s+/, '')       // buildkit "#13 1.585 " prefix
      .replace(/^\s+/, '')
      .trim();
    const lines = log.map((l) => strip(l.line ?? l.message ?? '')).filter(Boolean);
    // Strong signals first; return the LAST match (closest to the failure).
    const patterns = [
      /rollup failed to resolve .*/i,
      /\[vite\]:.*/i,
      /error during build:.*/i,
      /module not found:.*/i,
      /cannot find module .*/i,
      /npm err!.*/i,
      /error ts\d+:.*/i,
      /\berror\b:.*/i,
      /did not complete successfully.*exit code.*/i,
    ];
    for (const p of patterns) {
      const hit = lines.filter((ln) => p.test(ln));
      if (hit.length) return hit[hit.length - 1].slice(0, 400);
    }
    return null;
  }

  async _runStage(buildId, stageId) {
    const buildBefore = await this.get(buildId);
    const stage = buildBefore.stages.find((s) => s.id === stageId);
    const action = this.actions.get(stage.action);
    if (!action) {
      await this._markStage(buildId, stageId, {
        status: 'failed',
        error: `unknown action ${stage.action}`,
        completedAt: new Date().toISOString(),
      });
      await this._emitStage(buildId, stageId, 'error', 'schedule', `unknown action ${stage.action}`);
      return;
    }

    const startedAt = new Date().toISOString();
    await this._markStage(buildId, stageId, {
      status: 'running',
      startedAt,
      attempt: (stage.attempt || 0) + 1,
    });
    await this._emitStage(buildId, stageId, 'info', 'start', `stage started — action ${action.id}@${action.version}`, {
      action: action.id, version: action.version, attempt: (stage.attempt || 0) + 1,
    });

    // Resolve ${stages.X.outputs.Y} and ${inputs.Z} placeholders.
    const resolvedInputs = resolveTemplates(stage.with || {}, {
      inputs: buildBefore.inputs,
      stages: stagesAsContext(buildBefore.stages),
      build: { id: buildId, workspace: buildBefore.workspace },
    });

    // Re-validate against the action schema post-resolution. Catches
    // the case where a template resolved to undefined or the wrong type.
    const validation = this.actions.validateInputs(action.id, resolvedInputs);
    if (!validation.valid) {
      const msg = validation.errors.map((e) => `${e.path} · ${e.code} · ${e.message}`).join('; ');
      await this._markStage(buildId, stageId, {
        status: 'failed',
        error: `input validation failed after template resolution: ${msg}`,
        completedAt: new Date().toISOString(),
      });
      await this._emitStage(buildId, stageId, 'error', 'validate', 'post-resolution input validation failed', {
        errors: validation.errors, resolved: resolvedInputs,
      });
      return;
    }

    let outputs = null;
    let errorMsg = null;
    try {
      const handler = this.handlers.get(action.id);
      if (!handler) {
        // Kind-based fallback for actions we haven't wired a concrete
        // handler for yet. Explicit unimplemented > silent success.
        await this._markStage(buildId, stageId, {
          status: 'skipped_unimplemented',
          completedAt: new Date().toISOString(),
          error: `no handler registered for action ${action.id} (kind=${action.runner?.kind || 'unknown'})`,
        });
        await this._emitStage(buildId, stageId, 'warn', 'skip',
          `skipped — handler for ${action.id} not yet implemented`, { runnerKind: action.runner?.kind });
        return;
      }

      outputs = await handler({
        build: buildBefore,
        stage,
        inputs: resolvedInputs,
        workspace: path.join(buildBefore.workspace, stageId),
        logger: this.logger,
        emit: (level, phase, message, ctx) =>
          this._emitStage(buildId, stageId, level, phase, message, ctx),
        log: (line, streamName = 'stdout') =>
          this._appendStageLog(buildId, stageId, line, streamName),
      }) || {};
    } catch (err) {
      errorMsg = err && err.message ? err.message : String(err);
      // The handler's message is usually generic ("Nomad alloc … terminated
      // failed: unknown"). The REAL reason (npm/vite/railpack output) lives in
      // the log — surface it into the error so the failure is legible from the
      // build record itself, not only from the raw log stream.
      const reason = await this._failureReason(buildId, stageId).catch(() => null);
      if (reason) errorMsg = reason;
      await this._emitStage(buildId, stageId, 'error', 'execute', errorMsg, {
        stack: err && err.stack ? err.stack.split('\n').slice(0, 5) : undefined,
      });
    }

    const completedAt = new Date().toISOString();
    const durationMs = new Date(completedAt) - new Date(startedAt);

    if (errorMsg) {
      await this._markStage(buildId, stageId, {
        status: 'failed',
        error: errorMsg,
        completedAt,
        durationMs,
      });
      return;
    }

    // Validate outputs — handler bugs shouldn't poison downstream stages.
    const ov = this.actions.validateOutputs(action.id, outputs);
    if (!ov.valid) {
      const msg = ov.errors.map((e) => `${e.path} · ${e.code} · ${e.message}`).join('; ');
      await this._markStage(buildId, stageId, {
        status: 'failed',
        error: `handler output did not match schema: ${msg}`,
        completedAt,
        durationMs,
      });
      await this._emitStage(buildId, stageId, 'error', 'validate',
        `handler output did not match declared schema for ${action.id}`, { errors: ov.errors, outputs });
      return;
    }

    await this.redis.set(`build:${buildId}:stage:${stageId}:output`, JSON.stringify(outputs));
    await this._markStage(buildId, stageId, {
      status: 'succeeded',
      outputs,
      completedAt,
      durationMs,
    });
    await this._emitStage(buildId, stageId, 'info', 'finish', `stage succeeded in ${durationMs}ms`, {
      outputs,
    });
  }

  // ─── Source population ────────────────────────────────────────────────
  //
  // Runs once per build, before any stage. Mirrors how Jenkins' "SCM
  // step" and Vercel's "clone source" run outside the pipeline steps —
  // the workspace is a precondition for everything else. Emits
  // `source.populated` on success, `source.failed` on error; source
  // failure fails the build without running any stage.

  async _populateSource(buildId) {
    const build = await this.get(buildId);
    if (!build) return;
    const source = build.source || { type: 'zip' };
    const workspace = build.workspace;
    await fs.mkdir(workspace, { recursive: true });

    if (source.type === 'zip') {
      // The archive was uploaded when the build was triggered and staged as
      // <workspace>/workspace.zip by create(). Extract it in place — stages
      // run under subdirs keyed by stageId, so the unpacked project sitting
      // at the workspace root is fine.
      const zip = path.join(workspace, 'workspace.zip');
      if (!fsSync.existsSync(zip)) {
        throw new Error(`zip source: no workspace.zip at ${zip} — upload a .zip archive when you trigger the build`);
      }
      // Extract in place — stages run under subdirs keyed by stageId,
      // so putting the unpacked project at the workspace root is fine.
      await pexecFile('unzip', ['-q', '-o', zip, '-d', workspace]);
      await this._emitBuild(buildId, 'source.populated', {
        type: 'zip', workspace, zipPath: zip,
      });
      return;
    }

    if (source.type === 'git') {
      const { url, ref = 'main', depth = 1, token } = source;
      if (!url) throw new Error('git source: url is required');
      // Splice token into the clone URL for private repos. We never log
      // the substituted URL and we redact on error.
      let cloneUrl = url;
      if (token && /^https?:/i.test(url)) {
        try {
          const u = new URL(url);
          u.username = token;
          cloneUrl = u.toString();
        } catch {
          // fall back to raw url if URL() can't parse it
          cloneUrl = url;
        }
      }
      const args = ['clone', '--depth', String(depth), '--single-branch'];
      if (ref && ref !== 'HEAD') args.push('--branch', ref);
      args.push(cloneUrl, workspace);

      let commit = '';
      try {
        await pexecFile('git', args, { timeout: 180_000 });
      } catch (err) {
        const detail = (err.stderr || err.message || '').toString();
        const redacted = token ? detail.split(token).join('***') : detail;
        throw new Error(`git clone failed: ${redacted.slice(0, 500)}`);
      }
      try {
        const { stdout } = await pexecFile('git', ['-C', workspace, 'rev-parse', 'HEAD']);
        commit = stdout.trim();
      } catch { /* non-fatal */ }

      // Leave the same shape the zip branch does: unpacked tree at the
      // workspace root AND a workspace.zip beside it. The Nomad runner
      // agent's only entry point is `unzip $WORKSPACE_PATH`, so without
      // this a git-sourced build clones fine and then dies at the first
      // build stage with "no workspace.zip at build root".
      //
      // Written beside the workspace first — zipping a directory into a
      // file inside that same directory races with the archive it's
      // writing. It has to be the workspace's *parent*, not os.tmpdir():
      // /data is a Ceph mount, so a rename from /tmp fails EXDEV.
      // `.git` is excluded: it's the bulk of the bytes and a build never
      // needs history.
      const tmpZip = path.join(workspace, '..', `${buildId}-workspace.zip.tmp`);
      try {
        await pexecFile('zip', ['-r', '-q', '-X', tmpZip, '.', '-x', '.git/*'], {
          cwd: workspace,
          timeout: 300_000,
          maxBuffer: 16 * 1024 * 1024,
        });
        await fs.rename(tmpZip, path.join(workspace, 'workspace.zip'));
      } catch (err) {
        await fs.rm(tmpZip, { force: true }).catch(() => {});
        throw new Error(`git source: failed to package workspace: ${(err.stderr || err.message || '').toString().slice(0, 300)}`);
      }

      await this._emitBuild(buildId, 'source.populated', {
        type: 'git', workspace, url, ref, commit,
      });
      return;
    }

    throw new Error(`unknown source.type "${source.type}"`);
  }

  // ─── Retry / Resume ───────────────────────────────────────────────────

  /**
   * Retry a single stage. Resets that stage (and any of its downstream
   * dependents) to `pending` and restarts the executor. Optional
   * `overrides` patches the stage's `with` inputs before rerun.
   */
  async retryStage(buildId, stageId, { overrides } = {}) {
    const build = await this.get(buildId);
    if (!build) throw notFound('build_not_found');
    const idx = build.stages.findIndex((s) => s.id === stageId);
    if (idx < 0) throw notFound('stage_not_found');

    // Stages to reset: the target + any that transitively need it.
    const resetIds = new Set([stageId]);
    let grew = true;
    while (grew) {
      grew = false;
      for (const s of build.stages) {
        if (resetIds.has(s.id)) continue;
        if ((s.needs || []).some((n) => resetIds.has(n))) {
          resetIds.add(s.id);
          grew = true;
        }
      }
    }

    build.stages = build.stages.map((s) => {
      if (!resetIds.has(s.id)) return s;
      const patch = {
        ...s,
        status: 'pending',
        startedAt: null, completedAt: null, durationMs: null,
        outputs: null, error: null,
      };
      if (s.id === stageId && overrides) {
        patch.with = { ...(s.with || {}), ...overrides };
      }
      return patch;
    });
    build.status = 'queued';
    build.completedAt = null;
    build.error = null;
    await this.redis.set(`build:${buildId}`, JSON.stringify(build));
    await this._emitBuild(buildId, 'build.retried', { stageId, resetIds: [...resetIds] });

    // Retries take a slot like any other run — a retry storm is exactly
    // the shape of traffic this gate exists to absorb.
    await this._admit(buildId, build.customerId);
    return build;
  }

  /** Continue a failed build from the first non-succeeded stage. */
  async resume(buildId) {
    const build = await this.get(buildId);
    if (!build) throw notFound('build_not_found');
    const firstBad = build.stages.find((s) => s.status !== 'succeeded' && s.status !== 'skipped');
    if (!firstBad) throw bad('nothing_to_resume');
    return this.retryStage(buildId, firstBad.id);
  }

  async cancel(buildId, { reason = 'canceled_by_user' } = {}) {
    const build = await this.get(buildId);
    if (!build) throw notFound('build_not_found');
    if (BUILD_TERMINAL.has(build.status)) return build;
    build.status = 'canceled';
    build.completedAt = new Date().toISOString();
    build.error = reason;
    // Stages that were actually in-flight — these may have a live Nomad job.
    const running = [];
    for (const s of build.stages) {
      if (s.status === 'pending' || s.status === 'running') {
        if (s.status === 'running') running.push(s);
        s.status = 'skipped';
        s.completedAt = s.completedAt || build.completedAt;
        s.error = s.error || 'canceled';
      }
    }
    await this.redis.set(`build:${buildId}`, JSON.stringify(build));
    await this._emitBuild(buildId, 'build.canceled', { reason });

    // Reap the Nomad job(s). Without this the alloc keeps running after the
    // build record goes terminal — an orphan that polls "alloc is running"
    // forever and never frees its build slot. Best-effort and idempotent.
    if (this.nomadStop) {
      await Promise.all(running.map((s) =>
        Promise.resolve(this.nomadStop({ buildId, stageId: s.id }))
          .catch((err) => this.logger.warn(`[builds] cancel: stop stage ${s.id} failed: ${err.message}`))
      ));
    }
    return build;
  }

  /**
   * Override the build's declared stage type with what the code actually is.
   * Detects static-vs-container from the staged zip (via the AI sidecar) or the
   * git repo (via Railpack), and if it disagrees with the declared build stage,
   * rebuilds the build+deploy stages for the detected type — preserving the
   * target domain/aliases. Mutates `stages` in place. Fully best-effort: on any
   * problem it returns without touching `stages`, so a build is never worsened.
   */
  async _retypeFromDetection({ stages, source, workspace, pipeline }) {
    if (!this.manifests) return;
    const buildStage = stages.find((s) => s.id === 'build');
    if (!buildStage) return;
    const currentType =
      buildStage.action === 'build.container' ? 'container'
      : buildStage.action === 'build.node' ? 'node'
      : buildStage.action === 'build.static' ? 'static'
      : null;
    if (!currentType) return;

    // Detect from the real source.
    let detected = null;
    if (source.type === 'zip' && this.detector && this.detector.available) {
      const zipPath = path.join(workspace, 'workspace.zip');
      if (fsSync.existsSync(zipPath)) detected = await this.detector.classifyZip(zipPath);
    } else if ((source.type === 'git' || source.url) && this.repoDetect) {
      detected = await this.repoDetect.detect({
        url: source.url, ref: source.ref, token: source.token, rootDir: source.rootDir,
      });
    }
    if (!detected || detected.ok === false || !detected.type) return;

    const detectedType = detected.type === 'container' ? 'container' : 'static';
    // Already correct (or node, which we leave alone) → nothing to do.
    if (detectedType === currentType) return;
    if (currentType === 'node' && detectedType === 'static') return;

    const deployStage = stages.find((s) => s.id === 'deploy') || stages.find((s) => (s.needs || []).includes('build'));
    const domain = (deployStage && deployStage.with && deployStage.with.domain) || 'build-only.invalid';
    const aliases = (deployStage && deployStage.with && deployStage.with.aliases) || [];
    const rootDir = (buildStage.with && buildStage.with.rootDir) || '.';

    const newStages = this.manifests.toStages({
      type: detectedType,
      domain, aliases, rootDir,
      installCommand: detected.installCommands ? detected.installCommands.join(' && ') : null,
      buildCommand: detected.buildCommands ? detected.buildCommands.join(' && ') : null,
      outputDir: detected.outputDir || null,
      startCommand: detected.startCommand || null,
      toolchain: /flutter|dart/i.test(`${detected.framework || ''} ${detected.runtime || ''}`) ? 'flutter' : null,
    });
    if (!Array.isArray(newStages) || !newStages.length) return;

    const keepDeploy = !!deployStage;
    const rebuilt = newStages
      .filter((ns) => keepDeploy || ns.id === 'build')
      .map((ns) => ({
        id: ns.id, name: ns.name, action: ns.action, actionVersion: null,
        with: ns.with || {}, needs: ns.needs || [],
        enabled: true, continueOnError: false, timeoutSec: null,
        status: 'pending', attempt: 0, startedAt: null, completedAt: null,
        durationMs: null, outputs: null, error: null,
      }));
    stages.length = 0;
    stages.push(...rebuilt);
    this.logger.info(`[builds] retyped ${currentType} → ${detectedType} from ${source.type} detection (domain=${domain})`);
  }

  // ─── Deletion / cleanup ──────────────────────────────────────────────
  // Removing a build/pipeline/app must reclaim what the build produced —
  // otherwise workspaces, artifact dirs and registry images leak forever.

  // On-disk paths a build owns: its workspace + per-stage artifact dirs +
  // any absolute artifact paths recorded in stage outputs.
  _buildDiskPaths(build) {
    const paths = new Set();
    if (build.workspace) paths.add(build.workspace);
    const root = process.env.ARTIFACT_ROOT || '/data/artifacts';
    for (const s of build.stages || []) {
      paths.add(path.join(root, `${build.id}-${s.id}`));
      const o = s.outputs || {};
      for (const k of ['artifactPath', 'artifactZip']) {
        if (typeof o[k] === 'string' && o[k].startsWith('/')) paths.add(o[k]);
      }
    }
    return [...paths];
  }

  // Registry images a build pushed (container builds record an imageRef).
  _buildImageRefs(build) {
    const refs = [];
    for (const s of build.stages || []) {
      const r = s.outputs && s.outputs.imageRef;
      if (typeof r === 'string' && r) refs.push(r);
    }
    return refs;
  }

  /**
   * Delete just the artifacts a build produced (disk dirs + registry images),
   * leaving the build record and its history intact.
   */
  async deleteBuildArtifacts(buildId) {
    const build = await this.get(buildId);
    if (!build) throw notFound('build_not_found');
    const removed = { paths: [], images: [] };
    for (const p of this._buildDiskPaths(build)) {
      try { await fs.rm(p, { recursive: true, force: true }); removed.paths.push(p); }
      catch (err) { this.logger.warn(`[builds] rm ${p}: ${err.message}`); }
    }
    const registry = require('../utils/registry');
    for (const ref of this._buildImageRefs(build)) {
      removed.images.push(await registry.deleteImage(ref, { logger: this.logger }));
    }
    await this._emitBuild(buildId, 'build.artifacts.deleted', { removed }).catch(() => {});
    return removed;
  }

  /**
   * Delete a build entirely: cancel it if still in-flight (reaps the Nomad
   * job), remove its artifacts (unless keepArtifacts), then drop the record,
   * its event/log streams and its slot in the pipeline index.
   */
  async deleteBuild(buildId, { keepArtifacts = false } = {}) {
    const build = await this.get(buildId);
    if (!build) throw notFound('build_not_found');
    if (!BUILD_TERMINAL.has(build.status)) {
      await this.cancel(buildId, { reason: 'deleted' }).catch((e) =>
        this.logger.warn(`[builds] delete: cancel ${buildId} failed: ${e.message}`));
    }
    let artifacts = null;
    if (!keepArtifacts) {
      artifacts = await this.deleteBuildArtifacts(buildId).catch((e) => ({ error: e.message }));
    }
    const keys = [`build:${buildId}`, `build:${buildId}:events`];
    for (const s of build.stages || []) {
      keys.push(`build:${buildId}:stage:${s.id}:events`, `build:${buildId}:stage:${s.id}:log`);
    }
    await this.redis.del(keys).catch(() => {});
    // A build is indexed in THREE zsets — drop it from all of them, or it
    // keeps showing in lists after deletion.
    await this.redis.zRem('builds:recent', buildId).catch(() => {});
    if (build.pipelineId) {
      await this.redis.zRem(`pipeline:${build.pipelineId}:builds`, buildId).catch(() => {});
    }
    if (build.customerId) {
      await this.redis.zRem(`customer:${build.customerId}:builds`, buildId).catch(() => {});
    }
    return { ok: true, buildId, artifacts };
  }

  /**
   * Delete every build under a pipeline (record + streams + artifacts).
   * Used by pipeline delete (?purgeBuilds) and the app cascade.
   */
  async deletePipelineBuilds(pipelineId, opts = {}) {
    const ids = await this.redis.zRange(`pipeline:${pipelineId}:builds`, 0, -1).catch(() => []);
    const results = [];
    for (const id of ids) {
      results.push(await this.deleteBuild(id, opts).catch((e) => ({ buildId: id, error: e.message })));
    }
    await this.redis.del(`pipeline:${pipelineId}:builds`).catch(() => {});
    return { pipelineId, count: results.length, results };
  }

  // ─── Streams / events ────────────────────────────────────────────────

  async recentBuildEvents(id, limit = 200) {
    return xrev(this.redis, `build:${id}:events`, limit);
  }

  async recentStageEvents(buildId, stageId, limit = 200) {
    // The Nomad runner streams to `job:<buildId>-<stageId>:*` (its JOB_ID),
    // while the pipeline writes `build:<id>:stage:<stageId>:*`. Merge both so
    // the runner's own logs/events (railpack, npm, vite output — where build
    // failures actually surface) are visible through the stage API, instead
    // of being silently stranded in a key nothing reads.
    return this._mergedStream(
      [`build:${buildId}:stage:${stageId}:events`, `job:${buildId}-${stageId}:events`],
      limit,
    );
  }

  // Merge several stream keys chronologically by stream id, keeping the last N.
  async _mergedStream(keys, limit) {
    const all = [];
    for (const k of keys) {
      for (const row of await xrev(this.redis, k, limit)) all.push(row);
    }
    all.sort((a, b) => cmpStreamId(a.id, b.id));
    return all.slice(-limit);
  }

  async recentStageLog(buildId, stageId, limit = 500) {
    return this._mergedStream(
      [`build:${buildId}:stage:${stageId}:log`, `job:${buildId}-${stageId}:log`],
      limit,
    );
  }

  // ─── Blocking tails (for SSE live-tail) ──────────────────────────────
  // Each returns { events|lines, lastId }. Pass a DEDICATED client
  // (redis.duplicate()) — the shared client must never block.

  async tailStream(key, lastId = '$', { limit = 200, blockMs = 5000, client } = {}) {
    const r = client || this.redis;
    try {
      const res = await r.xRead({ key, id: lastId }, { COUNT: limit, BLOCK: blockMs });
      if (!res) return { rows: [], lastId };
      const messages = (res[0] && res[0].messages) || [];
      const rows = messages.map((m) => ({ id: m.id, ...m.message }));
      const newLast = rows.length ? rows[rows.length - 1].id : lastId;
      return { rows, lastId: newLast };
    } catch (err) {
      this.logger.error(`[build tail ${key}] ${err.message}`);
      return { rows: [], lastId };
    }
  }

  tailBuildEvents(id, lastId, opts) {
    return this.tailStream(`build:${id}:events`, lastId, opts);
  }

  tailStageEvents(buildId, stageId, lastId, opts) {
    return this.tailStream(`build:${buildId}:stage:${stageId}:events`, lastId, opts);
  }

  tailStageLog(buildId, stageId, lastId, opts) {
    return this.tailStream(`build:${buildId}:stage:${stageId}:log`, lastId, opts);
  }

  // ─── Internal ─────────────────────────────────────────────────────────

  async _patchBuild(id, patch) {
    const current = await this.get(id);
    if (!current) return;
    const next = { ...current, ...patch, updatedAt: new Date().toISOString() };
    await this.redis.set(`build:${id}`, JSON.stringify(next));
  }

  async _markStage(buildId, stageId, patch) {
    const current = await this.get(buildId);
    if (!current) return;
    current.stages = current.stages.map((s) => s.id === stageId ? { ...s, ...patch } : s);
    current.updatedAt = new Date().toISOString();
    await this.redis.set(`build:${buildId}`, JSON.stringify(current));
  }

  async _emitBuild(id, type, context = {}) {
    try {
      await this.redis.xAdd(
        `build:${id}:events`, '*',
        { type, ts: new Date().toISOString(), context: safeJson(context) },
        { TRIM: { strategy: 'MAXLEN', strategyModifier: '~', threshold: BUILD_EVENTS_MAXLEN } }
      );
    } catch (err) {
      this.logger.warn(`[build ${id}] emitBuild(${type}) failed: ${err.message}`);
    }
    if (this.events) {
      this.events.publish(type, id, { context }).catch(() => {});
    }
  }

  async _emitStage(buildId, stageId, level, phase, message, context = {}) {
    try {
      await this.redis.xAdd(
        `build:${buildId}:stage:${stageId}:events`, '*',
        {
          level: String(level),
          phase: String(phase),
          message: String(message || '').slice(0, 2000),
          ts: new Date().toISOString(),
          context: safeJson(context),
        },
        { TRIM: { strategy: 'MAXLEN', strategyModifier: '~', threshold: STAGE_EVENTS_MAXLEN } }
      );
    } catch (err) {
      this.logger.warn(`[build ${buildId}/${stageId}] emitStage(${level},${phase}) failed: ${err.message}`);
    }
  }

  async _appendStageLog(buildId, stageId, line, streamName = 'stdout') {
    if (!line) return;
    try {
      await this.redis.xAdd(
        `build:${buildId}:stage:${stageId}:log`, '*',
        { stream: String(streamName), line: String(line).slice(0, 8000) },
        { TRIM: { strategy: 'MAXLEN', strategyModifier: '~', threshold: STAGE_LOG_MAXLEN } }
      );
    } catch (err) {
      this.logger.warn(`[build ${buildId}/${stageId}] appendLog failed: ${err.message}`);
    }
  }
}

// ─── Template resolution ───────────────────────────────────────────────
//
// Supports "${path.into.ctx}" tokens anywhere inside strings or nested
// objects/arrays. Unknown paths resolve to undefined (which will be
// caught by the post-resolution schema validator — better to see a
// schema error than silently substitute empty string).

function resolveTemplates(node, ctx) {
  if (node == null) return node;
  if (typeof node === 'string') return resolveString(node, ctx);
  if (Array.isArray(node)) return node.map((v) => resolveTemplates(v, ctx));
  if (typeof node === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(node)) out[k] = resolveTemplates(v, ctx);
    return out;
  }
  return node;
}

function resolveString(str, ctx) {
  const TOKEN = /\$\{\s*([^}]+)\s*\}/g;
  // If the entire string is a single ${…}, return the raw value so
  // typed fields (numbers, arrays) stay typed.
  const m = str.match(/^\$\{\s*([^}]+)\s*\}$/);
  if (m) return lookup(m[1].trim(), ctx);
  return str.replace(TOKEN, (_, expr) => {
    const v = lookup(expr.trim(), ctx);
    return v === undefined || v === null ? '' : (typeof v === 'string' ? v : JSON.stringify(v));
  });
}

function lookup(expr, ctx) {
  const parts = expr.split('.');
  let cur = ctx;
  for (const p of parts) {
    if (cur == null) return undefined;
    cur = cur[p];
  }
  return cur;
}

function stagesAsContext(stages) {
  const out = {};
  for (const s of stages) {
    out[s.id] = { outputs: s.outputs || {}, status: s.status };
  }
  return out;
}

// ─── Stream helpers ───────────────────────────────────────────────────

async function xrev(redis, key, limit = 200) {
  try {
    const rows = await redis.xRevRange(key, '+', '-', { COUNT: limit });
    return (rows || []).map((r) => ({ id: r.id, ...r.message })).reverse();
  } catch { return []; }
}

// Redis stream ids are "<ms>-<seq>"; compare numerically so merged streams
// stay in true chronological order (string compare mis-sorts different widths).
function cmpStreamId(a = '', b = '') {
  const [am, as] = String(a).split('-').map((n) => parseInt(n, 10) || 0);
  const [bm, bs] = String(b).split('-').map((n) => parseInt(n, 10) || 0);
  return am - bm || as - bs;
}

function safeJson(obj) {
  try { return JSON.stringify(obj).slice(0, 4000); }
  catch { return '{}'; }
}

// ─── Errors ───────────────────────────────────────────────────────────

function bad(msg) { return Object.assign(new Error(msg), { status: 400, expose: true }); }
function notFound(msg) { return Object.assign(new Error(msg), { status: 404, expose: true }); }

module.exports = BuildService;
module.exports.STAGE_TERMINAL = STAGE_TERMINAL;
module.exports.BUILD_TERMINAL = BUILD_TERMINAL;
