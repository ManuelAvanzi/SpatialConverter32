// Auth minimale: una password "redazione" (env EDITOR_PASSWORD) → cookie JWT.
const jwt = require('jsonwebtoken');
const crypto = require('crypto');

// Secret STABILE: JWT_SECRET se impostato; altrimenti derivato dalla password di
// redazione — stabile tra i deploy. Prima era random per-avvio: OGNI deploy invalidava
// i cookie di chi stava lavorando e upload/salvataggi fallivano con 401 a metà sessione
// (immagini "salvate" solo sul browser). Random solo se manca anche la password.
const SECRET = process.env.JWT_SECRET
  || (process.env.EDITOR_PASSWORD
    ? crypto.createHash('sha256').update('sct-jwt-v1:' + process.env.EDITOR_PASSWORD).digest('hex')
    : crypto.randomBytes(32).toString('hex'));
const COOKIE = 'sct';

function makeToken() { return jwt.sign({ role: 'redazione' }, SECRET, { expiresIn: '7d' }); }
// Senza EDITOR_PASSWORD impostata, il login è DISABILITATO (default sicuro)
function checkPassword(pw) {
  const expected = process.env.EDITOR_PASSWORD;
  return !!expected && typeof pw === 'string' && pw.length > 0 && pw === expected;
}

function parseCookies(req) {
  const h = req.headers.cookie || '';
  const out = {};
  for (const part of h.split(';')) {
    const s = part.trim(); if (!s) continue;
    const i = s.indexOf('=');
    out[s.slice(0, i)] = decodeURIComponent(s.slice(i + 1));
  }
  return out;
}

function isAuthed(req) {
  try {
    const t = parseCookies(req)[COOKIE];
    if (!t) return false;
    jwt.verify(t, SECRET);
    return true;
  } catch { return false; }
}

function requireAuth(req, res, next) {
  if (isAuthed(req)) return next();
  res.status(401).json({ error: 'Non autorizzato' });
}

module.exports = { makeToken, checkPassword, isAuthed, requireAuth, COOKIE };
