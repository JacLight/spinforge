/**
 * SpinForge Workforce API — the AI-employee service.
 *
 * A first-class SpinForge service (alongside Hosting and Build): partners
 * provision, run, and reap autonomous AI employees per org. AppMint is the
 * first consumer; the API is partner/customer-agnostic.
 */
const express = require('express');
const logger = require('./utils/logger');
const redis = require('./utils/redis');
const { authenticateCustomer } = require('./utils/auth');
const EmployeeRegistry = require('./services/EmployeeRegistry');
const AgentDeployService = require('./services/AgentDeployService');
const employeesRoutes = require('./routes/employees');
const mailRoutes = require('./routes/mail');
const mailboxRoutes = require('./routes/mailbox');

const app = express();
// The mailbox data plane accepts base64 attachments, so it needs a larger body
// limit. Mounted BEFORE the global parser so those requests are parsed here
// first (the global 1mb parser then skips an already-parsed body).
app.use('/_api/mailbox', express.json({ limit: '40mb' }));
app.use(express.json({ limit: '1mb' }));

// CORS — admin-ui (admin.spinforge.dev) and partner backends call this
// cross-origin. Reflect the origin so credentialed requests work.
app.use((req, res, next) => {
  const origin = req.headers.origin;
  if (origin) res.setHeader('Access-Control-Allow-Origin', origin);
  res.setHeader('Vary', 'Origin');
  res.setHeader('Access-Control-Allow-Credentials', 'true');
  res.setHeader('Access-Control-Allow-Methods', 'GET,POST,PUT,DELETE,OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'authorization,content-type,x-auth-token,x-customer-id,x-mailbox-user,x-mailbox-pass');
  if (req.method === 'OPTIONS') return res.sendStatus(204);
  next();
});

app.locals.redis = redis;
app.locals.logger = logger;
app.locals.registry = new EmployeeRegistry(redis, { logger });
app.locals.deployer = new AgentDeployService({ logger });

// Public health/root
app.get('/health', (_req, res) => res.json({ status: 'ok', service: 'spinforge-workforce-api' }));
app.get('/', (_req, res) => res.json({ service: 'spinforge-workforce-api', status: 'ok' }));

// Webmail's "Sign in with SSO" button. Webmail reads this OAuth discovery
// document, then sends the person to `authorization_endpoint`: AppMint Studio's
// /webmail-sso page, which signs them in, lets them pick their mailbox and comes
// back through webmail's one-use sign-in link (POST …/webmail-link). Nothing
// here signs anyone in; the token endpoint is never used by that path.
const WEBMAIL_SSO_ISSUER = (process.env.WEBMAIL_SSO_ISSUER || 'https://workforce.spinforge.dev/_webmail-sso').replace(/\/+$/, '');
const WEBMAIL_SSO_LOGIN = process.env.WEBMAIL_SSO_LOGIN_URL || 'https://studio.appmint.io/webmail-sso';
app.get('/_webmail-sso/.well-known/openid-configuration', (_req, res) => {
  res.json({
    issuer: WEBMAIL_SSO_ISSUER,
    authorization_endpoint: WEBMAIL_SSO_LOGIN,
    token_endpoint: `${WEBMAIL_SSO_ISSUER}/token`,
    jwks_uri: `${WEBMAIL_SSO_ISSUER}/jwks`,
    response_types_supported: ['code'],
    subject_types_supported: ['public'],
    id_token_signing_alg_values_supported: ['RS256'],
    scopes_supported: ['openid', 'email', 'profile'],
    code_challenge_methods_supported: ['S256'],
  });
});
app.get('/_webmail-sso/jwks', (_req, res) => res.json({ keys: [] }));

// Everything under /_api/workforce is customer-scoped (sfc_ token → customerId)
app.use('/_api/workforce', authenticateCustomer, employeesRoutes);

// Mail provisioning (Stalwart domains + mailboxes) for AppMint to call.
app.use('/_api/mail', authenticateCustomer, mailRoutes);

// Mailbox data plane (send/receive). Authenticated by the mailbox's OWN
// credentials (HTTP Basic), not the partner token — see routes/mailbox.js.
app.use('/_api/mailbox', mailboxRoutes);

app.use((err, _req, res, _next) => {
  logger.error(err.stack || err.message);
  res.status(500).json({ error: 'internal_error', message: err.message });
});

// The employees' brain auth = the shared Claude SUBSCRIPTION credentials (same
// as vibe-studio), stored once in KeyDB and injected into every agent job at
// deploy time. Load it into env at boot so AgentDeployService can pass it on.
async function loadPlatformSecrets() {
  if (process.env.CLAUDE_CREDENTIALS_JSON) return;
  try {
    const creds = await redis.get('workforce:claude_credentials');
    if (creds) { process.env.CLAUDE_CREDENTIALS_JSON = creds; logger.info('loaded claude subscription credentials from KeyDB'); }
    else logger.warn('no workforce:claude_credentials in KeyDB — employees have no brain until it is set');
  } catch (e) { logger.error(`failed loading platform secrets: ${e.message}`); }
}

const PORT = Number(process.env.PORT || 8095);
loadPlatformSecrets().finally(() => app.listen(PORT, () => logger.info(`workforce-api listening on :${PORT}`)));
