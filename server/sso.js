// Login SSO con Keycloak — Parte B dell'integrazione Nexus (docs/INTEGRAZIONE_NEXUS.md, sez. 4).
// Flusso OIDC Authorization Code + PKCE tramite openid-client (libreria consolidata,
// come impone la specifica: niente gestione artigianale dei token). La libreria
// verifica firma RS256 con le chiavi JWKS (tenute in cache), scadenza, issuer,
// state e nonce; qui sopra aggiungiamo il controllo esplicito su azp (sez. 4.2).
//
// Regola di autorizzazione (sez. 4.4 + correzione Facchetti 17/11/2026):
//   entra chi ha role 'user', 'teacher' o 'redazione' E la cui organizzazione ha
//   almeno una licenza valida oggi. 'admin' è un ruolo DIVERSO dei sistemi
//   Carraro Lab e NON va autorizzato.
//   27/11/2026: su richiesta di Facchetti il controllo LICENZA è sospeso
//   (vedi il blocco NEXUS_CONTROLLO_LICENZE nel callback); i ruoli restano.
//
// Regole fisse (sez. 2): mai creare/modificare utenti su Keycloak; mai salvare
// access/refresh token; l'id_token resta solo in un cookie httpOnly perché serve
// come id_token_hint al logout (sez. 4.6) — nel nostro archivio non si salva.
const crypto = require('crypto');
const jwt = require('jsonwebtoken');
const { Issuer, generators } = require('openid-client');
const store = require('./store');
const nexus = require('./nexus');

const RUOLI_AUTORIZZATI = ['user', 'teacher', 'redazione'];

// Secret per i cookie di sessione SSO: derivato come in auth.js ma con un prefisso
// DIVERSO, così un cookie di sessione SSO non può mai spacciarsi per il cookie
// della porta di servizio redazione (e viceversa).
const SSO_SECRET = (process.env.JWT_SECRET || process.env.EDITOR_PASSWORD)
  ? crypto.createHash('sha256').update('sct-sso-v1:' + (process.env.JWT_SECRET || process.env.EDITOR_PASSWORD)).digest('hex')
  : crypto.randomBytes(32).toString('hex');

const COOKIE_SESSIONE = 'sso';        // sessione dell'utente (JWT nostro, 8 ore)
const COOKIE_IDT = 'sso_idt';         // id_token Keycloak, solo per il logout
const COOKIE_LOGIN = 'sso_login';     // state+verifier+nonce durante il giro di login (10 min)

// Il sub di Keycloak diventa una chiave del bucket: stesso set ristretto di nexus.js.
const SUB_RE = /^[A-Za-z0-9._:-]{1,80}$/;
const USER_KEY = sub => `_nexus/users/${sub}.json`;

function config() {
  const c = {
    issuer: process.env.KEYCLOAK_ISSUER,
    clientId: process.env.KEYCLOAK_CLIENT_ID,
    clientSecret: process.env.KEYCLOAK_CLIENT_SECRET,
    redirectUri: process.env.KEYCLOAK_REDIRECT_URI,
    postLogout: process.env.KEYCLOAK_POST_LOGOUT_REDIRECT_URI,
  };
  return (c.issuer && c.clientId && c.clientSecret && c.redirectUri) ? c : null;
}

// Discovery + client OIDC, creati una volta sola e tenuti in cache (anche le chiavi
// JWKS restano in cache dentro la libreria). Se la discovery fallisce si ritenta
// alla richiesta successiva.
let _clientPromise = null;
function getClient() {
  if (_clientPromise) return _clientPromise;
  const c = config();
  _clientPromise = Issuer.discover(c.issuer).then(iss => new iss.Client({
    client_id: c.clientId,
    client_secret: c.clientSecret,
    redirect_uris: [c.redirectUri],
    response_types: ['code'],
  }));
  _clientPromise.catch(() => { _clientPromise = null; });
  return _clientPromise;
}

