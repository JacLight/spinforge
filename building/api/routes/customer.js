/**
 * Customer-scoped HTTP surface for building-api.
 *
 * Mounted at /_api/customer behind authenticateCustomer (utils/customer-auth.js).
 * The shape mirrors the admin routes (pipelines / actions / builds) but every
 * list/create call is forced to req.customerId, and every fetch/cancel/etc.
 * asserts the resource belongs to the caller. Customer-supplied customerId
 * fields in the request body are ignored.
 *
 *   GET    /_api/customer/actions
 *   GET    /_api/customer/actions/:id
 *   GET    /_api/customer/actions/:id/schema
 *   POST   /_api/customer/pipelines/validate
 *   GET    /_api/customer/pipelines
 *   POST   /_api/customer/pipelines
 *   GET    /_api/customer/pipelines/:id
 *   PUT    /_api/customer/pipelines/:id
 *   DELETE /_api/customer/pipelines/:id
 *   GET    /_api/customer/builds
 *   POST   /_api/customer/builds
 *   GET    /_api/customer/builds/:id
 *   POST   /_api/customer/builds/:id/cancel
 *   POST   /_api/customer/builds/:id/resume
 *   POST   /_api/customer/builds/:id/stages/:stageId/retry
 *   GET    /_api/customer/builds/:id/events
 *   GET    /_api/customer/builds/:id/stages/:stageId
 *   GET    /_api/customer/builds/:id/artifacts/:stageId/:key
 */

const express = require('express');
const crypto = require('crypto');
const path = require('path');
const fs = require('fs');
const { spawn } = require('child_process');
const multer = require('multer');
const axios = require('axios');
const { UPLOADS_TMP } = require('../utils/constants');
const { monitorLinks, streamBuild, streamStage } = require('../utils/buildMonitor');

// Hosting API (sites/domains/certs live there). Used by the app cascade to
// tear down hosting while building-api tears down pipelines/builds/artifacts.
const HOSTING_API_URL = process.env.HOSTING_API_URL || 'https://api.spinforge.dev';

const router = express.Router();

// A zip-source pipeline is built by uploading the workspace archive when the
// build is triggered - the same 500MB ceiling and temp dir the admin builds
// route uses. Multer only engages for multipart requests, so existing JSON
// callers (git-source builds) fall straight through untouched.
fs.mkdirSync(UPLOADS_TMP, { recursive: true });
const upload = multer({
  dest: UPLOADS_TMP,
  limits: { fileSize: 500 * 1024 * 1024 },
});

// Accept the workspace archive under any of these field names, matching the
// admin builds route's convention.
const buildUpload = upload.fields([
  { name: 'workspace', maxCount: 1 },
  { name: 'zip', maxCount: 1 },
  { name: 'source', maxCount: 1 },
]);

const ARTIFACT_KEYS = new Set([
  'artifactPath', 'artifactZip', 'ipaPath', 'aab', 'apkPath',
  'signedPath', 'archivePath', 'imageRef', 'url',
]);

// ─── Actions (read-only, not customer-scoped) ────────────────────────────

router.get('/actions', (req, res) => {
  const all = req.app.locals.actions.list();
  const byCategory = {};
  for (const a of all) (byCategory[a.category] ||= []).push(a);
  res.json({ count: all.length, actions: all, byCategory });
});

router.get('/actions/:id', (req, res) => {
  const action = req.app.locals.actions.get(req.params.id);
  if (!action) return res.status(404).json({ error: 'action_not_found', id: req.params.id });
  const { _validateInputs, _validateOutputs, ...safe } = action;
  res.json(safe);
});

router.get('/actions/:id/schema', (req, res) => {
  const action = req.app.locals.actions.get(req.params.id);
  if (!action) return res.status(404).json({ error: 'action_not_found', id: req.params.id });
  res.json({
    id: action.id, version: action.version,
    inputs: action.inputs, outputs: action.outputs,
  });
});

// ─── Manifest ────────────────────────────────────────────────────────────
// Declarative hosting: POST a spinforge.json and SpinForge derives the
// pipeline, wires the repo as the source, and (unless autoDeploy is false)
// starts the build. Idempotent per (customer, manifest.name) so CI can call
// it on every push. Ownership comes from the sfc_ token, not the body.

