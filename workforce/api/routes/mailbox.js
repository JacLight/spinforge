/**
 * Mailbox data-plane REST API — send & receive for a single mailbox.
 *
 * Mounted at /_api/mailbox. Unlike /_api/mail (admin/partner control plane),
 * this is authenticated by the MAILBOX'S OWN credentials, sent as HTTP Basic
 * auth: `Authorization: Basic base64(email:password)`. Those credentials are
 * forwarded to Stalwart over JMAP — the wrapper stores nothing and a caller can
 * only ever act on the mailbox it holds the password for.
 *
 *   GET    /messages            list a folder (?mailbox=inbox&limit&offset&unread=1)
 *   GET    /messages/:id        fetch one message (body + attachments)
 *   POST   /messages/:id/read   mark read/unread  {read?:true}
 *   DELETE /messages/:id        delete (?permanent=1 to skip Trash)
 *   POST   /send                send  {to, cc?, bcc?, subject, text?, html?, replyTo?}
 *   GET    /whoami              verify credentials; returns email + folders
 */
const express = require('express');
const router = express.Router();
const { MailboxClient, MailboxError } = require('../services/MailboxClient');

// Parse the mailbox's Basic credentials off the request. We accept Basic auth
// (standard) or an explicit x-mailbox-user / x-mailbox-pass pair.
function mailboxAuth(req, res, next) {
  let email, password;
  const h = req.headers['authorization'] || '';
  const m = /^Basic\s+(.+)$/i.exec(h);
  if (m) {
    const decoded = Buffer.from(m[1], 'base64').toString('utf8');
    const i = decoded.indexOf(':');
    if (i > -1) { email = decoded.slice(0, i); password = decoded.slice(i + 1); }
  }
  email = email || req.headers['x-mailbox-user'];
  password = password || req.headers['x-mailbox-pass'];
  if (!email || !password) {
    res.set('WWW-Authenticate', 'Basic realm="SpinForge Mailbox"');
    return res.status(401).json({ error: 'mailbox_auth_required', message: 'Send the mailbox email + password as HTTP Basic auth.' });
  }
  try {
    req.mbx = new MailboxClient({ email, password });
    next();
  } catch (e) {
    res.status(e.statusCode || 401).json({ error: 'mailbox_auth_failed', message: e.message });
  }
}

function handle(res, e) {
  const code = e instanceof MailboxError ? e.statusCode : 500;
  res.status(code || 500).json({ error: 'mailbox_error', message: e.message });
}

router.use(mailboxAuth);

router.get('/whoami', async (req, res) => {
  try {
    await req.mbx._session();
    const roles = await req.mbx._mailboxRoles();
    const folders = Object.keys(roles).filter((k) => !k.startsWith('name:'));
    res.json({ email: req.mbx.email, folders });
  } catch (e) { handle(res, e); }
});

router.get('/messages', async (req, res) => {
  try {
    res.json(await req.mbx.listMessages({
      mailbox: req.query.mailbox || 'inbox',
      limit: req.query.limit, offset: req.query.offset,
      unreadOnly: req.query.unread === '1' || req.query.unread === 'true',
    }));
  } catch (e) { handle(res, e); }
});

router.get('/messages/:id', async (req, res) => {
  try { res.json(await req.mbx.getMessage(req.params.id)); } catch (e) { handle(res, e); }
});

router.post('/messages/:id/read', async (req, res) => {
  try {
    const read = req.body && req.body.read === false ? false : true;
    res.json(await req.mbx.markRead(req.params.id, read));
  } catch (e) { handle(res, e); }
});

router.delete('/messages/:id', async (req, res) => {
  try {
    res.json(await req.mbx.deleteMessage(req.params.id, { permanent: req.query.permanent === '1' || req.query.permanent === 'true' }));
  } catch (e) { handle(res, e); }
});

router.post('/send', async (req, res) => {
  try {
    const { to, cc, bcc, subject, text, html, replyTo, attachments } = req.body || {};
    res.status(201).json(await req.mbx.send({ to, cc, bcc, subject, text, html, replyTo, attachments }));
  } catch (e) { handle(res, e); }
});

module.exports = router;
