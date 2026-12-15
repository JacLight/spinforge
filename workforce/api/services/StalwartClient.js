/**
 * StalwartClient — thin wrapper over Stalwart's JMAP management API.
 *
 * Stalwart manages principals (domains, mailboxes) via JMAP (POST /jmap/) using
 * x:Account/{query,get,set} with Basic auth — no OAuth dance needed.
 *
 * SCHEMA NOTES (verified live against Stalwart 0.16.23):
 *   - Query by principal type uses the `types` PARAM (e.g. types:["individual"]
 *     for mailboxes, types:["domain"] for domains). A `filter:{type:...}` is
 *     rejected as unsupportedFilter — do NOT use it.
 *   - A mailbox is created as @type:"User" with:
 *        name        = the LOCAL PART only ("sarah", never "sarah@x.com")
 *        domainId    = the target domain principal's id (REQUIRED)
 *        credentials = {0:{@type:"Password", secret:<strong>}}
 *     `emailAddress` is server-set (derived from name@domain) — sending it is
 *     rejected ("Cannot modify server set property"). Passwords are strength-
 *     checked (zxcvbn); weak ones are rejected with invalidProperties/secret.
 *   - Domain principals cannot be created via x:Account/set in this build
 *     (@type:"Domain" → "Missing or invalid @type"); domain lifecycle + DKIM
 *     live in the webadmin (OAuth /api). listDomains works read-only; create/
 *     delete throw a clear error pointing at the admin console.
 *   - domainId cannot be mapped back to a name via get (domain ids collide with
 *     user ids and get resolves to the user), so we resolve name->id via an
 *     existing mailbox in that domain.
 *
 * Env: STALWART_URL, STALWART_ADMIN_USER, STALWART_ADMIN_PASS
 */
const USING = [
  'urn:ietf:params:jmap:core',
  'urn:stalwart:jmap',
  'urn:ietf:params:jmap:principals',
];

class StalwartClient {
  constructor({ url, user, pass, logger } = {}) {
    this.url = (url || process.env.STALWART_URL || 'http://192.168.88.190:8080').replace(/\/$/, '');
    this.user = user || process.env.STALWART_ADMIN_USER || 'admin';
    this.pass = pass || process.env.STALWART_ADMIN_PASS || '';
    this.logger = logger || console;
    this._auth = 'Basic ' + Buffer.from(`${this.user}:${this.pass}`).toString('base64');
    this._accountId = null;
    this._domainIds = new Map(); // name(lower) -> domainId, cached
  }

  async _session() {
    if (this._accountId) return this._accountId;
    const r = await fetch(`${this.url}/jmap/session`, { headers: { authorization: this._auth } });
    if (!r.ok) throw new Error(`stalwart session ${r.status}`);
    const s = await r.json();
    this._accountId = Object.keys(s.accounts || {})[0];
    if (!this._accountId) throw new Error('stalwart: no account in session');
    return this._accountId;
  }

  async _jmap(methodCalls) {
    const r = await fetch(`${this.url}/jmap/`, {
      method: 'POST',
      headers: { authorization: this._auth, 'content-type': 'application/json' },
      body: JSON.stringify({ using: USING, methodCalls }),
    });
    if (!r.ok) throw new Error(`stalwart jmap ${r.status}: ${await r.text()}`);
    const body = await r.json();
    return body.methodResponses || [];
  }

  // List principals of a given Stalwart type token ("individual", "domain", ...)
  // via the `types` query param, then fetch the full objects.
  async _listPrincipals(typeToken) {
    const acc = await this._session();
    const q = typeToken ? { accountId: acc, types: [typeToken], limit: 1000 }
                        : { accountId: acc, limit: 1000 };
    const res = await this._jmap([
      ['x:Account/query', q, '0'],
      ['x:Account/get', { accountId: acc, '#ids': { resultOf: '0', name: 'x:Account/query', path: '/ids' } }, '1'],
    ]);
    const getResp = res.find((m) => m[0] === 'x:Account/get');
    return (getResp && getResp[1].list) || [];
  }

