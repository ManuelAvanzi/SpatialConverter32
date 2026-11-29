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

// L'ACCOUNT PERSONALE apre il pannello (30/11/2026): chi è entrato con Keycloak
// e ha il ruolo `redazione` vale come chi ha digitato la password comune.
// SPENTO di default, perché il ruolo si cerca in tutti i client di Keycloak
// (anche quelli delle altre piattaforme Carraro Lab): prima di accenderlo va
// deciso con loro CHI ha quel ruolo.
//   REDAZIONE_CON_ACCOUNT=1          accende
//   REDAZIONE_ACCOUNT_AMMESSI=a,b,c  (facoltativo) solo questi nomi utente
// Le variabili si leggono a ogni richiesta: i collaudi le cambiano al volo.
function accountRedazione(req) {
  if (process.env.REDAZIONE_CON_ACCOUNT !== '1') return false;
  try {
    const s = require('./sso').sessione(req);
    if (!s || s.role !== 'redazione') return false;
    const ammessi = (process.env.REDAZIONE_ACCOUNT_AMMESSI || '').split(',')
      .map(v => v.trim().toLowerCase()).filter(Boolean);
    return !ammessi.length || ammessi.includes(String(s.username || '').toLowerCase());
  } catch { return false; }
}

function isAuthed(req) {
  try {
    const t = parseCookies(req)[COOKIE];
    if (t) { jwt.verify(t, SECRET); return true; }
  } catch { /* cookie della password comune non valido: si guarda l'account */ }
  return accountRedazione(req);
}

function requireAuth(req, res, next) {
  if (isAuthed(req)) return next();
  res.status(401).json({ error: 'Non autorizzato' });
}

module.exports = { makeToken, checkPassword, isAuthed, requireAuth, COOKIE };