// The JSON Schema the manifest is validated against. Developers point their
// editor's `$schema` at this for completion and inline errors.
router.get('/manifest/schema', (req, res) => {
  res.type('application/schema+json').json(req.app.locals.manifests.schema());
});

router.post('/manifest/validate', async (req, res, next) => {
  try {
    const manifests = req.app.locals.manifests;

    // Same code path a real deploy takes, stopping short of the first write:
    // same ownership check, same app-type resolution, same stages. Anything
    // computed separately here would be free to drift from what apply() does.
    const plan = await manifests.plan(manifests.parse(req.body, req.get('content-type')), {
      customerId: req.customerId,
    });

    res.json({
      valid: true,
      appId: plan.appId,
      domain: plan.domain,
      url: `https://${plan.domain}`,
      type: plan.type,
      stages: plan.stages.map((s) => ({ id: s.id, action: s.action })),
      unsupported: plan.unsupported,
      warnings: plan.warnings,
    });
  } catch (err) { next(err); }
});

router.post('/manifest', async (req, res, next) => {
  try {
    const manifests = req.app.locals.manifests;
    const out = await manifests.apply(manifests.parse(req.body, req.get('content-type')), {
      customerId: req.customerId,
      userEmail: req.userEmail,
    });
    res.status(out.created ? 201 : 200).json(out);
  } catch (err) { next(err); }
});

// ─── Pipelines ───────────────────────────────────────────────────────────

router.post('/pipelines/validate', async (req, res, next) => {
  try {
    const stages = (req.body && req.body.stages) || [];
    res.json(req.app.locals.pipelines.validateStages(stages));
  } catch (err) { next(err); }
});

router.get('/pipelines', async (req, res, next) => {
  try {
    const { limit, offset } = req.query;
    const out = await req.app.locals.pipelines.list({
      customerId: req.customerId,
      limit: Math.min(500, parseInt(limit, 10) || 50),
      offset: Math.max(0, parseInt(offset, 10) || 0),
    });
    res.json(out);
  } catch (err) { next(err); }
});

// Inspect a repository and report what SpinForge would build from it.
// Read-only: shallow clone into a temp dir, Railpack analysis, nothing
// written and nothing scheduled.
router.post('/pipelines/detect', async (req, res, next) => {
  try {
    const { url, ref, rootDir, token } = req.body || {};
    const result = await req.app.locals.repoDetect.detect({ url, ref, rootDir, token });
    if (!result.ok) return res.status(400).json(result);
    res.json(result);
  } catch (err) { next(err); }
});

