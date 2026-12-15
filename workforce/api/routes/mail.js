/**
 * Mail provisioning API — the partner-facing surface AppMint calls to manage
 * customer mail domains and mailboxes. Mounted at /_api/mail behind the same
 * authenticate middleware as the rest of workforce-api. Translates REST →
 * Stalwart JMAP via StalwartClient.
 *
 *   GET    /domains                         list domains
 *   POST   /domains            {domain}     create a domain
 *   DELETE /domains/:domain                 delete a domain
 *   GET    /domains/:domain/users           list mailboxes in a domain
 *   POST   /domains/:domain/users {name,email,password,quota?}  create mailbox
 *   DELETE /domains/:domain/users/:email    delete a mailbox
 *   POST   /domains/:domain/users/:email/password {password}    reset password
 */
const express = require('express');
const router = express.Router();
const StalwartClient = require('../services/StalwartClient');
const verify = require('../services/DomainVerification');

function client(req) {
  return req.app.locals.stalwart || (req.app.locals.stalwart = new StalwartClient({ logger: req.app.locals.logger }));
}

// Where a registration came from, for the owner/source columns.
//   x-mail-source header (set by the customer-portal proxy) wins; else admin
//   session → "admin"; else an sfc_ token → "partner"; else "api".
function sourceOf(req) {
  const h = req.headers['x-mail-source'];
  if (h) return String(h).slice(0, 32);
  if (req.isAdmin) return 'admin';
  if (req.customerId) return 'partner';
  return 'api';
}
function actorOf(req) {
  return req.adminId || req.customerId || null;
}

// Non-admin callers (customer sfc_ tokens) are scoped to the domains they own.
// Admins (admin session) see everything.
function customerScoped(req) {
  return !req.isAdmin && !!req.customerId;
}

router.get('/domains', async (req, res, next) => {
  try {
    let data = await client(req).listDomains();
    if (customerScoped(req)) {
      const owned = new Set((await verify.domainsForCustomer(req.customerId)).map((d) => d.toLowerCase()));
      data = data.filter((d) => owned.has((d.name || '').toLowerCase()));
    }
    res.json({ data });
  } catch (e) { next(e); }
});

// Ownership guard for everything under /domains/:domain. Admin → always.
// Customer → must own the domain (or hold the pending claim for it, so they
// can verify a domain they just requested).
router.use('/domains/:domain', async (req, res, next) => {
  try {
    if (req.isAdmin || !req.customerId) return next();
    const domain = verify.normalize(req.params.domain);
    const owner = await verify.ownerOf(domain);
    if (owner && owner === req.customerId) return next();
    const pending = await verify.getPending(domain);
    if (pending && pending.customerId === req.customerId) return next();
    return res.status(403).json({ error: 'forbidden', message: 'This domain is not in your account.' });
  } catch (e) { next(e); }
});

// Mail-server health + summary + metrics (for Platform → Mail server).
// Domains are annotated with their owner customer + registration source.
router.get('/server', async (req, res, next) => {
  try {
    const status = await client(req).serverStatus();
    status.domains = await Promise.all((status.domains || []).map(async (d) => {
      const [m, owner] = await Promise.all([verify.getDomainMeta(d.name), verify.ownerOf(d.name)]);
      return { ...d, owner: owner || m?.owner || null, source: m?.source || null, createdAt: m?.createdAt || null };
    }));
    res.json(status);
  } catch (e) { next(e); }
});

// Step 1 — request a domain. We do NOT create it yet: the caller must first
// prove ownership. Returns a `spinforge-site-verification` TXT record to
// publish. Idempotent (same domain keeps the same token).
router.post('/domains', async (req, res, next) => {
  try {
    const { domain } = req.body || {};
    if (!domain) return res.status(400).json({ error: 'domain_required' });
    // If it already exists on the mail server, ownership was proven before.
    const existing = (await client(req).listDomains()).some(
      (d) => (d.name || '').toLowerCase() === verify.normalize(domain)
    );
    if (existing) {
      return res.status(200).json({ domain: verify.normalize(domain), status: 'verified', already_exists: true });
    }
    const out = await verify.initiate(domain, req.customerId || null);
    res.status(202).json(out); // 202 Accepted — pending verification
  } catch (e) {
    if (e.statusCode) return res.status(e.statusCode).json({ error: e.message });
    next(e);
  }
});

