/**
 * Domain-ownership verification for mail provisioning.
 *
 * A partner cannot just claim any domain — they must prove they control its
 * DNS before we create it on the mail server. The flow is a TXT challenge,
 * the same shape Google Workspace / SES use:
 *
 *   1. POST /domains {domain}      -> we issue a `spinforge-site-verification`
 *                                     TXT record. NOTHING is created yet.
 *   2. (partner publishes the TXT at their registrar)
 *   3. POST /domains/:domain/verify -> we resolve the domain's TXT records and
 *                                     look for our token. Only on a match do we
 *                                     create the domain (+ DKIM) on Stalwart.
 *
 * The pending challenge is stored in KeyDB keyed by domain (a domain maps to
 * exactly one owner), so re-issuing is idempotent and the token is stable.
 */
const crypto = require('crypto');
const dnsmod = require('dns');
const dns = dnsmod.promises;

// Resolve via PUBLIC recursive resolvers, not the container's system resolver.
// Inside the cluster /etc/resolv.conf points at Consul/internal DNS which does
// not recurse external TXT records reliably (returns ENODATA), so ownership
// checks must use a known-good public resolver.
const publicResolver = new dns.Resolver();
publicResolver.setServers(['1.1.1.1', '8.8.8.8', '9.9.9.9']);
const redis = require('../utils/redis');

const KEY = (domain) => `mail:domain:verify:${String(domain).toLowerCase()}`;
const TTL_SECONDS = 60 * 60 * 24 * 30; // 30 days to complete verification
const PREFIX = 'spinforge-site-verification';

function normalize(domain) {
  return String(domain || '').trim().toLowerCase().replace(/\.$/, '');
}