// Auto pipeline: point at a repo, get a working pipeline.
//
// Pipelines already carry a git source, so making someone then choose a
// project type and hand-write build stages is asking them to restate what
// the repository already says. Railpack reads it and the stages are
// derived from that — the same derivation a manifest apply uses, so both
// entry points produce identical pipelines.
router.post('/pipelines/auto', async (req, res, next) => {
  try {
    const {
      url, ref, rootDir, token, name,
      mode = 'deploy',        // 'deploy' | 'build' — build-only skips the deploy stage
      domain: rawDomain,
      createApp = false,
    } = req.body || {};

    if (!req.customerId) {
      return res.status(400).json({ error: 'customer_required', message: 'Name the customer this pipeline belongs to' });
    }

    const detected = await req.app.locals.repoDetect.detect({ url, ref, rootDir, token });
    if (!detected.ok) return res.status(400).json(detected);

    const manifests = req.app.locals.manifests;
    const buildOnly = mode === 'build';
    let domain = rawDomain;
    let createdApp = null;

    // A build-only pipeline produces an artifact and stops. It needs no app,
    // no domain and no deploy stage — SpinForge is a build service before it
    // is a host, and forcing a deploy target on someone who only wants a
    // build is asking them to invent one.
    if (!buildOnly) {
      if (!domain) {
        return res.status(400).json({ error: 'domain_required', message: 'Choose the app this repository deploys to, or create one' });
      }
      if (createApp) {
        // Detection already established the project type, so nothing needs
        // asking. Reuses hosting's shape exactly: appId + app:<id> pointer +
        // both site indexes, so an app made here is indistinguishable from
        // one made in the panel.
        const redis = req.app.locals.redis;
        const exists = await redis.exists(`site:${domain}`);
        if (exists) {
          return res.status(409).json({ error: 'domain_exists', message: `${domain} already exists` });
        }
        const now = new Date().toISOString();
        const site = {
          domain,
          type: detected.type,
          customerId: req.customerId,
          appId: `app_${crypto.randomUUID()}`,
          enabled: true,
          ssl_enabled: true,
          // Nothing to schedule until the first build produces an artifact.
          awaitingFirstBuild: true,
          createdAt: now,
          updatedAt: now,
        };
        await redis.set(`site:${domain}`, JSON.stringify(site));
        await redis.set(`app:${site.appId}`, domain);
        await redis.sAdd('sites:all', domain);
        await redis.sAdd(`customer:${req.customerId}:sites`, domain);
        createdApp = { domain, appId: site.appId, type: site.type };
      }
    }

    let stages = manifests.toStages({
      type: detected.type,
      domain: domain || 'build-only.invalid',
      rootDir: rootDir || '.',
      aliases: [],
      // Thread the detector's verdict into the build stage so the AI-derived
      // install/build commands and output dir actually drive the build,
      // instead of the hardcoded `npm ci && npm run build` / `dist`.
      installCommand: detected.installCommands ? detected.installCommands.join(' && ') : null,
      buildCommand: detected.buildCommands ? detected.buildCommands.join(' && ') : null,
      outputDir: detected.outputDir || null,
      startCommand: detected.startCommand || null,
      // Heavy-toolchain routing: a Flutter/Dart project builds on the
      // specialized builder image, not the default one.
      toolchain: /flutter|dart/i.test(
        `${detected.framework || ''} ${detected.runtime || ''} ${(detected.buildCommands || []).join(' ')}`,
      ) ? 'flutter' : null,
    });
    if (buildOnly) stages = stages.filter((st) => st.id === 'build').map((st) => ({ ...st, needs: [] }));

    // Detection speaks the manifest's vocabulary (static/container);
    // PipelineService has its own (static-site/container/...). Passing the
    // former straight through rejected every static repo while container
    // happened to pass, because only that word is shared.
    const PIPELINE_TYPE = { static: 'static-site', node: 'node-service', container: 'container' };

    let pipeline;
    try {
      pipeline = await req.app.locals.pipelines.create({
      customerId: req.customerId,
      name: name || domain || `build-${(url || '').split('/').pop().replace(/\.git$/, '')}`,
      type: PIPELINE_TYPE[detected.type] || 'custom',
      source: { type: 'git', url, ref: ref || undefined, depth: 1, token: token || undefined },
      stages,
      metadata: {
        autoDetected: true,
        detectedAt: new Date().toISOString(),
        mode,
        runtime: detected.runtime,
        packageManager: detected.packageManager,
        providers: detected.providers,
        outputDir: detected.outputDir,
        startCommand: detected.startCommand,
      },
    });

    } catch (err) {
      // Creating the app and creating its pipeline are one action from the
      // caller's point of view. Leaving a half-made app behind means the
      // next attempt fails with "domain already exists" for a domain the
      // user never successfully created — observed exactly once, which was
      // once too many.
      if (createdApp) {
        const redis = req.app.locals.redis;
        await redis.del(`site:${createdApp.domain}`).catch(() => {});
        await redis.del(`app:${createdApp.appId}`).catch(() => {});
        await redis.sRem('sites:all', createdApp.domain).catch(() => {});
        await redis.sRem(`customer:${req.customerId}:sites`, createdApp.domain).catch(() => {});
      }
      throw err;
    }

    // Create it and run it. A pipeline that sits there doing nothing after
    // "Create pipeline" reads as a no-op — the whole point of pointing at a
    // repo is to get it built. autoBuild:false opts out.
    let build = null;
    if (req.body.autoBuild !== false) {
      try {
        build = await req.app.locals.builds.create({
          pipelineId: pipeline.id,
          customerId: req.customerId,
          trigger: { type: 'auto', reason: 'pipeline created from repository' },
        });
      } catch (err) {
        // The pipeline is real and usable even if the first build could not
        // start (at capacity, say) — report it rather than fail the create.
        req.app.locals.logger?.warn?.(`[auto] first build failed to start: ${err.message}`);
      }
    }

    res.status(201).json({ pipeline, detected, createdApp, build });
  } catch (err) { next(err); }
});

router.post('/pipelines', async (req, res, next) => {
  try {
    const body = req.body || {};
    const p = await req.app.locals.pipelines.create({ ...body, customerId: req.customerId });
    res.status(201).json(p);
  } catch (err) { next(err); }
});

