// Tresor feed: a read-only summary of this portal for Safety Simplified's Tresor dashboard.
// Locked with TRESOR_KEY (set on Railway); nothing here is reachable without it. The same key signs the
// pass that lets Safety Simplified staff in from Tresor (see /enter below).
const express = require('express');
const crypto = require('crypto');
const { q } = require('../lib/db');
const client = require('../lib/client');

const r = express.Router();
const EXPIRING_DAYS = 30;

// ---- Entry from Tresor: Safety Simplified staff come in from their Tresor dashboard without a second login. ----
// Tresor hands the browser a pass signed with TRESOR_KEY: who it is, which portal it is for, good for one minute
// and for one use. A good pass logs that person in here under their own name with Safety Simplified (owner) access.
// They have no password on this portal, so Tresor is the only way in for them.
const { setSession } = require('../lib/auth');
const used = new Map(); // pass ids already spent, kept until they would have run out anyway
const page = (res, status, title, text) => res.status(status).type('html').send(`<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${title}</title></head>
<body style="font-family:system-ui,sans-serif;background:#f4f1ea;color:#18201b;display:grid;place-items:center;min-height:100vh;margin:0"><div style="background:#fff;border:1px solid #e2ddd2;border-radius:16px;padding:2rem;max-width:420px"><h1 style="font-size:1.2rem;margin:0 0 .5rem">${title}</h1><p style="margin:0;color:#4b5550">${text}</p></div></body></html>`);
function readPass(pass, host) {
  const key = process.env.TRESOR_KEY;
  if (!key || typeof pass !== 'string' || !pass.includes('.')) return null;
  const [body, mac] = pass.split('.');
  const want = crypto.createHmac('sha256', key).update('tresor-pass.' + body).digest('base64url');
  const a = Buffer.from(String(mac)), b = Buffer.from(want);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  let p; try { p = JSON.parse(Buffer.from(body, 'base64url').toString()); } catch { return null; }
  if (!p || typeof p.email !== 'string' || typeof p.name !== 'string' || typeof p.id !== 'string') return null;
  if (!p.exp || p.exp < Date.now() || p.exp > Date.now() + 5 * 60 * 1000) return null;
  if (String(p.aud || '').toLowerCase() !== String(host || '').toLowerCase()) return null; // a pass made for another portal
  return p;
}
r.post('/enter', express.urlencoded({ extended: false, limit: '4kb' }), async (req, res) => {
  const p = readPass((req.body || {}).pass, req.get('host'));
  for (const [id, exp] of used) if (exp < Date.now()) used.delete(id);
  if (!p || used.has(p.id)) return page(res, 401, 'That did not work', 'This way in lasts a minute and works once. Go back to Tresor and open the portal again.');
  used.set(p.id, p.exp);
  const email = p.email.trim().toLowerCase().slice(0, 160), name = p.name.trim().slice(0, 100) || email;
  const u = (await q(`INSERT INTO users (name, email, password_hash, role) VALUES ($1, $2, $3, 'owner')
      ON CONFLICT (email) DO UPDATE SET role = 'owner', active = TRUE RETURNING id, name`, [`${name} (Safety Simplified)`, email, '!tresor:' + crypto.randomBytes(16).toString('hex')])).rows[0];
  console.log('Tresor entry:', u.name, email);
  setSession(res, u);
  res.redirect(303, '/admin');
});

r.use((req, res, next) => {
  const key = process.env.TRESOR_KEY, given = req.get('x-tresor-key') || '';
  if (!key || given.length !== key.length || !crypto.timingSafeEqual(Buffer.from(given), Buffer.from(key))) return res.status(401).json({ error: 'Not authorised.' });
  next();
});