// A conservative registrable-domain check — rejects empties, spaces, and
// obviously invalid TLDs before we ever issue a challenge.
function isValidDomain(domain) {
  const d = normalize(domain);
  return /^(?=.{1,253}$)([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,}$/.test(d);
}

function challengeRecord(domain, token) {
  return {
    type: 'TXT',
    host: normalize(domain),
    name: '@',
    ttl: 3600,
    value: `${PREFIX}=${token}`,
    purpose: 'Confirm domain ownership (SpinForge). Remove after verification if you like.',
  };
}

// Issue (or re-issue) the ownership challenge. Idempotent: the same domain
// keeps the same token so a partner can re-fetch it.
async function initiate(domain, customerId = null) {
  const d = normalize(domain);
  if (!isValidDomain(d)) {
    const err = new Error('invalid_domain');
    err.statusCode = 400;
    throw err;
  }
  let record;
  const existing = await redis.get(KEY(d));
  if (existing) {
    try { record = JSON.parse(existing); } catch { record = null; }
  }
  if (!record || !record.token) {
    record = {
      domain: d,
      token: 'sfv-' + crypto.randomBytes(20).toString('hex'),
      customerId: customerId || null,
      status: 'pending',
      createdAt: new Date().toISOString(),
    };
  }
  record.updatedAt = new Date().toISOString();
  await redis.set(KEY(d), JSON.stringify(record), { EX: TTL_SECONDS });
  return {
    domain: d,
    status: record.status,
    verification: challengeRecord(d, record.token),
    instructions: `Publish this TXT record at your DNS provider, then call POST /domains/${d}/verify.`,
  };
}

async function getPending(domain) {
  const raw = await redis.get(KEY(normalize(domain)));
  if (!raw) return null;
  try { return JSON.parse(raw); } catch { return null; }
}

// Resolve the domain's TXT records and confirm our token is present.
async function checkDns(domain, token) {
  const d = normalize(domain);
  let txt = [];
  try {
    const records = await publicResolver.resolveTxt(d); // string[][]
    txt = records.map((chunks) => chunks.join(''));
  } catch (e) {
    return { ok: false, reason: `dns_lookup_failed: ${e.code || e.message}`, found: [] };
  }
  const want = `${PREFIX}=${token}`;
  const ok = txt.some((v) => v.trim() === want);
  return { ok, found: txt.filter((v) => v.startsWith(PREFIX)), reason: ok ? null : 'txt_not_found' };
}

// Cancel a pending ownership claim (before it's created on the mail server).
async function clearPending(domain) {
  await redis.del(KEY(normalize(domain)));
  return true;
}

// ---- Per-customer domain ownership (so a customer only sees/manages its own
// mail domains; admins see all). ----
const OWNER_KEY = (d) => `mail:domain:owner:${normalize(d)}`;
const CUST_SET = (c) => `customer:${c}:mail:domains`;

async function recordOwner(domain, customerId, meta = {}) {
  if (!customerId) return;
  const d = normalize(domain);
  await redis.set(OWNER_KEY(d), customerId);
  await redis.sAdd(CUST_SET(customerId), d);
  // registration metadata: who owns it + where it was registered from
  const rec = {
    owner: customerId,
    source: meta.source || 'api',       // admin | customer-portal | partner | api
    createdBy: meta.createdBy || null,  // acting identity (email/id)
    createdAt: new Date().toISOString(),
  };
  await redis.set(`mail:domain:meta:${d}`, JSON.stringify(rec));
}
async function getDomainMeta(domain) {
  try { const r = await redis.get(`mail:domain:meta:${normalize(domain)}`); return r ? JSON.parse(r) : null; } catch { return null; }
}
// Per-mailbox registration metadata (owner customer + source + who/when).
async function recordMailboxMeta(email, meta = {}) {
  const e = String(email).toLowerCase();
  const rec = { owner: meta.owner || null, source: meta.source || 'api', createdBy: meta.createdBy || null, createdAt: new Date().toISOString() };
  await redis.set(`mail:mailbox:meta:${e}`, JSON.stringify(rec));
  return rec;
}
async function getMailboxMeta(email) {
  try { const r = await redis.get(`mail:mailbox:meta:${String(email).toLowerCase()}`); return r ? JSON.parse(r) : null; } catch { return null; }
}
async function ownerOf(domain) {
  return redis.get(OWNER_KEY(normalize(domain)));
}
async function domainsForCustomer(customerId) {
  if (!customerId) return [];
  try { return await redis.sMembers(CUST_SET(customerId)); } catch { return []; }
}
async function removeOwner(domain) {
  const d = normalize(domain);
  const c = await redis.get(OWNER_KEY(d));
  if (c) await redis.sRem(CUST_SET(c), d);
  await redis.del(OWNER_KEY(d));
}

// ---- Per-domain limits (max mailboxes, total storage, default mailbox quota).
const LIMITS_KEY = (d) => `mail:domain:limits:${normalize(d)}`;
async function getLimits(domain) {
  try { const r = await redis.get(LIMITS_KEY(domain)); return r ? JSON.parse(r) : {}; } catch { return {}; }
}
async function setLimits(domain, limits = {}) {
  const cur = await getLimits(domain);
  const next = { ...cur };
  for (const k of ['maxMailboxes', 'maxQuotaBytes', 'defaultQuotaBytes']) {
    if (limits[k] !== undefined) next[k] = Number(limits[k]) || 0;
  }
  await redis.set(LIMITS_KEY(domain), JSON.stringify(next));
  return next;
}

// Mark a domain verified after Stalwart creation succeeds.
async function markVerified(domain) {
  const rec = await getPending(domain);
  if (!rec) return;
  rec.status = 'verified';
  rec.verifiedAt = new Date().toISOString();
  await redis.set(KEY(normalize(domain)), JSON.stringify(rec), { EX: TTL_SECONDS });
}

module.exports = { initiate, getPending, checkDns, markVerified, clearPending, challengeRecord, isValidDomain, normalize, PREFIX, recordOwner, ownerOf, domainsForCustomer, removeOwner, getLimits, setLimits, getDomainMeta, recordMailboxMeta, getMailboxMeta };