async function loadOwnedPipeline(req, res) {
  const p = await req.app.locals.pipelines.get(req.params.id);
  if (!p) { res.status(404).json({ error: 'pipeline_not_found' }); return null; }
  if (p.customerId !== req.customerId) { res.status(404).json({ error: 'pipeline_not_found' }); return null; }
  return p;
}

router.get('/pipelines/:id', async (req, res, next) => {
  try {
    const p = await loadOwnedPipeline(req, res); if (!p) return;
    res.json(p);
  } catch (err) { next(err); }
});

router.put('/pipelines/:id', async (req, res, next) => {
  try {
    const p = await loadOwnedPipeline(req, res); if (!p) return;
    const patch = { ...(req.body || {}) };
    delete patch.customerId; // PipelineService freezes it anyway, but be explicit.
    const next2 = await req.app.locals.pipelines.update(req.params.id, patch);
    res.json(next2);
  } catch (err) { next(err); }
});

router.delete('/pipelines/:id', async (req, res, next) => {
  try {
    const p = await loadOwnedPipeline(req, res); if (!p) return;
    // ?purgeBuilds=true also removes every build under this pipeline (records,
    // streams, artifact dirs, registry images). Default keeps build history.
    let builds = null;
    if (String(req.query.purgeBuilds) === 'true') {
      builds = await req.app.locals.builds.deletePipelineBuilds(req.params.id);
    }
    const ok = await req.app.locals.pipelines.delete(req.params.id);
    if (!ok) return res.status(404).json({ error: 'pipeline_not_found' });
    res.json({ ok: true, ...(builds ? { builds } : {}) });
  } catch (err) { next(err); }
});

// ─── Product cascade delete ───────────────────────────────────────────────
// Remove a whole product/app in one call: hosting (site + Nomad job + aliases
// + certs + app pointer, via the hosting API) AND every pipeline that deploys
// to it, with their builds, artifact dirs and registry images.
//
//   DELETE /_api/customer/apps/:appId
//     ?keepBuilds=true   keep build records/streams (still tears down hosting
//                        + pipelines + artifacts). Default purges everything.
//
// A "product" is resolved as app:<appId> → domain → the pipelines whose deploy
// stage targets that domain. Callers may also pass { pipelineIds: [...] } in
// the body to name pipelines explicitly (belt-and-suspenders when a pipeline
// doesn't carry the domain in its deploy stage).
router.delete('/apps/:appId', async (req, res, next) => {
  try {
    const redis = req.app.locals.redis;
    const { appId } = req.params;
    const keepBuilds = String(req.query.keepBuilds) === 'true';
    const manifest = { appId, domain: null, hosting: null, pipelines: [] };

    // 1. Resolve app → domain and assert ownership via the site record.
    const domain = await redis.get(`app:${appId}`);
    if (!domain) return res.status(404).json({ error: 'app_not_found' });
    manifest.domain = domain;
    const siteRaw = await redis.get(`site:${domain}`);
    const site = siteRaw ? JSON.parse(siteRaw) : null;
    if (site && !req.isAdmin && site.customerId !== req.customerId) {
      // Don't reveal existence of another customer's app.
      return res.status(404).json({ error: 'app_not_found' });
    }

    // 2. Tear down hosting via the hosting API (owns certs, static files,
    //    Nomad site job). Pass the caller's credential straight through.
    try {
      const del = await axios.delete(
        `${HOSTING_API_URL}/_api/customer/sites/${encodeURIComponent(domain)}`,
        { headers: { Authorization: req.headers.authorization || '' }, timeout: 30_000, validateStatus: (s) => s < 500 },
      );
      manifest.hosting = { status: del.status, body: del.data };
    } catch (err) {
      manifest.hosting = { error: err.message };
    }

    // 3. Find the pipelines that deploy to this domain (+ any named explicitly)
    //    and delete each with its builds/artifacts.
    const explicit = Array.isArray(req.body && req.body.pipelineIds) ? req.body.pipelineIds : [];
    const owned = await req.app.locals.pipelines.list({ customerId: req.customerId, limit: 500 });
    const targetsDomain = (p) => (p.stages || []).some(
      (s) => s.with && typeof s.with.domain === 'string' && s.with.domain === domain,
    );
    const ids = new Set([
      ...explicit,
      ...(owned.pipelines || owned.items || owned || []).filter(targetsDomain).map((p) => p.id),
    ]);
    for (const pid of ids) {
      const entry = { pipelineId: pid };
      if (!keepBuilds) {
        entry.builds = await req.app.locals.builds.deletePipelineBuilds(pid).catch((e) => ({ error: e.message }));
      }
      entry.deleted = await req.app.locals.pipelines.delete(pid).catch(() => false);
      manifest.pipelines.push(entry);
    }

    // 4. Clear the app pointer itself.
    await redis.del(`app:${appId}`).catch(() => {});

    res.json({ ok: true, manifest });
  } catch (err) { next(err); }
});