// Fetch the pending ownership challenge again (for the UI to re-display).
router.get('/domains/:domain/verification', async (req, res, next) => {
  try {
    const rec = await verify.getPending(req.params.domain);
    if (!rec) return res.status(404).json({ error: 'no_pending_verification' });
    res.json({
      domain: rec.domain,
      status: rec.status,
      verification: verify.challengeRecord(rec.domain, rec.token),
    });
  } catch (e) { next(e); }
});

// Step 2 — verify ownership, then create. We resolve the domain's TXT records
// and only create it on the mail server (with DKIM) if our token is present.
router.post('/domains/:domain/verify', async (req, res, next) => {
  try {
    const domain = verify.normalize(req.params.domain);
    // Already created? treat as verified.
    const already = (await client(req).listDomains()).some((d) => (d.name || '').toLowerCase() === domain);
    if (already) return res.json({ domain, verified: true, already_exists: true });

    const rec = await verify.getPending(domain);
    if (!rec) return res.status(400).json({ error: 'no_pending_verification', message: `Call POST /domains first to get a TXT record for ${domain}.` });

    const check = await verify.checkDns(domain, rec.token);
    if (!check.ok) {
      return res.status(400).json({
        error: 'verification_failed',
        reason: check.reason,
        expected: verify.challengeRecord(domain, rec.token),
        found: check.found,
        message: `We could not find the SpinForge verification TXT record on ${domain}. Publish it and try again (DNS can take a few minutes).`,
      });
    }
    // Ownership proven → create on Stalwart (generates DKIM) and return DNS.
    const created = await client(req).createDomain(domain, req.body?.description || '');
    await verify.markVerified(domain);
    // Tie the domain to the customer that owns it (from the sfc_ token or the
    // x-customer-id an admin acted with, falling back to the pending claim).
    const ownerCid = req.customerId || rec.customerId || null;
    if (ownerCid) await verify.recordOwner(domain, ownerCid, { source: sourceOf(req), createdBy: actorOf(req) });
    res.status(201).json({ verified: true, ...created });
  } catch (e) { next(e); }
});

// Single-domain status — the direct "does this domain exist?" check.
//   active    → created & verified on the mail server
//   pending   → ownership requested, TXT challenge outstanding (not created)
//   not_found → never requested (404)
router.get('/domains/:domain', async (req, res, next) => {
  try {
    const domain = verify.normalize(req.params.domain);
    const found = (await client(req).listDomains()).find((d) => (d.name || '').toLowerCase() === domain);
    if (found) {
      return res.json({ domain, status: 'active', exists: true, verified: true, enabled: found.enabled !== false, id: found.id });
    }
    const pending = await verify.getPending(domain);
    if (pending) {
      return res.json({ domain, status: 'pending', exists: false, verified: false, verification: verify.challengeRecord(domain, pending.token) });
    }
    return res.status(404).json({ domain, status: 'not_found', exists: false, verified: false });
  } catch (e) { next(e); }
});

// Delete a domain OR cancel a pending claim. A domain that was only requested
// (TXT challenge outstanding) doesn't exist on the mail server yet, so deleting
// it there would 500 — instead we clear the pending claim. Active domains are
// removed from the mail server (DKIM keys and all).
router.delete('/domains/:domain', async (req, res, next) => {
  try {
    const domain = verify.normalize(req.params.domain);
    const exists = (await client(req).listDomains()).some((d) => (d.name || '').toLowerCase() === domain);
    if (exists) {
      const out = await client(req).deleteDomain(domain);
      await verify.removeOwner(domain);
      return res.json(out);
    }
    const pending = await verify.getPending(domain);
    if (pending) {
      await verify.clearPending(domain);
      await verify.removeOwner(domain);
      return res.json({ domain, status: 'cancelled', deleted: true, wasPending: true });
    }
    return res.status(404).json({ error: 'domain_not_found', domain, status: 'not_found' });
  } catch (e) { next(e); }
});