  // Turn a Stalwart set-error into a readable message (surface password strength,
  // validation, and email errors so the REST caller gets something useful).
  _setError(kind, errs) {
    const first = errs[Object.keys(errs)[0]] || {};
    const msg = first.description
      || (first.validationErrors || []).map((v) => `${v.type} ${v.property || ''}`).join(', ')
      || first.type || 'unknown';
    const e = new Error(`stalwart ${kind}: ${msg}`);
    e.stalwart = first;
    return e;
  }

  async _set(create, destroy) {
    const acc = await this._session();
    const args = { accountId: acc };
    if (create) args.create = create;
    if (destroy) args.destroy = destroy;
    const res = await this._jmap([['x:Account/set', args, '0']]);
    const r = res[0][1];
    if (r.notCreated && Object.keys(r.notCreated).length) throw this._setError('create failed', r.notCreated);
    if (r.notDestroyed && Object.keys(r.notDestroyed).length) throw this._setError('delete failed', r.notDestroyed);
    return r;
  }

  // Generic query+get / set for any x:* type (x:Domain, x:DkimSignature, ...).
  async _typeQuery(type, properties) {
    const acc = await this._session();
    const res = await this._jmap([
      [`${type}/query`, { accountId: acc, limit: 1000 }, '0'],
      [`${type}/get`, { accountId: acc, '#ids': { resultOf: '0', name: `${type}/query`, path: '/ids' }, ...(properties ? { properties } : {}) }, '1'],
    ]);
    const g = res.find((m) => m[0] === `${type}/get`);
    return (g && g[1].list) || [];
  }
  async _typeSet(type, create, destroy) {
    const acc = await this._session();
    const args = { accountId: acc };
    if (create) args.create = create;
    if (destroy) args.destroy = destroy;
    const r = (await this._jmap([[`${type}/set`, args, '0']]))[0][1];
    if (r.notCreated && Object.keys(r.notCreated).length) throw this._setError('create failed', r.notCreated);
    if (r.notDestroyed && Object.keys(r.notDestroyed).length) throw this._setError('delete failed', r.notDestroyed);
    return r;
  }

  // Resolve a domain NAME -> its x:Domain id (== the domainId used by mailboxes). Cached.
  async _resolveDomainId(domain) {
    const key = String(domain).toLowerCase();
    if (this._domainIds.has(key)) return this._domainIds.get(key);
    await this.listDomains(); // populates the cache
    if (this._domainIds.has(key)) return this._domainIds.get(key);
    throw new Error(`stalwart: domain "${domain}" not found — create it first`);
  }

  // ---- Domains ----
  async listDomains() {
    const domains = await this._typeQuery('x:Domain', ['name', 'isEnabled']);
    for (const d of domains) if (d.name) this._domainIds.set(d.name.toLowerCase(), d.id);
    return domains.map((d) => ({ id: d.id, name: d.name, enabled: d.isEnabled !== false }));
  }
  async createDomain(name, description = '') {
    const domain = String(name).toLowerCase();
    const r = await this._typeSet('x:Domain', { d: { name: domain, ...(description ? { description } : {}) } });
    const id = r.created?.d?.id;
    if (id) this._domainIds.set(domain, id);
    // DKIM keys are auto-generated asynchronously — wait briefly for both (rsa + ed25519).
    for (let i = 0; i < 6; i++) {
      const sigs = (await this._typeQuery('x:DkimSignature', ['domainId'])).filter((s) => s.domainId === id);
      if (sigs.length >= 2) break;
      await new Promise((r2) => setTimeout(r2, 600));
    }
    const dns = await this.getDnsRecords(domain).catch(() => null);
    return { id, name: domain, dns };
  }
  async deleteDomain(name) {
    const id = await this._resolveDomainId(name);
    // Remove linked DKIM signatures first, else Stalwart returns objectIsLinked.
    const sigs = (await this._typeQuery('x:DkimSignature', ['domainId'])).filter((s) => s.domainId === id);
    if (sigs.length) await this._typeSet('x:DkimSignature', null, sigs.map((s) => s.id));
    try {
      await this._typeSet('x:Domain', null, [id]);
    } catch (e) {
      if (String(e.message).includes('objectIsLinked')) {
        throw new Error(`stalwart: domain "${name}" still has mailboxes — delete them first`);
      }
      throw e;
    }
    this._domainIds.delete(String(name).toLowerCase());
    return { name: String(name).toLowerCase(), deleted: true };
  }