// Delete an ENTIRE project by its domain name, in one call: hosting (site,
// Nomad job, aliases, certs, pointers) AND every pipeline that deploys to it,
// with their builds, artifact dirs and registry images. This is the
// integration-facing "remove everything for this app" endpoint — keyed by the
// domain, so callers don't need to know the appId or pipeline ids.
//
//   DELETE /_api/customer/apps/by-domain/:domain
//     ?keepBuilds=true   keep build records for audit (still tears down the
//                        site, pipelines and artifacts). Default removes all.
router.delete('/apps/by-domain/:domain', async (req, res, next) => {
  try {
    const domain = req.params.domain;
    const keepBuilds = String(req.query.keepBuilds) === 'true';
    const manifest = { domain, pipelines: [], hosting: null };

    // 1. Pipelines that deploy to this domain → builds/artifacts/images.
    const owned = await req.app.locals.pipelines.list({ customerId: req.customerId, limit: 500 });
    const targets = (owned.pipelines || owned.items || owned || []).filter((p) =>
      (p.stages || []).some((s) => s.with && s.with.domain === domain));
    for (const p of targets) {
      const entry = { pipelineId: p.id };
      if (!keepBuilds) {
        entry.builds = await req.app.locals.builds.deletePipelineBuilds(p.id).catch((e) => ({ error: e.message }));
      }
      entry.deleted = await req.app.locals.pipelines.delete(p.id).catch(() => false);
      manifest.pipelines.push(entry);
    }

    // 2. Hosting teardown via the hosting API (owns site record, Nomad job,
    //    certs, static files). Pass the caller's credential through.
    try {
      const del = await axios.delete(
        `${HOSTING_API_URL}/_api/customer/sites/${encodeURIComponent(domain)}`,
        {
          headers: {
            Authorization: req.headers.authorization || '',
            'x-customer-id': req.customerId || '',
          },
          timeout: 30000,
          validateStatus: (s) => s < 500,
        },
      );
      manifest.hosting = { status: del.status, body: del.data };
    } catch (err) {
      manifest.hosting = { error: err.message };
    }

    res.json({ ok: true, manifest });
  } catch (err) { next(err); }
});

// Delete every pipeline that deploys to a domain, with its builds, artifact
// dirs and registry images. Called by hosting-api when a site is deleted so
// that removing an app cascades into pipelines/builds instead of orphaning
// them. Idempotent — a domain with no pipelines returns an empty result.
router.delete('/pipelines/by-domain/:domain', async (req, res, next) => {
  try {
    const domain = req.params.domain;
    const owned = await req.app.locals.pipelines.list({ customerId: req.customerId, limit: 500 });
    const list = owned.pipelines || owned.items || owned || [];
    const targets = list.filter((p) =>
      (p.stages || []).some((s) => s.with && s.with.domain === domain));
    const results = [];
    for (const p of targets) {
      const builds = await req.app.locals.builds.deletePipelineBuilds(p.id).catch((e) => ({ error: e.message }));
      const deleted = await req.app.locals.pipelines.delete(p.id).catch(() => false);
      results.push({ pipelineId: p.id, builds, deleted });
    }
    res.json({ ok: true, domain, count: results.length, pipelines: results });
  } catch (err) { next(err); }
});

// ─── Builds ──────────────────────────────────────────────────────────────

router.get('/builds', async (req, res, next) => {
  try {
    const { pipelineId, status, limit, offset } = req.query;
    const out = await req.app.locals.builds.list({
      customerId: req.customerId,
      pipelineId: pipelineId || null,
      status: status || null,
      limit: Math.min(500, parseInt(limit, 10) || 50),
      offset: Math.max(0, parseInt(offset, 10) || 0),
    });
    res.json(out);
  } catch (err) { next(err); }
});

