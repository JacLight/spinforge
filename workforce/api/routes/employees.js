/**
 * Workforce employee lifecycle — the partner-facing control plane.
 * Mounted at /_api/workforce behind authenticateCustomer (req.customerId).
 *
 *   POST   /employees        hire  → register + deploy the agent job
 *   GET    /employees        list  → this customer's roster
 *   GET    /employees/:id    one   → record + live runtime status
 *   PUT    /employees/:id    update profile → redeploy
 *   DELETE /employees/:id    fire  → reap the job + drop the record (cascade)
 */
const express = require('express');
const router = express.Router();

// Secrets arrive in the request but are NEVER persisted in the registry —
// they flow straight to the agent job's env at deploy time.
function pluckSecrets(body) {
  return {
    appmintPassword: body.appmintPassword,
    appmintToken: body.appmintToken,
    anthropicApiKey: body.anthropicApiKey,
  };
}

router.post('/employees', async (req, res, next) => {
  try {
    const { registry, deployer, logger } = req.app.locals;
    const body = req.body || {};
    if (!req.customerId) return res.status(400).json({ error: 'customerId_required', message: 'name the customer this employee belongs to' });
    if (!body.email || !body.orgId) {
      return res.status(400).json({ error: 'email_and_orgId_required' });
    }
    const record = await registry.create(req.customerId, body);
    try {
      await deployer.deploy(record, pluckSecrets(body));
      await registry.patch(req.customerId, record.employeeId, { status: 'online' });
    } catch (err) {
      logger.error(`deploy failed for ${record.employeeId}: ${err.message}`);
      await registry.patch(req.customerId, record.employeeId, { status: 'error', lastError: err.message });
      return res.status(502).json({ error: 'deploy_failed', message: err.message, employee: record });
    }
    res.status(201).json(await registry.get(req.customerId, record.employeeId));
  } catch (err) { next(err); }
});

router.get('/employees', async (req, res, next) => {
  try {
    const { registry } = req.app.locals;
    // Admin with no customer scope → whole platform; otherwise this customer.
    const data = (req.isAdmin && !req.customerId)
      ? await registry.listAll()
      : await registry.list(req.customerId);
    res.json({ data });
  } catch (err) { next(err); }
});

router.get('/employees/:id', async (req, res, next) => {
  try {
    const { registry, deployer } = req.app.locals;
    const rec = await registry.get(req.customerId, req.params.id);
    if (!rec) return res.status(404).json({ error: 'employee_not_found' });
    const runtime = await deployer.status(req.customerId, req.params.id).catch(() => ({ running: false }));
    res.json({ ...rec, runtime });
  } catch (err) { next(err); }
});

router.put('/employees/:id', async (req, res, next) => {
  try {
    const { registry, deployer, logger } = req.app.locals;
    const rec = await registry.get(req.customerId, req.params.id);
    if (!rec) return res.status(404).json({ error: 'employee_not_found' });
    const updated = await registry.patch(req.customerId, req.params.id, {
      name: req.body.name ?? rec.name,
      email: req.body.email ?? rec.email,
      orgId: req.body.orgId ?? rec.orgId,
      profile: { ...rec.profile, ...(req.body.profile || {}) },
    });
    try {
      await deployer.deploy(updated, pluckSecrets(req.body));  // re-register = rolling update
      await registry.patch(req.customerId, req.params.id, { status: 'online' });
    } catch (err) {
      logger.error(`redeploy failed for ${req.params.id}: ${err.message}`);
      return res.status(502).json({ error: 'redeploy_failed', message: err.message });
    }
    res.json(await registry.get(req.customerId, req.params.id));
  } catch (err) { next(err); }
});

router.delete('/employees/:id', async (req, res, next) => {
  try {
    const { registry, deployer } = req.app.locals;
    const rec = await registry.get(req.customerId, req.params.id);
    if (!rec) return res.status(404).json({ error: 'employee_not_found' });
    await deployer.reap(req.customerId, req.params.id);   // stop the job (goes offline)
    await registry.remove(req.customerId, req.params.id); // drop the record
    res.json({ ok: true, employeeId: req.params.id, reaped: true });
  } catch (err) { next(err); }
});

// ── Agent control panel: logs, resources, start/stop/restart ──────────────

router.get('/employees/:id/logs', async (req, res, next) => {
  try {
    const { registry, deployer } = req.app.locals;
    const rec = await registry.get(req.customerId, req.params.id);
    if (!rec) return res.status(404).json({ error: 'employee_not_found' });
    res.json(await deployer.logs(req.customerId, req.params.id));
  } catch (err) { next(err); }
});

router.get('/employees/:id/stats', async (req, res, next) => {
  try {
    const { registry, deployer } = req.app.locals;
    const rec = await registry.get(req.customerId, req.params.id);
    if (!rec) return res.status(404).json({ error: 'employee_not_found' });
    res.json(await deployer.stats(req.customerId, req.params.id));
  } catch (err) { next(err); }
});

router.post('/employees/:id/control', async (req, res, next) => {
  try {
    const { registry, deployer } = req.app.locals;
    const rec = await registry.get(req.customerId, req.params.id);
    if (!rec) return res.status(404).json({ error: 'employee_not_found' });
    const action = (req.body?.action || '').toLowerCase();
    if (!['stop', 'restart'].includes(action)) return res.status(400).json({ error: 'invalid_action' });
    const result = await deployer.control(req.customerId, req.params.id, action);
    if (action === 'stop') await registry.patch(req.customerId, req.params.id, { status: 'stopped' });
    res.json(result);
  } catch (err) { next(err); }
});

// ── Comms: talk to the employee directly (Redis channel the agent tails) ───
//   transcript  employee:<cid>:<id>:msgs   (list of {from, text, at})
//   inbox       employee:<cid>:<id>:inbox  (pub/sub the running agent subscribes to)

router.get('/employees/:id/messages', async (req, res, next) => {
  try {
    const { registry, redis } = req.app.locals;
    const rec = await registry.get(req.customerId, req.params.id);
    if (!rec) return res.status(404).json({ error: 'employee_not_found' });
    const raw = await redis.lRange(`employee:${req.customerId}:${req.params.id}:msgs`, -100, -1);
    res.json({ data: raw.map((r) => { try { return JSON.parse(r); } catch { return null; } }).filter(Boolean) });
  } catch (err) { next(err); }
});

router.post('/employees/:id/message', async (req, res, next) => {
  try {
    const { registry, redis } = req.app.locals;
    const rec = await registry.get(req.customerId, req.params.id);
    if (!rec) return res.status(404).json({ error: 'employee_not_found' });
    const text = (req.body?.text || '').toString();
    if (!text.trim()) return res.status(400).json({ error: 'text_required' });
    const msg = { from: 'owner', text, at: new Date().toISOString() };
    const listKey = `employee:${req.customerId}:${req.params.id}:msgs`;
    await redis.rPush(listKey, JSON.stringify(msg));
    // Hand it to the running agent; it replies onto the same transcript list.
    await redis.publish(`employee:${req.customerId}:${req.params.id}:inbox`, JSON.stringify(msg));
    res.json({ ok: true, message: msg });
  } catch (err) { next(err); }
});

module.exports = router;