const httpsAttivo = req => req.secure || req.headers['x-forwarded-proto'] === 'https';
function setCookie(req, res, nome, valore, maxAgeMs) {
  res.cookie(nome, valore, { httpOnly: true, sameSite: 'lax', secure: httpsAttivo(req), maxAge: maxAgeMs });
}
const negato = (res, motivo, perche, dettaglio) => res.redirect('/accesso-negato.html'
  + (motivo ? '?m=' + motivo : '') + (perche ? (motivo ? '&' : '?') + 'perche=' + perche : '')
  + (dettaglio ? '&dettaglio=' + encodeURIComponent(dettaglio) : ''));

// ── Dove cercare ruolo e organizzazione (27/11/2026) ────────────────────────
// La specifica prevede i claim piatti `role` e `organization_code` nell'id_token,
// ma nei Keycloak reali i ruoli stanno spesso in realm_access.roles o
// resource_access.<client>.roles, e certi claim SOLO nell'access token.
// L'access token arriva a noi direttamente dal token endpoint via TLS nello
// scambio del code, quindi leggerne il payload senza riverificare la firma è
// sicuro (non lo accettiamo da terzi).
function payloadToken(grezzo) {
  try { return JSON.parse(Buffer.from(String(grezzo).split('.')[1], 'base64url').toString('utf8')); }
  catch { return null; }
}
function estraiRuolo(fonti) {
  // i gruppi arrivano come "/redazione" (via la barra); maiuscole ignorate
  const inElenco = l => (Array.isArray(l)
    ? l.map(v => String(v).replace(/^\//, '').toLowerCase()).find(r => RUOLI_AUTORIZZATI.includes(r)) : undefined);
  for (const f of fonti) {
    if (!f) continue;
    if (RUOLI_AUTORIZZATI.includes(String(f.role || '').toLowerCase())) return String(f.role).toLowerCase();
    let trovato = inElenco(f.role) || inElenco(f.roles)
      || inElenco(f.realm_access && f.realm_access.roles) || inElenco(f.groups);
    if (!trovato && f.resource_access && typeof f.resource_access === 'object') {
      // "È letteralmente lo stesso utente, vale in tutti i sistemi" (Facchetti,
      // 27/11): i ruoli possono stare sotto il client di un'ALTRA piattaforma
      // (XR Edulab, Immersive Academia...) → si guardano tutti i client.
      for (const voce of Object.values(f.resource_access)) {
        trovato = inElenco(voce && voce.roles);
        if (trovato) break;
      }
    }
    if (trovato) return trovato;
  }
  return '';
}

// ── GET /api/sso/login — spedisce l'utente alla pagina di login Keycloak ────
async function login(req, res) {
  try {
    const c = config();
    if (!c) return res.status(503).json({ error: 'Login SSO non configurato' });
    const client = await getClient();
    const verifier = generators.codeVerifier();
    const state = generators.state();
    const nonce = generators.nonce();
    // I tre valori devono sopravvivere al viaggio verso Keycloak e ritorno:
    // cookie firmato a vita breve, il callback li riusa e li butta.
    setCookie(req, res, COOKIE_LOGIN, jwt.sign({ v: verifier, s: state, n: nonce }, SSO_SECRET, { expiresIn: '10m' }), 10 * 60 * 1000);
    res.redirect(client.authorizationUrl({
      scope: 'openid profile email',
      code_challenge: generators.codeChallenge(verifier),
      code_challenge_method: 'S256',
      state, nonce,
    }));
  } catch (e) {
    console.error('sso/login:', e.message);
    negato(res, 'riprova');
  }
}

// ── GET /api/sso/callback — ritorno da Keycloak: verifica, autorizza, registra ──
async function callback(req, res) {
  const c = config();
  if (!c) return res.status(503).json({ error: 'Login SSO non configurato' });
  let claims, tokenSet, client;
  try {
    const cookies = parseCookies(req);
    const tmp = jwt.verify(cookies[COOKIE_LOGIN] || '', SSO_SECRET); // scaduto/assente → ricominciare
    client = await getClient();
    tokenSet = await client.callback(c.redirectUri, client.callbackParams(req), {
      code_verifier: tmp.v, state: tmp.s, nonce: tmp.n,
    });
    claims = tokenSet.claims();
  } catch (e) {
    console.error('sso/callback (token):', e.message);
    res.clearCookie(COOKIE_LOGIN);
    return negato(res, 'riprova');
  }
  res.clearCookie(COOKIE_LOGIN);

  try {
    // Controllo esplicito dell'azp richiesto dalla specifica (sez. 4.2).
    if (claims.azp !== c.clientId) {
      console.warn('sso: azp inatteso', claims.azp);
      return negato(res, 'riprova');
    }
    // Regola di autorizzazione (sez. 4.4): ruolo ammesso E licenza valida oggi.
    // In caso negativo: niente upsert, nessuna cancellazione di record esistenti.
    const pat = payloadToken(tokenSet.access_token);   // claims anche dall'access token
    // La specifica (sez. 4.3) dice "nei claim dell'ID token O nella risposta di
    // userinfo": si interroga anche la userinfo (i mapper di Keycloak possono
    // mettere i dati extra solo lì). Se l'endpoint manca o fallisce, si
    // prosegue con quello che c'è nei token.
    let infoUtente = null;
    try { infoUtente = await client.userinfo(tokenSet); }
    catch (e) { console.warn('sso: userinfo non disponibile:', e.message); }
    const ruolo = estraiRuolo([claims, pat, infoUtente]);
    const sub = String(claims.sub || '');
    if (!ruolo || !SUB_RE.test(sub)) {
      const nomi = t => (t ? Object.keys(t).join('.') : 'opaco');
      // Quali ruoli ci sono davvero nei contenitori standard (nomi di ruolo:
      // non sono dati sensibili; mai altri valori).
      const ruoliVisti = t => {
        if (!t) return '';
        const pezzi = [];
        if (t.realm_access && Array.isArray(t.realm_access.roles)) pezzi.push('realm=' + t.realm_access.roles.join('+'));
        if (t.resource_access && typeof t.resource_access === 'object')
          for (const [cl, v] of Object.entries(t.resource_access)) pezzi.push(cl + '=' + ((v && v.roles) || []).join('+'));
        if (Array.isArray(t.groups)) pezzi.push('groups=' + t.groups.join('+'));
        return pezzi.join(';');
      };
      console.warn('sso: accesso negato (ruolo)', claims.preferred_username,
        '| claims id_token:', nomi(claims), '| claims access_token:', nomi(pat),
        '| claims userinfo:', infoUtente ? nomi(infoUtente) : 'assente',
        '| ruoli visti:', ruoliVisti(pat) || ruoliVisti(infoUtente) || ruoliVisti(claims) || '(nessuno)');
      // ⚠️ DIAGNOSTICA TEMPORANEA per il collaudo del 27/11: nell'URL della
      // pagina di rifiuto finiscono i NOMI dei campi di token e userinfo e i
      // NOMI dei ruoli trovati (mai altri valori). Da togliere a collaudo chiuso.
      return negato(res, 'non-abilitato', 'ruolo',
        ('ruoli:' + (ruoliVisti(pat) || ruoliVisti(infoUtente) || ruoliVisti(claims) || 'nessuno')
          + '|ui:' + (infoUtente ? nomi(infoUtente) : 'assente')
          + '|id:' + nomi(claims) + '|at:' + nomi(pat)).slice(0, 900));
    }
    const organizzazione = claims.organization_code || (pat && pat.organization_code)
      || (infoUtente && infoUtente.organization_code) || undefined;
    // ⚠️ APERTURA TEMPORANEA (richiesta di F. Facchetti via mail, 27/11/2026):
    // Nexus non riesce ancora a inviarci le organizzazioni, quindi il controllo
    // della licenza è SOSPESO e entra qualunque organizzazione. Il controllo dei
    // RUOLI qui sopra resta attivo (user/teacher/redazione, mai admin).
    // Per riattivare la verifica: NEXUS_CONTROLLO_LICENZE=1 nell'ambiente.
    if (process.env.NEXUS_CONTROLLO_LICENZE === '1') {
      const org = await nexus.getOrganizzazione(organizzazione);
      if (!org || !nexus.haLicenzaValida(org)) {
        console.warn('sso: accesso negato (licenza)', claims.preferred_username, organizzazione);
        return negato(res, 'non-abilitato', 'licenza');
      }
    } else {
      console.log('sso: controllo licenza sospeso (apertura temporanea), org:',
        organizzazione || '(nessuna)');
    }

    // Upsert dell'utente per sub (sez. 4.5): ruolo e organizzazione si aggiornano
    // a ogni login perché possono cambiare lato Carraro Lab.
    const adesso = new Date().toISOString();
    const buf = await store.getAssetBuffer(USER_KEY(sub));
    const prima = buf ? JSON.parse(buf.toString('utf8')) : null;
    await store.putAsset(USER_KEY(sub), Buffer.from(JSON.stringify({
      keycloak_id: sub,
      username: claims.preferred_username || null,
      email: claims.email || null,
      first_name: claims.given_name || null,
      last_name: claims.family_name || null,
      role: ruolo,
      organization_code: organizzazione,
      first_login_at: (prima && prima.first_login_at) || adesso,
      last_login_at: adesso,
    }, null, 2)), 'application/json');

    // Sessione nostra: JWT firmato in cookie httpOnly (8 ore). Niente access/refresh
    // token da nessuna parte; l'id_token va in un cookie a parte per il logout.
    setCookie(req, res, COOKIE_SESSIONE, jwt.sign({
      sub, username: claims.preferred_username, role: ruolo, organization_code: organizzazione,
    }, SSO_SECRET, { expiresIn: '8h' }), 8 * 3600 * 1000);
    if (tokenSet.id_token) setCookie(req, res, COOKIE_IDT, tokenSet.id_token, 8 * 3600 * 1000);
    res.redirect('/');
  } catch (e) {
    console.error('sso/callback:', e);
    negato(res, 'riprova');
  }
}

// ── GET /api/sso/logout — chiude la sessione locale E quella Keycloak (sez. 4.6) ──
async function logout(req, res) {
  const cookies = parseCookies(req);
  const idToken = cookies[COOKIE_IDT];
  res.clearCookie(COOKIE_SESSIONE);
  res.clearCookie(COOKIE_IDT);
  try {
    const c = config();
    if (c && idToken) {
      const client = await getClient();
      return res.redirect(client.endSessionUrl({
        id_token_hint: idToken,
        post_logout_redirect_uri: c.postLogout || undefined,
      }));
    }
  } catch (e) { console.error('sso/logout:', e.message); }
  res.redirect('/');
}

// ── Sessione corrente (per il frontend e, in futuro, per proteggere le rotte) ──
function sessione(req) {
  try {
    const t = parseCookies(req)[COOKIE_SESSIONE];
    return t ? jwt.verify(t, SSO_SECRET) : null;
  } catch { return null; }
}
function me(req, res) {
  const s = sessione(req);
  if (!s) return res.json({ authed: false });
  res.json({ authed: true, username: s.username, role: s.role, organization_code: s.organization_code });
}

function parseCookies(req) {
  const out = {};
  for (const part of String(req.headers.cookie || '').split(';')) {
    const s = part.trim(); if (!s) continue;
    const i = s.indexOf('=');
    out[s.slice(0, i)] = decodeURIComponent(s.slice(i + 1));
  }
  return out;
}

module.exports = { login, callback, logout, me, sessione };