router.post('/builds', buildUpload, async (req, res, next) => {
  const uploaded = req.files && (req.files.workspace?.[0] || req.files.zip?.[0] || req.files.source?.[0]);
  let tempPath = uploaded?.path || null;
  try {
    let { pipelineId, trigger, inputs } = req.body || {};
    // Multipart form fields arrive as strings - revive the JSON-encoded ones.
    if (typeof trigger === 'string') { try { trigger = JSON.parse(trigger); } catch (e) { /* leave as-is */ } }
    if (typeof inputs === 'string')  { try { inputs = JSON.parse(inputs); } catch (e) { /* leave as-is */ } }
    // Confirm the pipeline belongs to this customer before kicking off a build.
    const pipeline = pipelineId ? await req.app.locals.pipelines.get(pipelineId) : null;
    if (!pipeline) return res.status(404).json({ error: 'pipeline_not_found' });
    if (pipeline.customerId !== req.customerId) {
      return res.status(404).json({ error: 'pipeline_not_found' });
    }
    const build = await req.app.locals.builds.create({
      pipelineId, trigger, inputs, customerId: req.customerId,
      uploadedZipPath: tempPath,
    });
    tempPath = null; // create() has taken ownership of the temp file
    // Return the id + how to monitor this deploy over the internet (poll URL,
    // events, live SSE stream, terminal statuses).
    res.status(201).json({ ...build, monitor: monitorLinks(req, build) });
  } catch (err) {
    if (tempPath) { fs.unlink(tempPath, function () {}); }
    next(err);
  }
});

async function loadOwnedBuild(req, res) {
  const b = await req.app.locals.builds.get(req.params.id);
  if (!b) { res.status(404).json({ error: 'build_not_found' }); return null; }
  if (b.customerId !== req.customerId) { res.status(404).json({ error: 'build_not_found' }); return null; }
  return b;
}

router.get('/builds/:id', async (req, res, next) => {
  try {
    const b = await loadOwnedBuild(req, res); if (!b) return;
    res.json(b);
  } catch (err) { next(err); }
});

router.post('/builds/:id/cancel', async (req, res, next) => {
  try {
    const b = await loadOwnedBuild(req, res); if (!b) return;
    const out = await req.app.locals.builds.cancel(req.params.id, {
      reason: (req.body && req.body.reason) || 'canceled_by_user',
    });
    res.json(out);
  } catch (err) { next(err); }
});

router.post('/builds/:id/resume', async (req, res, next) => {
  try {
    const b = await loadOwnedBuild(req, res); if (!b) return;
    const out = await req.app.locals.builds.resume(req.params.id);
    res.json(out);
  } catch (err) { next(err); }
});

// Delete a build entirely (record + streams + artifacts + registry images).
// Cancels it first if still in-flight. ?keepArtifacts=true drops only the
// record and keeps the produced files/images.
router.delete('/builds/:id', async (req, res, next) => {
  try {
    const b = await loadOwnedBuild(req, res); if (!b) return;
    const out = await req.app.locals.builds.deleteBuild(req.params.id, {
      keepArtifacts: String(req.query.keepArtifacts) === 'true',
    });
    res.json(out);
  } catch (err) { next(err); }
});

// Delete just the artifacts a build produced (disk dirs + registry images),
// keeping the build record and its history.
router.delete('/builds/:id/artifacts', async (req, res, next) => {
  try {
    const b = await loadOwnedBuild(req, res); if (!b) return;
    const removed = await req.app.locals.builds.deleteBuildArtifacts(req.params.id);
    res.json({ ok: true, buildId: req.params.id, removed });
  } catch (err) { next(err); }
});

router.post('/builds/:id/stages/:stageId/retry', async (req, res, next) => {
  try {
    const b = await loadOwnedBuild(req, res); if (!b) return;
    const overrides = req.body && (req.body.with || req.body.overrides);
    const out = await req.app.locals.builds.retryStage(req.params.id, req.params.stageId, { overrides });
    res.json(out);
  } catch (err) { next(err); }
});

