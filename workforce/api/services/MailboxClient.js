/**
 * MailboxClient — the data plane for a single mailbox.
 *
 * Where StalwartClient is the ADMIN control plane (create domains/mailboxes with
 * the server admin credential), this class acts AS a mailbox using that
 * mailbox's own credentials, over JMAP. It backs the REST send/receive wrapper
 * so an app or AI-employee can send and read mail with a plain HTTP call
 * instead of speaking JMAP/SMTP/IMAP directly.
 *
 * Auth is the mailbox's own login (forwarded from the REST caller's Basic
 * header) — so a caller can only ever touch the mailbox it has credentials for.
 */
const MAIL = 'urn:ietf:params:jmap:mail';
const SUBMISSION = 'urn:ietf:params:jmap:submission';
const CORE = 'urn:ietf:params:jmap:core';

class MailboxError extends Error {
  constructor(message, statusCode = 502) { super(message); this.statusCode = statusCode; }
}

class MailboxClient {
  constructor({ email, password, url } = {}) {
    if (!email || !password) throw new MailboxError('mailbox credentials required', 401);
    this.email = String(email).toLowerCase();
    this.url = (url || process.env.STALWART_URL || 'http://192.168.88.190:8080').replace(/\/$/, '');
    this._auth = 'Basic ' + Buffer.from(`${email}:${password}`).toString('base64');
    this._accountId = null;
    this._identityId = null;
    this._roles = null; // {inbox,drafts,sent,trash,junk} -> mailboxId
  }

  async _session() {
    if (this._accountId) return this._accountId;
    const r = await fetch(`${this.url}/jmap/session`, { headers: { authorization: this._auth } });
    if (r.status === 401) throw new MailboxError('invalid mailbox credentials', 401);
    if (!r.ok) throw new MailboxError(`mail session ${r.status}`);
    const s = await r.json();
    this._accountId = (s.primaryAccounts || {})[MAIL] || Object.keys(s.accounts || {})[0];
    if (!this._accountId) throw new MailboxError('no mail account for this login', 403);
    return this._accountId;
  }

  async _jmap(using, methodCalls) {
    const r = await fetch(`${this.url}/jmap/`, {
      method: 'POST',
      headers: { authorization: this._auth, 'content-type': 'application/json' },
      body: JSON.stringify({ using, methodCalls }),
    });
    if (r.status === 401) throw new MailboxError('invalid mailbox credentials', 401);
    if (!r.ok) throw new MailboxError(`mail jmap ${r.status}: ${await r.text()}`);
    const body = await r.json();
    const responses = body.methodResponses || [];
    const err = responses.find((m) => m[0] === 'error');
    if (err) throw new MailboxError(`mail jmap error: ${JSON.stringify(err[1])}`);
    return responses;
  }

  static _resp(responses, name) {
    const m = responses.find((x) => x[0] === name);
    return m ? m[1] : null;
  }

  // Map special-use roles → mailboxId (cached for the client's lifetime).
  async _mailboxRoles() {
    if (this._roles) return this._roles;
    const acc = await this._session();
    const res = await this._jmap([CORE, MAIL], [
      ['Mailbox/get', { accountId: acc, properties: ['id', 'role', 'name'] }, '0'],
    ]);
    const list = (MailboxClient._resp(res, 'Mailbox/get') || {}).list || [];
    const roles = {};
    for (const m of list) {
      if (m.role) roles[m.role] = m.id;
      roles[`name:${(m.name || '').toLowerCase()}`] = m.id;
    }
    this._roles = roles;
    return roles;
  }

