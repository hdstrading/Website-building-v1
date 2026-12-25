/* ==========================================================================
 * inbound-mail.js — "reply by email" for Talk-to-HR.
 * --------------------------------------------------------------------------
 * Optional. When IMAP_* env vars are set, polls an HR mailbox for replies to
 * the "New HR message" emails the app sends. Each notification carries a token
 * [HRT-<userId>] in the subject; a reply that keeps that token is matched back
 * to the employee's Talk-to-HR thread and posted as an HR message.
 *
 * If IMAP is not configured, this is a no-op (reply-by-email simply off).
 * Needs a dedicated/HR mailbox + an app password (e.g. a Gmail App Password).
 * ========================================================================== */
'use strict';
const { ImapFlow } = require('imapflow');
const { simpleParser } = require('mailparser');

function configured() {
  return !!(process.env.IMAP_HOST && process.env.IMAP_USER && process.env.IMAP_PASS);
}

// Keep only the newly-typed reply, dropping quoted history below the usual markers.
function stripQuoted(text) {
  if (!text) return '';
  const lines = String(text).replace(/\r\n/g, '\n').split('\n');
  const out = [];
  for (const ln of lines) {
    if (/^\s*On\b.*\bwrote:\s*$/.test(ln)) break;              // "On <date>, <name> wrote:"
    if (/^-{2,}\s*Original Message\s*-{2,}/i.test(ln)) break;   // Outlook
    if (/^_{10,}\s*$/.test(ln)) break;                          // Outlook divider
    if (/^\s*>/.test(ln)) break;                                // first quoted line
    if (/^\s*From:\s.+@/.test(ln)) break;                       // forwarded header
    out.push(ln);
  }
  return out.join('\n').trim();
}

async function pollOnce(onReply) {
  if (!configured()) return;
  const client = new ImapFlow({
    host: process.env.IMAP_HOST,
    port: Number(process.env.IMAP_PORT || 993),
    secure: String(process.env.IMAP_SECURE || 'true').toLowerCase() !== 'false',
    auth: { user: process.env.IMAP_USER, pass: process.env.IMAP_PASS },
    logger: false
  });
  await client.connect();
  try {
    const lock = await client.getMailboxLock('INBOX');
    try {
      let uids = [];
      try { uids = await client.search({ seen: false }, { uid: true }); } catch (e) { uids = []; }
      for (const uid of (uids || [])) {
        let handledOrOurs = false;
        try {
          const msg = await client.fetchOne(uid, { source: true }, { uid: true });
          if (msg && msg.source) {
            const parsed = await simpleParser(msg.source);
            const m = /\[HRT-(\d+)\]/.exec(parsed.subject || '');
            if (m) {
              handledOrOurs = true; // one of ours — mark seen even if rejected, so we don't loop
              const fromObj = (parsed.from && parsed.from.value && parsed.from.value[0]) || {};
              const text = stripQuoted(parsed.text || '');
              if (text) {
                await onReply({
                  userId: Number(m[1]),
                  fromEmail: String(fromObj.address || '').toLowerCase(),
                  fromName: fromObj.name || fromObj.address || 'HR',
                  text: text
                });
              }
            }
          }
        } catch (e) { console.error('[inbound mail] message error:', e.message); }
        if (handledOrOurs) { try { await client.messageFlagsAdd(uid, ['\\Seen'], { uid: true }); } catch (e) { /* ignore */ } }
      }
    } finally { lock.release(); }
  } finally { try { await client.logout(); } catch (e) { /* ignore */ } }
}

// Start a background poller. onReply({userId, fromEmail, fromName, text}) is async.
function startInboundMailPoller(onReply, intervalMs) {
  if (!configured()) { console.log('[inbound mail] IMAP not configured — reply-by-email is off.'); return; }
  const run = function () { pollOnce(onReply).catch(function (e) { console.error('[inbound mail] poll failed:', e.message); }); };
  setTimeout(run, 8000);
  setInterval(run, intervalMs || 120000);
  console.log('[inbound mail] reply-by-email poller started (every ' + Math.round((intervalMs || 120000) / 1000) + 's).');
}

module.exports = { configured, pollOnce, startInboundMailPoller, stripQuoted };