  // The DNS records a customer must publish for this domain (MX/SPF/DKIM/DMARC).
  // DKIM public keys come straight from Stalwart's auto-generated signatures.
  async getDnsRecords(domain) {
    const d = String(domain).toLowerCase();
    const id = await this._resolveDomainId(d);
    const mailHost = process.env.STALWART_MAIL_HOST || 'mail.spinforge.dev';
    const sigs = (await this._typeQuery('x:DkimSignature', ['selector', 'publicKey', 'domainId'])).filter((s) => s.domainId === id);
    const records = [
      { type: 'MX', host: d, name: '@', ttl: 3600, priority: 10, value: mailHost, purpose: 'Receive mail' },
      { type: 'TXT', host: d, name: '@', ttl: 3600, value: `v=spf1 a:${mailHost} -all`, purpose: 'SPF — authorize this server to send' },
    ];
    for (const s of sigs) {
      const k = /ed25519/i.test(s.selector) ? 'ed25519' : 'rsa';
      records.push({ type: 'TXT', host: `${s.selector}._domainkey.${d}`, name: `${s.selector}._domainkey`, ttl: 3600, value: `v=DKIM1; k=${k}; p=${s.publicKey}`, purpose: `DKIM (${k}) — signs outgoing mail` });
    }
    records.push({ type: 'TXT', host: `_dmarc.${d}`, name: '_dmarc', ttl: 3600, value: `v=DMARC1; p=quarantine; rua=mailto:postmaster@${d}; adkim=s; aspf=s`, purpose: 'DMARC — policy & reports' });
    return { domain: d, mail_host: mailHost, records, as_of: new Date().toISOString() };
  }