  // Upload one attachment to the JMAP blob store → returns { blobId, type, size }.
  // We use the internal server URL (not the session's public uploadUrl host) so
  // the hop stays inside the cluster.
  async _uploadBlob(buffer, contentType = 'application/octet-stream') {
    const acc = await this._session();
    const r = await fetch(`${this.url}/jmap/upload/${acc}/`, {
      method: 'POST',
      headers: { authorization: this._auth, 'content-type': contentType },
      body: buffer,
    });
    if (r.status === 401) throw new MailboxError('invalid mailbox credentials', 401);
    if (!r.ok) throw new MailboxError(`attachment upload failed (${r.status}): ${await r.text()}`, r.status === 413 ? 413 : 502);
    return r.json(); // { accountId, blobId, type, size }
  }

  // Normalize + upload the caller's attachments. Each is
  // { filename, contentType?, content(base64) } (aliases: name, type, data).
  async _prepareAttachments(list) {
    if (!list || !list.length) return [];
    const out = [];
    for (const a of list) {
      const name = a.filename || a.name;
      const type = a.contentType || a.type || 'application/octet-stream';
      const b64 = a.content || a.data || a.base64;
      if (!b64) throw new MailboxError(`attachment "${name || '?'}" is missing base64 content`, 400);
      let buf;
      try { buf = Buffer.from(String(b64).replace(/^data:[^;]+;base64,/, ''), 'base64'); }
      catch { throw new MailboxError(`attachment "${name || '?'}" has invalid base64`, 400); }
      const up = await this._uploadBlob(buf, type);
      out.push({
        blobId: up.blobId, type: up.type || type, name: name || 'attachment',
        disposition: a.inline ? 'inline' : 'attachment',
        ...(a.cid ? { cid: a.cid } : {}),
      });
    }
    return out;
  }

  async _identity() {
    if (this._identityId) return this._identityId;
    const acc = await this._session();
    const res = await this._jmap([CORE, SUBMISSION], [['Identity/get', { accountId: acc }, '0']]);
    const list = (MailboxClient._resp(res, 'Identity/get') || {}).list || [];
    const mine = list.find((i) => (i.email || '').toLowerCase() === this.email) || list[0];
    if (!mine) throw new MailboxError('no send identity for this mailbox', 403);
    this._identityId = mine.id;
    return this._identityId;
  }

  static _addrList(v) {
    if (!v) return undefined;
    const arr = Array.isArray(v) ? v : [v];
    return arr
      .map((x) => (typeof x === 'string' ? { email: x } : { email: x.email, name: x.name }))
      .filter((x) => x.email);
  }

  static _normalize(e) {
    return {
      id: e.id,
      threadId: e.threadId,
      subject: e.subject || '',
      from: (e.from || []).map((a) => ({ email: a.email, name: a.name })),
      to: (e.to || []).map((a) => ({ email: a.email, name: a.name })),
      cc: (e.cc || []).map((a) => ({ email: a.email, name: a.name })),
      receivedAt: e.receivedAt,
      preview: e.preview || '',
      hasAttachment: !!e.hasAttachment,
      unread: !(e.keywords && e.keywords.$seen),
      size: e.size,
    };
  }

  // ---- Receive ----

  // List messages in a folder (default inbox). Newest first.
  async listMessages({ mailbox = 'inbox', limit = 25, offset = 0, unreadOnly = false } = {}) {
    const acc = await this._session();
    const roles = await this._mailboxRoles();
    const mbId = roles[mailbox] || roles[`name:${String(mailbox).toLowerCase()}`] || roles.inbox;
    if (!mbId) throw new MailboxError(`mailbox folder "${mailbox}" not found`, 404);
    const filter = { inMailbox: mbId };
    if (unreadOnly) filter.notKeyword = '$seen';
    const res = await this._jmap([CORE, MAIL], [
      ['Email/query', {
        accountId: acc, filter,
        sort: [{ property: 'receivedAt', isAscending: false }],
        limit: Math.min(Number(limit) || 25, 100), position: Number(offset) || 0,
        calculateTotal: true,
      }, '0'],
      ['Email/get', {
        accountId: acc,
        '#ids': { resultOf: '0', name: 'Email/query', path: '/ids' },
        properties: ['id', 'threadId', 'subject', 'from', 'to', 'cc', 'receivedAt', 'preview', 'hasAttachment', 'keywords', 'size'],
      }, '1'],
    ]);
    const q = MailboxClient._resp(res, 'Email/query') || {};
    const g = MailboxClient._resp(res, 'Email/get') || {};
    return {
      mailbox, total: q.total ?? (g.list || []).length, limit: Number(limit) || 25, offset: Number(offset) || 0,
      messages: (g.list || []).map(MailboxClient._normalize),
    };
  }