r.get('/summary', async (req, res) => {
  const latest = `SELECT DISTINCT ON (ql.operative_id, ql.qual_type_id) ql.operative_id, ql.qual_type_id, ql.expires_on
    FROM quals ql ORDER BY ql.operative_id, ql.qual_type_id, ql.expires_on DESC NULLS FIRST, ql.id DESC`;
  const counts = (await q(`SELECT
      (SELECT COUNT(*)::int FROM operatives WHERE active) AS operatives,
      (SELECT COUNT(*)::int FROM jobs WHERE status = 'live') AS live_jobs,
      (SELECT COUNT(*)::int FROM talks WHERE status = 'issued') AS open_talks,
      (SELECT COUNT(*)::int FROM signoffs WHERE operative_id IS NULL) AS unmatched,
      (SELECT COUNT(*)::int FROM (${latest}) l JOIN operatives o ON o.id = l.operative_id AND o.active JOIN qual_types t ON t.id = l.qual_type_id AND t.active
         WHERE l.expires_on < CURRENT_DATE) AS expired,
      (SELECT COUNT(*)::int FROM (${latest}) l JOIN operatives o ON o.id = l.operative_id AND o.active JOIN qual_types t ON t.id = l.qual_type_id AND t.active
         WHERE l.expires_on >= CURRENT_DATE AND l.expires_on <= CURRENT_DATE + ${EXPIRING_DAYS}) AS expiring,
      (SELECT COUNT(*)::int FROM operatives o CROSS JOIN qual_types t WHERE o.active AND t.active AND t.required
         AND NOT EXISTS (SELECT 1 FROM quals ql WHERE ql.operative_id = o.id AND ql.qual_type_id = t.id)) AS missing,
      (SELECT MAX(signed_at) FROM signoffs) AS last_signoff,
      (SELECT COUNT(*)::int FROM signoffs WHERE signed_at > NOW() - INTERVAL '30 days') AS signoffs_30d`)).rows[0];
  const talks = (await q(`SELECT t.ref, t.title, t.issued_at,
      (SELECT COUNT(DISTINCT s.operative_id)::int FROM signoffs s WHERE s.talk_id = t.id AND s.operative_id IS NOT NULL) AS signed,
      CASE WHEN t.job_id IS NULL THEN (SELECT COUNT(*)::int FROM operatives WHERE active)
           ELSE (SELECT COUNT(*)::int FROM job_operatives jo JOIN operatives o ON o.id = jo.operative_id AND o.active WHERE jo.job_id = t.job_id) END AS expected
      FROM talks t WHERE t.status = 'issued' ORDER BY t.issued_at DESC LIMIT 10`)).rows;
  const tickets = (await q(`SELECT o.full_name, t.name AS type_name, l.expires_on FROM (${latest}) l
      JOIN operatives o ON o.id = l.operative_id AND o.active JOIN qual_types t ON t.id = l.qual_type_id AND t.active
      WHERE l.expires_on <= CURRENT_DATE + ${EXPIRING_DAYS} ORDER BY l.expires_on LIMIT 25`)).rows;
  const recent = (await q(`SELECT s.signed_at, COALESCE(o.full_name, s.name_given) AS name, t.title AS talk, d.title AS doc
      FROM signoffs s LEFT JOIN operatives o ON o.id = s.operative_id LEFT JOIN talks t ON t.id = s.talk_id LEFT JOIN documents d ON d.id = s.document_id
      ORDER BY s.signed_at DESC LIMIT 8`)).rows;
  let policies = null;
  try { const c = await require('../lib/policies').current(); if (c) policies = { version: c.version, signed_version: c.signed ? c.version : (c.last ? c.last.version : null), signed_by: c.signed ? c.signed.signed_name : (c.last ? c.last.signed_name : null), signed_at: c.signed ? c.signed.signed_at : (c.last ? c.last.signed_at : null), needs_signature: c.needs_signature }; } catch { /* module not deployed */ }
  res.json({ policies, company: client.company, short: client.short || client.company, portal: client.portal, colour: client.colour, counts, talks, tickets, recent, at: new Date().toISOString() });
});

module.exports = r;