router.get('/builds/:id/events', async (req, res, next) => {
  try {
    const b = await loadOwnedBuild(req, res); if (!b) return;
    const limit = Math.min(1000, parseInt(req.query.limit, 10) || 200);
    const events = await req.app.locals.builds.recentBuildEvents(req.params.id, limit);
    res.json({ buildId: req.params.id, events });
  } catch (err) { next(err); }
});

// ─── Live monitoring (SSE) ─────────────────────────────────────────────
// EventSource can't set headers → authenticate with ?access_token=<token>.
// The ownership guard mirrors loadOwnedBuild (a build from another customer
// is indistinguishable from a missing one).
const ownsBuild = (req, build) => build.customerId === req.customerId;
router.get('/builds/:id/stream', (req, res) => streamBuild(req, res, { authorize: ownsBuild }));
router.get('/builds/:id/stages/:stageId/stream', (req, res) => streamStage(req, res, { authorize: ownsBuild }));

router.get('/builds/:id/stages/:stageId', async (req, res, next) => {
  try {
    const b = await loadOwnedBuild(req, res); if (!b) return;
    const stage = b.stages.find((s) => s.id === req.params.stageId);
    if (!stage) return res.status(404).json({ error: 'stage_not_found' });
    const [events, log] = await Promise.all([
      req.app.locals.builds.recentStageEvents(req.params.id, req.params.stageId, 200),
      req.app.locals.builds.recentStageLog(req.params.id, req.params.stageId, 500),
    ]);
    res.json({ buildId: req.params.id, stage, events, log });
  } catch (err) { next(err); }
});

// Identical to the admin /api/builds artifact route, but ownership-checked.
router.get('/builds/:id/artifacts/:stageId/:key', async (req, res, next) => {
  try {
    const { stageId, key } = req.params;
    if (!ARTIFACT_KEYS.has(key)) {
      return res.status(400).json({ error: 'unsupported_artifact_key', key });
    }
    const b = await loadOwnedBuild(req, res); if (!b) return;
    const stage = b.stages.find((s) => s.id === stageId);
    if (!stage) return res.status(404).json({ error: 'stage_not_found' });
    const value = stage.outputs && stage.outputs[key];
    if (!value || typeof value !== 'string') {
      return res.status(404).json({ error: 'artifact_not_found', stageId, key });
    }

    if (/^https?:\/\//i.test(value)) return res.redirect(302, value);
    if (key === 'imageRef') {
      return res.status(400).json({
        error: 'not_downloadable',
        hint: 'imageRef is a container image coordinate, not a file. Pull it with your container runtime.',
        imageRef: value,
      });
    }

    let st;
    try { st = fs.statSync(value); }
    catch { return res.status(404).json({ error: 'artifact_missing_on_disk', path: value }); }

    // Name downloads after the thing that was built, not after our
    // internals. The old fallbacks produced "build-artifactPath" and
    // "build-<buildid>-build-artifacts.zip" — neither says which app or
    // which build, which is useless the moment two are in a folder.
    //
    //   qrgen.spinforge.dev-b_01KZWT.zip
    //
    // Pipeline name is the app's domain for anything created from a
    // manifest or Auto Pipeline; the short build id disambiguates reruns.
    const projectName = String(
      (b.pipelineSnapshot && b.pipelineSnapshot.name) || b.pipelineId || 'artifact'
    ).replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '') || 'artifact';
    const shortBuild = String(b.id || '').slice(0, 12);
    const artifactBase = shortBuild ? `${projectName}-${shortBuild}` : projectName;

    if (st.isFile()) {
      const ext = path.extname(value) || '';
      res.setHeader('Content-Type', 'application/octet-stream');
      res.setHeader('Content-Disposition', `attachment; filename="${artifactBase}${ext}"`);
      res.setHeader('Content-Length', String(st.size));
      fs.createReadStream(value).on('error', next).pipe(res);
      return;
    }
    if (st.isDirectory()) {
      const name = `${artifactBase}.zip`;
      res.setHeader('Content-Type', 'application/zip');
      res.setHeader('Content-Disposition', `attachment; filename="${name}"`);
      const zip = spawn('zip', ['-r', '-q', '-', '.'], { cwd: value });
      zip.stdout.pipe(res);
      zip.on('error', next);
      zip.on('close', (code) => { if (code !== 0 && !res.headersSent) res.status(500).end(); });
      return;
    }
    return res.status(400).json({ error: 'artifact_unsupported_type', path: value });
  } catch (err) { next(err); }
});

module.exports = router;