  // Resolve the domain's LIVE DNS and compare it to the records we expect,
  // so a caller can tell whether the domain is configured to send/receive and,
  // if not, exactly which record is missing or wrong.
  async checkDnsRecords(domain) {
    // Public recursive resolvers — the cluster's internal DNS does not recurse
    // external MX/TXT reliably (returns ENODATA).
    const dnsp = new (require('dns').promises.Resolver)();
    dnsp.setServers(['1.1.1.1', '8.8.8.8', '9.9.9.9']);
    const d = String(domain).toLowerCase();
    const { mail_host: mailHost, records } = await this.getDnsRecords(d);

    const txtAt = async (host) => {
      try { return (await dnsp.resolveTxt(host)).map((c) => c.join('')); }
      catch (e) { return { _err: e.code || e.message }; }
    };

    const out = [];
    for (const rec of records) {
      const base = { type: rec.type, host: rec.host, purpose: rec.purpose, expected: rec.value };
      if (rec.type === 'MX') {
        let mx;
        try { mx = await dnsp.resolveMx(d); } catch (e) { mx = { _err: e.code || e.message }; }
        if (mx._err) { out.push({ ...base, status: 'missing', found: null, detail: `no MX (${mx._err})` }); continue; }
        const hit = mx.find((m) => m.exchange.toLowerCase().replace(/\.$/, '') === mailHost.toLowerCase());
        out.push(hit
          ? { ...base, status: 'ok', found: `${hit.exchange} (pri ${hit.priority})` }
          : { ...base, status: 'mismatch', found: mx.map((m) => m.exchange).join(', '), detail: `expected ${mailHost}` });
        continue;
      }
      // TXT-based: SPF, DKIM, DMARC
      const txt = await txtAt(rec.host);
      if (txt._err) { out.push({ ...base, status: 'missing', found: null, detail: `no TXT (${txt._err})` }); continue; }
      if (/^v=spf1/i.test(rec.value)) {
        const spf = txt.find((v) => /^v=spf1/i.test(v));
        if (!spf) out.push({ ...base, status: 'missing', found: null, detail: 'no SPF record' });
        else if (spf.toLowerCase().includes(`a:${mailHost.toLowerCase()}`) || spf.toLowerCase().includes(mailHost.toLowerCase()))
          out.push({ ...base, status: 'ok', found: spf });
        else out.push({ ...base, status: 'mismatch', found: spf, detail: `does not authorize ${mailHost}` });
      } else if (/k=(rsa|ed25519)/i.test(rec.value)) {
        const wantP = (rec.value.match(/p=([A-Za-z0-9+/=]+)/) || [])[1] || '';
        const dk = txt.find((v) => /v=dkim1/i.test(v));
        if (!dk) out.push({ ...base, status: 'missing', found: null, detail: 'no DKIM record at this selector' });
        else if (wantP && dk.includes(wantP)) out.push({ ...base, status: 'ok', found: dk.slice(0, 60) + '…' });
        else out.push({ ...base, status: 'mismatch', found: dk.slice(0, 60) + '…', detail: 'public key does not match' });
      } else if (/^v=dmarc1/i.test(rec.value)) {
        const dmarc = txt.find((v) => /^v=dmarc1/i.test(v));
        out.push(dmarc ? { ...base, status: 'ok', found: dmarc } : { ...base, status: 'missing', found: null, detail: 'no DMARC record' });
      } else {
        out.push({ ...base, status: 'unknown', found: txt });
      }
    }

    const byType = (t) => out.filter((r) => r.type === 'MX' ? t === 'MX' : (r.expected || '').toLowerCase().startsWith(t.toLowerCase()));
    const okAny = (arr) => arr.length > 0 && arr.some((r) => r.status === 'ok');
    const mxOk = okAny(out.filter((r) => r.type === 'MX'));
    const spfOk = okAny(byType('v=spf1'));
    const dkimOk = okAny(out.filter((r) => /k=(rsa|ed25519)/i.test(r.expected || '')));
    const dmarcOk = okAny(byType('v=dmarc1'));

    return {
      domain: d,
      mail_host: mailHost,
      can_send: spfOk && dkimOk,       // SPF + DKIM are what deliverability needs
      can_receive: mxOk,               // MX is what inbound needs
      ready: mxOk && spfOk && dkimOk,  // fully wired
      summary: { mx: mxOk, spf: spfOk, dkim: dkimOk, dmarc: dmarcOk },
      records: out,
      checked_at: new Date().toISOString(),
    };
  }

  // Live summary + metrics of the mail server, for the Platform health view.
  // Everything here is derived from JMAP (reliable), not a Prometheus scrape.
  async serverStatus() {
    const host = process.env.STALWART_MAIL_HOST || 'mail.spinforge.dev';
    const base = { host, backend: 'Stalwart', checked_at: new Date().toISOString() };
    let reachable = false;
    try { await this._session(); reachable = true; } catch (_) { reachable = false; }
    if (!reachable) return { ...base, reachable: false, counts: { domains: 0, mailboxes: 0 }, domains: [] };

    const [domains, users] = await Promise.all([
      this.listDomains().catch(() => []),
      this.listUsers().catch(() => []),
    ]);
    const byDomain = {};
    for (const u of users) {
      const d = ((u.email || '').split('@')[1] || '').toLowerCase();
      if (d) byDomain[d] = (byDomain[d] || 0) + 1;
    }
    const domainRows = domains
      .map((d) => ({ name: d.name, enabled: d.enabled !== false, mailboxes: byDomain[(d.name || '').toLowerCase()] || 0 }))
      .sort((a, b) => b.mailboxes - a.mailboxes);
    return {
      ...base,
      reachable: true,
      default_domain: process.env.STALWART_DEFAULT_DOMAIN || 'spinforge.dev',
      counts: { domains: domains.length, mailboxes: users.length },
      domains: domainRows,
    };
  }

