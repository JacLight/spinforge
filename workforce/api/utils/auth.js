/**
 * Customer auth for Workforce — mirrors building-api / hosting-api.
 *
 * A partner (e.g. AppMint) exchanges its partner token for an `sfc_` customer
 * token via hosting-api `/_partners/auth`, then calls Workforce with it. The
 * token resolves to a `customerId` (which maps 1:1 to an AppMint org), and
 * every employee is scoped under that customer.
 */
const crypto = require('crypto');
const redis = require('./redis');

const SFC_PREFIX = 'sfc_';
const hashToken = (plain) => crypto.createHash('sha256').update(plain).digest('hex');

async function validateSfcToken(plaintext) {
  if (!plaintext || !plaintext.startsWith(SFC_PREFIX)) return null;
  const ptr = await redis.get(`customer:token:hash:${hashToken(plaintext)}`);
  if (!ptr) return null;
  let lookup;
  try { lookup = JSON.parse(ptr); } catch { return null; }
  const { customerId, id } = lookup || {};
  if (!customerId || !id) return null;
  const recordRaw = await redis.get(`customer:${customerId}:token:${id}`);
  if (!recordRaw) return null;
  let record;
  try { record = JSON.parse(recordRaw); } catch { return null; }
  if (record.revokedAt) return null;
  if (record.expiresAt && new Date(record.expiresAt).getTime() < Date.now()) return null;
  return { customerId, tokenId: id };
}

// Admin session tokens are stored by hosting-api's AdminService as
// admin:session:<token>. The admin console (admin-ui) already holds one, so
// it can call Workforce with its existing bearer to see every org's roster.
async function validateAdminSession(token) {
  if (!token) return null;
  const raw = await redis.get(`admin:session:${token}`);
  if (!raw) return null;
  try { const s = JSON.parse(raw); return s?.username || s?.email || 'admin'; }
  catch { return 'admin'; }
}

// Customer (sfc_) OR admin (session). Customer → scoped to its own employees;
// admin → may list across customers and must name a customerId to write.
const authenticate = async (req, res, next) => {
  const header = req.headers['authorization'];
  const bearer = header && /^Bearer\s+(.+)$/i.exec(header);
  const token = (bearer && bearer[1].trim()) || req.headers['x-auth-token'];
  if (!token) return res.status(401).json({ error: 'authentication_required' });

  const sfc = await validateSfcToken(token);
  if (sfc) { req.customerId = sfc.customerId; return next(); }

  const admin = await validateAdminSession(token);
  if (admin) {
    req.isAdmin = true;
    req.adminId = admin;
    // Admin acts on a named customer for writes; reads default to all.
    req.customerId = req.headers['x-customer-id'] || req.query.customerId || req.body?.customerId || null;
    return next();
  }
  return res.status(401).json({ error: 'invalid_token' });
};

module.exports = { authenticate, authenticateCustomer: authenticate, validateSfcToken };