// True only if the domain has actually been created on the mail server. We
// guard DNS reads/checks with this so callers get a clear 404 instead of an
// opaque "domain id not found" from deep in the JMAP layer.
async function requireExistingDomain(req, res) {
  const domain = verify.normalize(req.params.domain);
  const exists = (await client(req).listDomains()).some((d) => (d.name || '').toLowerCase() === domain);
  if (!exists) {
    res.status(404).json({
      error: 'domain_not_found',
      message: `${domain} does not exist on the mail server yet. Create and verify it first (POST /domains then POST /domains/${domain}/verify).`,
    });
    return null;
  }
  return domain;
}

// DNS records a customer must publish (MX/SPF/DKIM/DMARC) — for AppEngine to
// show on demand or right after domain creation.
router.get('/domains/:domain/dns', async (req, res, next) => {
  try {
    const domain = await requireExistingDomain(req, res);
    if (!domain) return;
    res.json(await client(req).getDnsRecords(domain));
  } catch (e) { next(e); }
});

// Resolve the domain's LIVE DNS and report whether it is configured to
// send/receive — and, if not, which record is missing or wrong.
router.get('/domains/:domain/dns/check', async (req, res, next) => {
  try {
    const domain = await requireExistingDomain(req, res);
    if (!domain) return;
    res.json(await client(req).checkDnsRecords(domain));
  } catch (e) { next(e); }
});

// Usage + limits for a domain: mailbox count, disk used, quota allocated, and
// the configured limits (max mailboxes / total storage / default quota).
router.get('/domains/:domain/usage', async (req, res, next) => {
  try {
    const domain = verify.normalize(req.params.domain);
    const [usage, limits] = await Promise.all([client(req).domainUsage(domain), verify.getLimits(domain)]);
    res.json({ ...usage, limits });
  } catch (e) { next(e); }
});

// Set per-domain limits.
router.put('/domains/:domain/limits', async (req, res, next) => {
  try {
    const { maxMailboxes, maxQuotaBytes, defaultQuotaBytes } = req.body || {};
    const limits = await verify.setLimits(req.params.domain, { maxMailboxes, maxQuotaBytes, defaultQuotaBytes });
    res.json({ domain: verify.normalize(req.params.domain), limits });
  } catch (e) { next(e); }
});

// Set a single mailbox's storage quota (bytes; 0 = unlimited).
router.post('/domains/:domain/users/:email/quota', async (req, res, next) => {
  try {
    const bytes = Number(req.body?.bytes ?? req.body?.quota);
    if (!Number.isFinite(bytes) || bytes < 0) return res.status(400).json({ error: 'bytes_required' });
    const c = client(req);
    const u = (await c.listUsers(req.params.domain)).find((x) => x.email === req.params.email);
    if (!u) return res.status(404).json({ error: 'user_not_found' });
    res.json(await c.setQuota(u.id, bytes));
  } catch (e) { next(e); }
});

router.get('/domains/:domain/users', async (req, res, next) => {
  try {
    const users = await client(req).listUsers(req.params.domain);
    const withMeta = await Promise.all(users.map(async (u) => {
      const m = await verify.getMailboxMeta(u.email);
      return { ...u, owner: m?.owner || null, source: m?.source || null, createdBy: m?.createdBy || null, createdAt: m?.createdAt || null };
    }));
    res.json({ data: withMeta });
  } catch (e) { next(e); }
});