  // Fetch one message including body + attachment metadata.
  async getMessage(id) {
    const acc = await this._session();
    const res = await this._jmap([CORE, MAIL], [
      ['Email/get', {
        accountId: acc, ids: [id],
        properties: ['id', 'threadId', 'subject', 'from', 'to', 'cc', 'bcc', 'replyTo', 'receivedAt', 'sentAt',
          'preview', 'hasAttachment', 'keywords', 'size', 'textBody', 'htmlBody', 'bodyValues', 'attachments'],
        fetchAllBodyValues: true, maxBodyValueBytes: 512000,
      }, '0'],
    ]);
    const e = ((MailboxClient._resp(res, 'Email/get') || {}).list || [])[0];
    if (!e) throw new MailboxError('message not found', 404);
    const bodyText = (e.textBody || []).map((p) => (e.bodyValues?.[p.partId]?.value) || '').join('\n').trim();
    const bodyHtml = (e.htmlBody || []).map((p) => (e.bodyValues?.[p.partId]?.value) || '').join('\n').trim();
    return {
      ...MailboxClient._normalize(e),
      sentAt: e.sentAt,
      replyTo: (e.replyTo || []).map((a) => ({ email: a.email, name: a.name })),
      text: bodyText || null,
      html: bodyHtml || null,
      attachments: (e.attachments || []).map((a) => ({ name: a.name, type: a.type, size: a.size, blobId: a.blobId })),
    };
  }

  // Download one attachment (or any blob) by its blobId. Returns the raw bytes
  // plus content-type, for the REST layer to stream back.
  async downloadBlob(blobId, name = 'attachment', type = 'application/octet-stream') {
    const acc = await this._session();
    const url = `${this.url}/jmap/download/${acc}/${blobId}/${encodeURIComponent(name)}?accept=${encodeURIComponent(type)}`;
    const r = await fetch(url, { headers: { authorization: this._auth } });
    if (r.status === 401) throw new MailboxError('invalid mailbox credentials', 401);
    if (r.status === 404) throw new MailboxError('attachment not found', 404);
    if (!r.ok) throw new MailboxError(`attachment download failed (${r.status})`, 502);
    const buf = Buffer.from(await r.arrayBuffer());
    return { buffer: buf, type: r.headers.get('content-type') || type, name };
  }

  // ---- Mutate ----

  async markRead(id, read = true) {
    const acc = await this._session();
    const patch = read ? { 'keywords/$seen': true } : { 'keywords/$seen': null };
    const res = await this._jmap([CORE, MAIL], [
      ['Email/set', { accountId: acc, update: { [id]: patch } }, '0'],
    ]);
    const r = MailboxClient._resp(res, 'Email/set') || {};
    if (r.notUpdated && r.notUpdated[id]) throw new MailboxError(`could not update: ${JSON.stringify(r.notUpdated[id])}`, 400);
    return { id, unread: !read };
  }

  async deleteMessage(id, { permanent = false } = {}) {
    const acc = await this._session();
    const roles = await this._mailboxRoles();
    if (!permanent && roles.trash) {
      const res = await this._jmap([CORE, MAIL], [
        ['Email/set', { accountId: acc, update: { [id]: { mailboxIds: { [roles.trash]: true } } } }, '0'],
      ]);
      const r = MailboxClient._resp(res, 'Email/set') || {};
      if (r.notUpdated && r.notUpdated[id]) throw new MailboxError('message not found', 404);
      return { id, deleted: true, trashed: true };
    }
    const res = await this._jmap([CORE, MAIL], [
      ['Email/set', { accountId: acc, destroy: [id] }, '0'],
    ]);
    const r = MailboxClient._resp(res, 'Email/set') || {};
    if (!(r.destroyed || []).includes(id)) throw new MailboxError('message not found', 404);
    return { id, deleted: true };
  }