  // ---- Users (mailboxes) ----
  static _quotaBytes(quotas) {
    // Stalwart stores quota as { "0": bytes } (0/absent = unlimited).
    if (!quotas || typeof quotas !== 'object') return 0;
    const v = quotas['0'] ?? quotas[0] ?? Object.values(quotas)[0];
    return Number(v) || 0;
  }
  async listUsers(domain) {
    const users = await this._listPrincipals('individual');
    return users
      .filter((u) => !domain || (u.emailAddress || '').toLowerCase().endsWith('@' + domain.toLowerCase()))
      .map((u) => ({
        id: u.id, name: u.name, email: u.emailAddress, description: u.description,
        quota: StalwartClient._quotaBytes(u.quotas),   // limit in bytes (0 = unlimited)
        used: Number(u.usedDiskQuota) || 0,             // bytes used
      }));
  }
  // Set a mailbox's storage quota in bytes (0 = unlimited).
  async setQuota(id, bytes) {
    const acc = await this._session();
    const q = Number(bytes) > 0 ? { 0: Math.floor(Number(bytes)) } : {};
    const res = await this._jmap([['x:Account/set', { accountId: acc, update: { [id]: { quotas: q } } }, '0']]);
    const r = res[0][1];
    if (r.notUpdated && r.notUpdated[id]) throw this._setError('quota update failed', r.notUpdated);
    return { id, quota: Number(bytes) || 0, updated: true };
  }
  // Per-domain usage summary derived from its mailboxes.
  async domainUsage(domain) {
    const users = await this.listUsers(domain);
    const usedBytes = users.reduce((s, u) => s + (u.used || 0), 0);
    const quotaBytes = users.reduce((s, u) => s + (u.quota || 0), 0);
    return {
      domain: String(domain).toLowerCase(),
      mailboxes: users.length,
      used_bytes: usedBytes,
      quota_bytes: quotaBytes,
      per_mailbox: users.map((u) => ({ email: u.email, used: u.used, quota: u.quota })),
    };
  }
  async createUser({ name, email, password, description = '', quota }) {
    if (!email || email.indexOf('@') < 0) throw new Error('stalwart: email (local@domain) is required');
    const [localPart, domain] = email.split('@');
    const domainId = await this._resolveDomainId(domain);
    const principal = {
      '@type': 'User',
      name: localPart,             // LOCAL PART only — server derives emailAddress
      domainId,
      credentials: { 0: { '@type': 'Password', secret: password } },
      // a human display name (if any) goes in description, not the login handle
      description: description || (name && name !== localPart ? name : ''),
    };
    if (quota) principal.quotas = { 0: quota };
    const r = await this._set({ u: principal });
    return { id: r.created?.u?.id, name: principal.name, email };
  }
  async deleteUser(id) {
    await this._set(null, [id]);
    return { id, deleted: true };
  }
  async setPassword(id, password) {
    const acc = await this._session();
    const res = await this._jmap([['x:Account/set', { accountId: acc, update: { [id]: { 'credentials/0': { '@type': 'Password', secret: password } } } }, '0']]);
    const r = res[0][1];
    if (r.notUpdated && r.notUpdated[id]) throw this._setError('password update failed', r.notUpdated);
    return { id, updated: true };
  }
}

module.exports = StalwartClient;