router.post('/domains/:domain/users', async (req, res, next) => {
  try {
    const { name, email, password } = req.body || {};
    let quota = req.body?.quota;
    const addr = email || (name && `${name}@${req.params.domain}`);
    if (!addr || !password) return res.status(400).json({ error: 'email_and_password_required' });
    if (!addr.endsWith('@' + req.params.domain)) return res.status(400).json({ error: 'email_domain_mismatch' });
    // Enforce per-domain limits.
    const limits = await verify.getLimits(req.params.domain);
    if (limits.maxMailboxes || limits.maxQuotaBytes) {
      const usage = await client(req).domainUsage(req.params.domain);
      if (limits.maxMailboxes && usage.mailboxes >= limits.maxMailboxes) {
        return res.status(409).json({ error: 'mailbox_limit_reached', message: `This domain is limited to ${limits.maxMailboxes} mailboxes.` });
      }
      if (!quota && limits.defaultQuotaBytes) quota = limits.defaultQuotaBytes;
      if (limits.maxQuotaBytes && quota && (usage.quota_bytes + Number(quota)) > limits.maxQuotaBytes) {
        return res.status(409).json({ error: 'storage_limit_reached', message: 'Allocating this quota would exceed the domain storage limit.' });
      }
    }
    const created = await client(req).createUser({ name, email: addr, password, description: req.body.description || '', quota });
    // Record who owns this mailbox (the domain's owner) and where it came from.
    const domOwner = await verify.ownerOf(req.params.domain);
    await verify.recordMailboxMeta(addr, { owner: domOwner || req.customerId || null, source: sourceOf(req), createdBy: actorOf(req) });
    res.status(201).json(created);
  } catch (e) { next(e); }
});

router.delete('/domains/:domain/users/:email', async (req, res, next) => {
  try {
    const c = client(req);
    const u = (await c.listUsers(req.params.domain)).find((x) => x.email === req.params.email);
    if (!u) return res.status(404).json({ error: 'user_not_found' });
    res.json(await c.deleteUser(u.id));
  } catch (e) { next(e); }
});

// Single sign-on into webmail: a one-use link that opens this mailbox signed in.
// Webmail's built-in impersonation (/api/auth/impersonate) checks the token —
// HS256 with WEBMAIL_SSO_SECRET (shared with webmail's BULWARK_JWT_AUTH_SECRET),
// at most 300s, single use — and opens the mailbox with the Stalwart master
// login, so no mailbox password is needed. The ownership guard above keeps a
// customer to its own domains.
router.post('/domains/:domain/users/:email/webmail-link', async (req, res, next) => {
  try {
    const secret = process.env.WEBMAIL_SSO_SECRET || '';
    if (secret.length < 32) return res.status(503).json({ error: 'sso_not_configured', message: 'Webmail sign-in is not set up.' });
    const email = String(req.params.email || '').trim().toLowerCase();
    const domain = verify.normalize(req.params.domain);
    if (!email.endsWith('@' + domain)) return res.status(400).json({ error: 'email_not_in_domain' });
    const u = (await client(req).listUsers(domain)).find((x) => String(x.email || '').toLowerCase() === email);
    if (!u) return res.status(404).json({ error: 'user_not_found' });
    const crypto = require('crypto');
    const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
    const now = Math.floor(Date.now() / 1000);
    const head = b64({ alg: 'HS256', typ: 'JWT' });
    const body = b64({
      iss: 'platform-api/webmail',
      iat: now,
      exp: now + 120,
      jti: crypto.randomBytes(16).toString('hex'),
      mailbox: email,
      ...(req.customerId ? { tenant_id: String(req.customerId) } : {}),
      ...(req.body && req.body.actor ? { actor_user_id: String(req.body.actor).slice(0, 120) } : {}),
    });
    const sig = crypto.createHmac('sha256', secret).update(`${head}.${body}`).digest('base64url');
    const base = (process.env.WEBMAIL_URL || 'https://webmail.spinforge.dev').replace(/\/+$/, '');
    res.json({ url: `${base}/api/auth/impersonate?token=${head}.${body}.${sig}`, expiresIn: 120 });
  } catch (e) { next(e); }
});

router.post('/domains/:domain/users/:email/password', async (req, res, next) => {
  try {
    const { password } = req.body || {};
    if (!password) return res.status(400).json({ error: 'password_required' });
    const c = client(req);
    const u = (await c.listUsers(req.params.domain)).find((x) => x.email === req.params.email);
    if (!u) return res.status(404).json({ error: 'user_not_found' });
    res.json(await c.setPassword(u.id, password));
  } catch (e) { next(e); }
});

module.exports = router;