  // ---- Send ----

  async send({ to, cc, bcc, subject = '', text, html, replyTo, attachments } = {}) {
    const rcptTo = MailboxClient._addrList(to);
    if (!rcptTo || !rcptTo.length) throw new MailboxError('at least one "to" recipient is required', 400);
    const atts = await this._prepareAttachments(attachments);
    if (!text && !html && !atts.length) throw new MailboxError('a text or html body (or an attachment) is required', 400);
    const acc = await this._session();
    const identityId = await this._identity();
    const roles = await this._mailboxRoles();
    const draftsId = roles.drafts || roles.inbox;
    const sentId = roles.sent;

    const bodyValues = {};
    const textBody = [];
    const htmlBody = [];
    if (text) { bodyValues.t = { value: text }; textBody.push({ partId: 't', type: 'text/plain' }); }
    if (html) { bodyValues.h = { value: html }; htmlBody.push({ partId: 'h', type: 'text/html' }); }

    const email = {
      mailboxIds: { [draftsId]: true },
      keywords: { $draft: true, $seen: true },
      from: [{ email: this.email }],
      to: rcptTo,
      ...(MailboxClient._addrList(cc) ? { cc: MailboxClient._addrList(cc) } : {}),
      ...(MailboxClient._addrList(bcc) ? { bcc: MailboxClient._addrList(bcc) } : {}),
      ...(MailboxClient._addrList(replyTo) ? { replyTo: MailboxClient._addrList(replyTo) } : {}),
      subject,
      ...(textBody.length ? { textBody } : {}),
      ...(htmlBody.length ? { htmlBody } : {}),
      ...(atts.length ? { attachments: atts } : {}),
      bodyValues,
    };

    // On send success: drop the $draft keyword and move it into Sent.
    const onSuccessUpdateEmail = { '#sub': { 'keywords/$draft': null } };
    if (sentId) {
      onSuccessUpdateEmail['#sub'][`mailboxIds/${draftsId}`] = null;
      onSuccessUpdateEmail['#sub'][`mailboxIds/${sentId}`] = true;
    }

    const envelope = {
      mailFrom: { email: this.email },
      rcptTo: [...rcptTo, ...(MailboxClient._addrList(cc) || []), ...(MailboxClient._addrList(bcc) || [])].map((a) => ({ email: a.email })),
    };

    const res = await this._jmap([CORE, MAIL, SUBMISSION], [
      ['Email/set', { accountId: acc, create: { draft: email } }, '0'],
      ['EmailSubmission/set', {
        accountId: acc,
        create: { sub: { emailId: '#draft', identityId, envelope } },
        onSuccessUpdateEmail,
      }, '1'],
    ]);

    const emailSet = MailboxClient._resp(res, 'Email/set') || {};
    if (emailSet.notCreated && emailSet.notCreated.draft) {
      throw new MailboxError(`could not compose message: ${JSON.stringify(emailSet.notCreated.draft)}`, 400);
    }
    const subSet = MailboxClient._resp(res, 'EmailSubmission/set') || {};
    if (subSet.notCreated && subSet.notCreated.sub) {
      throw new MailboxError(`send rejected: ${JSON.stringify(subSet.notCreated.sub)}`, 400);
    }
    const emailId = (emailSet.created && emailSet.created.draft && emailSet.created.draft.id) || null;
    const submissionId = (subSet.created && subSet.created.sub && subSet.created.sub.id) || null;
    return { sent: true, emailId, submissionId, from: this.email, to: rcptTo.map((a) => a.email) };
  }
}

module.exports = { MailboxClient, MailboxError };
