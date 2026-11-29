// SpatialConverter — server (Railway): viewer statico + API piattaforma
// (login redazione, progetti su R2, config asset).
require('dotenv').config();
const express = require('express');
const path = require('path');
const fs = require('fs');
const multer = require('multer');
const archiver = require('archiver');
const { blenderFriendlyGlb } = require('./glbtools');
const { makeToken, checkPassword, isAuthed, requireAuth, COOKIE } = require('./auth');
const store = require('./store');
const nexus = require('./nexus');
const sso = require('./sso');

const app = express();
const VIEWER_DIR = path.join(__dirname, '..', 'viewer');
app.use(express.json({ limit: '8mb' }));
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 200 * 1024 * 1024 } });

// ── Limitatore per gli OSPITI (scritture senza login sui progetti guestEdit) ──
// In memoria, per IP: minimo 1200 ms tra le scritture e tetto orario. La redazione
// loggata non passa di qui.
const _guestHits = new Map();
function guestRateLimited(req, maxPerHour) {
  const ip = String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || '?').split(',')[0].trim();
  const now = Date.now();
  let h = _guestHits.get(ip);
  if (!h || now - h.windowStart > 3600000) { h = { windowStart: now, count: 0, last: 0 }; _guestHits.set(ip, h); }
  if (now - h.last < 1200) return true;
  if (h.count >= maxPerHour) return true;
  h.last = now; h.count++;
  if (_guestHits.size > 5000) _guestHits.clear();   // fusibile: mai crescere senza limite
  return false;
}

// ── Bonifica degli oggetti del + inviati da OSPITI ──────────────────────────
// Whitelist di campi e tipi, tetti sulle stringhe, e link solo http(s): un record
// ostile non deve poter iniettare ne' script ne' url strani nel progetto.
const GUEST_UO_TYPES = new Set(['model', 'image', 'note', 'bg360', 'youtube', 'mp4', 'pdf', 'wiki', 'portal', 'shape', 'light', 'empty', 'audio']);
function sanitizeGuestUo(list) {
  const okStr = (v, max) => typeof v === 'string' && v.length <= max;
  const okVec = v => Array.isArray(v) && v.length <= 3 && v.every(n => typeof n === 'number' && isFinite(n));
  const okSrc = v => okStr(v, 500000) && (/^\/api\/asset\//.test(v) || /^idb:/.test(v) || /^data:image\//.test(v) || /^https?:\/\//i.test(v));
  const out = [];
  for (const o of list) {
    if (!o || typeof o !== 'object' || !GUEST_UO_TYPES.has(o.type)) continue;
    const c = { type: o.type };
    if (o.id != null) c.id = String(o.id).slice(0, 80);
    if (okStr(o.name, 300)) c.name = o.name;
    if (o.src != null) { if (!okSrc(String(o.src))) continue; c.src = String(o.src); }
    if (o.pv === 2) c.pv = 2;
    if (o.wp) c.wp = 1;
    if (o.hidden) c.hidden = true;
    // il lucchetto lo mette SOLO la redazione: un ospite non blocca (ne' sblocca) niente
    if (okVec(o.pos)) c.pos = o.pos; if (okVec(o.rot)) c.rot = o.rot; if (okVec(o.scale)) c.scale = o.scale;
    if (o.extra && typeof o.extra === 'object' && !Array.isArray(o.extra)) {
      const e = {};
      for (const [k, v] of Object.entries(o.extra)) {
        if (typeof k !== 'string' || k.length > 40) continue;
        if (typeof v === 'string') { if (v.length > 500000) continue; e[k] = v; }
        else if (typeof v === 'number' && isFinite(v)) e[k] = v;
        else if (typeof v === 'boolean' || v === null) e[k] = v;
      }
      if (e.url != null && !/^https?:\/\//i.test(String(e.url))) delete e.url;
      if (o.type === 'wiki' && e.url != null && !/^https:\/\/[a-z-]+(\.m)?\.wikipedia\.org\//i.test(String(e.url))) delete e.url;
      if (e.videoId != null && !/^[\w-]{5,20}$/.test(String(e.videoId))) delete e.videoId;
      if (e.img != null && !okSrc(String(e.img))) delete e.img;
      c.extra = e;
    }
    out.push(c);
  }
  return out;
}

// ─── Config viewer: base-URL asset (R2 in prod, vuoto in locale) ─────────────
app.get('/api/config', (req, res) => {
  res.set('Cache-Control', 'no-store');
  res.json({
    assetBase: process.env.ASSET_BASE || '',
    r2Base: (process.env.R2_PUBLIC_URL || '').replace(/\/+$/, ''),  // legacy R2; vuoto su S3
    projectsEnabled: store.available(),
  });
});

// ─── Serving asset privati: redirect 302 a presigned URL S3 ──────────────────
// Il viewer chiede /api/asset/<key> → rispondiamo con redirect all'URL firmato.
// Il bucket resta privato; l'EC2 NON fa da proxy dei byte (firma e reindirizza).
// In fase 2 qui si aggancerà il check JWT per legare l'accesso al login.
app.get('/api/asset/*', async (req, res) => {
  try {
    const key = req.params[0];
    if (!key) return res.status(400).send('key mancante');
    // I documenti dell'integrazione Nexus (organizzazioni, licenze, utenti) vivono
    // nello stesso bucket ma sono dati riservati, non asset da servire.
    if (key.startsWith('_nexus/')) return res.status(404).send('Not found');
    const url = await store.getSignedAssetUrl(key);
    if (!url) return res.status(503).send('Storage non configurato');
    res.set('Cache-Control', 'no-store');   // l'URL firmato scade: non cacheare il redirect
    res.redirect(302, url);
  } catch (e) { res.status(500).send(e.message); }
});

// ─── Auth redazione ──────────────────────────────────────────────────────────
app.post('/api/login', (req, res) => {
  if (!checkPassword(req.body && req.body.password)) return res.status(401).json({ error: 'Password errata' });
  res.cookie(COOKIE, makeToken(), { httpOnly: true, sameSite: 'lax', maxAge: 7 * 24 * 3600 * 1000 });
  res.json({ ok: true });
});
app.post('/api/logout', (req, res) => { res.clearCookie(COOKIE); res.json({ ok: true }); });
app.get('/api/me', (req, res) => res.json({ authed: isAuthed(req) }));

// ─── Integrazione Nexus (attivazione licenze organizzazioni) ────────────────
// Autenticata dal solo header X-Nexus-Key: vedi docs/INTEGRAZIONE_NEXUS.md.
app.post('/api/nexus/organizations', nexus.riceviOrganizzazione);

// ─── Login SSO Keycloak (Parte B integrazione Nexus) ────────────────────────
// Rotte inerti (503) finché le variabili KEYCLOAK_* non sono configurate in env.
app.get('/api/sso/login', sso.login);
app.get('/api/sso/callback', sso.callback);
app.get('/api/sso/logout', sso.logout);
app.get('/api/sso/me', sso.me);

// ─── Progetti ────────────────────────────────────────────────────────────────
app.get('/api/projects', requireAuth, async (req, res) => {
  try { res.json(await store.listProjects()); }
  catch (e) { res.status(500).json({ error: e.message }); }
});
app.post('/api/projects', requireAuth, async (req, res) => {
  const name = (req.body && req.body.name || '').trim();
  if (!name) return res.status(400).json({ error: 'Nome richiesto' });
  try { res.status(201).json(await store.createProject(name, { assetPrefix: req.body.assetPrefix, tags: req.body.tags })); }
  catch (e) { res.status(500).json({ error: e.message }); }
});
app.get('/api/projects/:slug', async (req, res) => {
  try {
    const p = await store.getProject(req.params.slug);
    if (!p) return res.status(404).json({ error: 'Progetto non trovato' });
    if (p.status !== 'published' && !isAuthed(req)) {
      // "In costruzione": al visitatore i soli dati per la pagina di cortesia (mai la scena)
      if (p.status === 'construction') return res.status(403).json({
        construction: true, name: p.name, cover: p.cover || '',
        partnerLogo: (p.sceneConfig && p.sceneConfig.settings && p.sceneConfig.settings.partnerLogo) || '',
      });
      return res.status(403).json({ error: 'Bozza riservata' });
    }
    res.json(p);
  } catch (e) { res.status(500).json({ error: e.message }); }
});
app.put('/api/projects/:slug', requireAuth, async (req, res) => {
  try {
    const p = await store.saveProject(req.params.slug, req.body || {});
    if (!p) return res.status(404).json({ error: 'Progetto non trovato' });
    res.json(p);
  } catch (e) { res.status(500).json({ error: e.message }); }
});
// ─── Oggetti del + ("Permetti a utenti ospiti di modificare") ────────────────
// SOLO sceneConfig.userObjects: un ospite non puo' toccare quest, modelli o impostazioni.
// La storia delle versioni viene scritta anche qui: un ospite maldestro si annulla col restore.
app.put('/api/projects/:slug/user-objects', async (req, res) => {
  try {
    const proj = await store.getProject(req.params.slug);
    if (!proj) return res.status(404).json({ error: 'Progetto non trovato' });
    if (!isAuthed(req) && !proj.guestEdit) return res.status(401).json({ error: 'Non autorizzato' });
    let list = req.body && req.body.userObjects;
    if (!Array.isArray(list)) return res.status(400).json({ error: 'userObjects mancante' });
    if (list.length > 400) return res.status(400).json({ error: 'Troppi oggetti (max 400)' });
    if (JSON.stringify(list).length > 3000000) return res.status(413).json({ error: 'Lista troppo grande' });
    if (!isAuthed(req)) {
      if (guestRateLimited(req, 90)) return res.status(429).json({ error: 'Troppe richieste: riprova tra qualche secondo' });
      list = sanitizeGuestUo(list);
      // gli oggetti BLOCCATI dalla redazione sono intoccabili dagli ospiti: qualunque
      // cosa arrivi, la versione bloccata originale viene rimessa al suo posto
      const cur = (proj.sceneConfig && proj.sceneConfig.userObjects) || [];
      const lockedOrig = cur.filter(o => o && o.locked);
      const lockedIds = new Set(lockedOrig.map(o => String(o.id)));
      list = [...list.filter(o => !lockedIds.has(String(o.id))), ...lockedOrig];
    } else if (list.some(o => !o || typeof o !== 'object' || typeof o.type !== 'string')) {
      return res.status(400).json({ error: 'Formato non valido' });
    }
    const p = await store.saveUserObjectsOnly(req.params.slug, list);
    res.json({ ok: true, updatedAt: p.updatedAt });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ─── Storia delle versioni (copia automatica prima di ogni salvataggio) ──────
app.get('/api/projects/:slug/history', requireAuth, async (req, res) => {
  try {
    const list = await store.listHistory(req.params.slug);
    // riassunto leggibile: quanti oggetti/infopoint aveva ogni versione
    const out = [];
    for (const h of list.slice(0, 30)) {
      const v = await store.getHistoryVersion(req.params.slug, h.ts);
      const sc = (v && v.sceneConfig) || {};
      out.push({ ts: h.ts, savedAt: v && v.updatedAt, userObjects: (sc.userObjects || []).length, infopoints: (sc.infopoints || []).length, quizzes: (sc.quizzes || []).length });
    }
    res.json(out);
  } catch (e) { res.status(500).json({ error: e.message }); }
});
app.get('/api/projects/:slug/history/:ts', requireAuth, async (req, res) => {
  try { const v = await store.getHistoryVersion(req.params.slug, req.params.ts); if (!v) return res.status(404).json({ error: 'Versione non trovata' }); res.json(v); }
  catch (e) { res.status(500).json({ error: e.message }); }
});
app.post('/api/projects/:slug/restore/:ts', requireAuth, async (req, res) => {
  try { const p = await store.restoreHistoryVersion(req.params.slug, req.params.ts); if (!p) return res.status(404).json({ error: 'Versione non trovata' }); res.json(p); }
  catch (e) { res.status(500).json({ error: e.message }); }
});
app.delete('/api/projects/:slug', requireAuth, async (req, res) => {
  try { await store.deleteProject(req.params.slug); res.json({ ok: true }); }
  catch (e) { res.status(500).json({ error: e.message }); }
});

// ─── Duplica progetto ────────────────────────────────────────────────────────
app.post('/api/projects/:slug/duplicate', requireAuth, async (req, res) => {
  try {
    const b = req.body || {};   // la dashboard passa il NUOVO nome (→ slug), tag, descrizione e le opzioni di copia
    const copy = await store.duplicateProject(req.params.slug, { name: b.name, tags: b.tags, description: b.description,
      mode: b.mode === 'scene' ? 'scene' : 'full',   // 'scene' = solo scena fisica (senza contenuti/interazioni)
      linked: !!b.linked });                          // true = scena fisica condivisa con l'originale
    if (!copy) return res.status(404).json({ error: 'Progetto non trovato' });
    res.status(201).json(copy);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ─── Download: bundle ZIP giocabile in locale ────────────────────────────────
app.get('/api/projects/:slug/download', requireAuth, async (req, res) => {
  try {
    const slug = req.params.slug;
    const proj = await store.getProject(slug);
    if (!proj) return res.status(404).send('Progetto non trovato');

    res.setHeader('Content-Type', 'application/zip');
    res.setHeader('Content-Disposition', `attachment; filename="${slug}.zip"`);
    const zip = archiver('zip', { zlib: { level: 6 } });
    zip.on('error', err => { console.error('zip error', err); try { res.status(500).end(); } catch {} });
    zip.pipe(res);

    // Engine + config del progetto + README
    zip.file(path.join(VIEWER_DIR, 'index.html'), { name: 'index.html' });
    zip.append(JSON.stringify(proj.sceneConfig || { version: 1 }, null, 2), { name: 'scene-config.json' });
    zip.append(README(slug, proj.name), { name: 'LEGGIMI.txt' });

    // Asset del progetto da R2 → cartella models/
    const prefix = proj.assetPrefix || slug;
    const keys = (await store.listAssetFiles(`${prefix}/`)).filter(k => !k.endsWith('/'));
    for (const key of keys) {
      const rel = key.slice(prefix.length + 1);     // es. environment.glb, gltfModels/x.glb
      let buf = await store.getAssetBuffer(key);
      if (!buf) continue;
      // GLB con istanze GPU (ottimizzazione per il viewer): per il download si ESPANDONO,
      // sennò Blender & co. mostrano il modello spoglio con soli segnaposto vuoti
      if (/\.glb$/i.test(rel)) {
        try {
          const conv = await blenderFriendlyGlb(buf);
          if (conv) { buf = conv.buf; console.log(`download ${slug}: ${rel} — ${conv.espanse} istanze espanse`); }
        } catch (e) { console.warn(`download ${slug}: ${rel} non convertibile (${e.message}) — incluso com'è`); }
      }
      zip.append(buf, { name: 'models/' + rel });
    }

    // File statici del 32 (manifest, scene.json, Audio, copertina)
    if (proj.assetPrefix === 'spatial32') {
      for (const f of ['manifest.json', 'scene.json']) {
        const p = path.join(VIEWER_DIR, f);
        if (fs.existsSync(p)) zip.file(p, { name: f });
      }
      for (const d of ['Audio', 'copertina']) {
        const p = path.join(VIEWER_DIR, d);
        if (fs.existsSync(p)) zip.directory(p, d);
      }
    }
    zip.finalize();
  } catch (e) { console.error(e); try { res.status(500).send(e.message); } catch {} }
});

function README(slug, name) {
  return [
    `${name} — esperienza SpatialConverter (bundle locale)`,
    ``,
    `Contenuto: index.html (engine) + scene-config.json + models/ (+ Audio/copertina per il 32).`,
    `I modelli .glb sono pronti per Blender e gli altri software 3D: le istanze ottimizzate`,
    `per il web (container, alberi ripetuti...) sono gia' espanse in oggetti veri.`,
    ``,
    `COME APRIRLO:`,
    `Serve un piccolo server web statico (aprire index.html da doppio click NON basta).`,
    `Esempi dalla cartella del progetto:`,
    `  - Node:   npx serve .`,
    `  - Python: python -m http.server 8000`,
    `Poi apri l'indirizzo mostrato (es. http://localhost:8000).`,
    ``,
    `VR: funziona se servito da https:// (o http://localhost). Da file:// la VR non parte.`,
    `Nota: three.js è caricato da CDN → per l'uso serve connessione internet.`,
  ].join('\n');
}

// ─── Vetrina e Aggiornamenti (dati di piattaforma sotto _platform/) ──────────
// Stesso posto del token Sketchfab: piccoli JSON nel bucket, niente DB.
async function platformJson(nome, fallback) {
  try {
    const buf = await store.getAssetBuffer('_platform/' + nome);
    return buf ? JSON.parse(buf.toString('utf8')) : fallback;
  } catch { return fallback; }
}

// VETRINA: gli slug scelti dalla redazione per il carosello della home scuola,
// in ordine. Lettura pubblica (la home la mostra agli utenti loggati via SSO),
// ma espone SOLO i campi da vetrina — mai la scena.
const VETRINA_MAX = 8;
app.get('/api/vetrina', async (req, res) => {
  try {
    const slugs = await platformJson('vetrina.json', []);
    const out = [];
    for (const slug of (Array.isArray(slugs) ? slugs : []).slice(0, VETRINA_MAX)) {
      const p = await store.getProject(slug);
      if (p) out.push({ slug: p.slug, name: p.name, cover: p.cover || '',
        description: p.description || '', tags: Array.isArray(p.tags) ? p.tags : [], status: p.status });
    }
    res.set('Cache-Control', 'no-store');
    res.json(out);
  } catch (e) { res.status(500).json({ error: e.message }); }
});
app.put('/api/vetrina', requireAuth, async (req, res) => {
  try {
    let slugs = req.body && req.body.slugs;
    if (!Array.isArray(slugs) || slugs.some(s => typeof s !== 'string')) {
      return res.status(400).json({ error: 'slugs mancanti' });
    }
    slugs = [...new Set(slugs.map(s => s.slice(0, 80)))].slice(0, VETRINA_MAX);
    await store.putAsset('_platform/vetrina.json', Buffer.from(JSON.stringify(slugs)), 'application/json');
    res.json({ ok: true, slugs });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// DISPONIBILI: la fila "Disponibili per la vostra scuola" della home. La
// vetrina ha otto posti e basta; qui la redazione spunta TUTTI gli altri
// titoli che una scuola può aprire. In lettura escono prima quelli in vetrina
// (nel loro ordine: ci sono sempre, senza spunta), poi gli altri spuntati.
// Stessi campi della vetrina, più `vetrina` (è nel carosello) ed `elenco`
// (ha la spunta): servono al pannello della redazione.
const DISPONIBILI_MAX = 300;
app.get('/api/disponibili', async (req, res) => {
  try {
    const lista = v => (Array.isArray(v) ? v.filter(s => typeof s === 'string') : []);
    const vet = lista(await platformJson('vetrina.json', [])).slice(0, VETRINA_MAX);
    const spuntati = lista(await platformJson('disponibili.json', [])).slice(0, DISPONIBILI_MAX);
    const slugs = [...new Set([...vet, ...spuntati])];
    const progetti = await Promise.all(slugs.map(s => store.getProject(s).catch(() => null)));
    const out = [];
    progetti.forEach((p, i) => {
      if (p) out.push({ slug: p.slug, name: p.name, cover: p.cover || '',
        description: p.description || '', tags: Array.isArray(p.tags) ? p.tags : [], status: p.status,
        vetrina: vet.includes(slugs[i]), elenco: spuntati.includes(slugs[i]) });
    });
    res.set('Cache-Control', 'no-store');
    res.json(out);
  } catch (e) { res.status(500).json({ error: e.message }); }
});
app.put('/api/disponibili', requireAuth, async (req, res) => {
  try {
    let slugs = req.body && req.body.slugs;
    if (!Array.isArray(slugs) || slugs.some(s => typeof s !== 'string')) {
      return res.status(400).json({ error: 'slugs mancanti' });
    }
    slugs = [...new Set(slugs.map(s => s.slice(0, 80)))].slice(0, DISPONIBILI_MAX);
    await store.putAsset('_platform/disponibili.json', Buffer.from(JSON.stringify(slugs)), 'application/json');
    res.json({ ok: true, slugs });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// AGGIORNAMENTI: il diario interno della redazione sulle novità della
// piattaforma (nuove funzioni dell'editor, cambi al portale...), NON i singoli
// laboratori. Solo redazione, anche in lettura.
app.get('/api/aggiornamenti', requireAuth, async (req, res) => {
  try {
    res.set('Cache-Control', 'no-store');
    const list = await platformJson('aggiornamenti.json', []);
    res.json(Array.isArray(list) ? list : []);
  } catch (e) { res.status(500).json({ error: e.message }); }
});
app.post('/api/aggiornamenti', requireAuth, async (req, res) => {
  try {
    const titolo = String((req.body && req.body.titolo) || '').trim().slice(0, 140);
    const testo = String((req.body && req.body.testo) || '').trim().slice(0, 4000);
    const autore = String((req.body && req.body.autore) || '').trim().slice(0, 60);
    if (!titolo) return res.status(400).json({ error: 'Titolo richiesto' });
    const list = await platformJson('aggiornamenti.json', []);
    const voce = { id: Date.now(), ts: new Date().toISOString(), autore, titolo, testo };
    const out = [voce, ...(Array.isArray(list) ? list : [])].slice(0, 200);
    await store.putAsset('_platform/aggiornamenti.json', Buffer.from(JSON.stringify(out)), 'application/json');
    res.status(201).json(voce);
  } catch (e) { res.status(500).json({ error: e.message }); }
});
app.delete('/api/aggiornamenti/:id', requireAuth, async (req, res) => {
  try {
    const list = await platformJson('aggiornamenti.json', []);
    const out = (Array.isArray(list) ? list : []).filter(v => String(v.id) !== String(req.params.id));
    await store.putAsset('_platform/aggiornamenti.json', Buffer.from(JSON.stringify(out)), 'application/json');
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ─── Sketchfab: ponte per API e archivi (il browser non può per CORS) ─────────
// Il menu ＋ cerca/scarica modelli Creative Commons passando da qui. Il token è
// UNICO per la piattaforma: lo imposta la redazione una volta (endpoint sotto),
// viene salvato nello store e usato lato server — gli utenti finali non devono
// registrarsi su Sketchfab. Host consentiti: solo sketchfab.com e i loro CDN.
let _skfToken;   // undefined = non ancora caricato; null = non configurato
async function skfToken() {
  if (_skfToken !== undefined) return _skfToken;
  if (process.env.SKETCHFAB_TOKEN) { _skfToken = process.env.SKETCHFAB_TOKEN; return _skfToken; }
  try {
    const buf = await store.getAssetBuffer('_platform/sketchfab.json');
    _skfToken = buf ? (JSON.parse(buf.toString('utf8')).token || null) : null;
  } catch { _skfToken = null; }
  return _skfToken;
}
// La redazione imposta (una volta) il token della piattaforma
app.post('/api/platform/sketchfab-token', requireAuth, async (req, res) => {
  try {
    const token = String((req.body && req.body.token) || '').trim();
    if (!token) return res.status(400).json({ error: 'Token mancante' });
    await store.putAsset('_platform/sketchfab.json', Buffer.from(JSON.stringify({ token })), 'application/json');
    _skfToken = token;
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});
// Stato pubblico: l'import è configurato? (non rivela mai il token)
app.get('/api/sketchfab/status', async (req, res) => {
  res.json({ configured: !!(await skfToken()) });
});
app.get('/api/sketchfab/proxy', async (req, res) => {
  try {
    let u; try { u = new URL(String(req.query.url || '')); } catch { return res.status(400).json({ error: 'URL non valida' }); }
    const okHost = /(^|\.)sketchfab\.com$/i.test(u.hostname) || /\.amazonaws\.com$/i.test(u.hostname) || /(^|\.)cloudfront\.net$/i.test(u.hostname);
    if (u.protocol !== 'https:' || !okHost) return res.status(400).json({ error: 'host non consentito' });
    const headers = {};
    if (u.hostname === 'api.sketchfab.com') {
      const tok = await skfToken();
      if (tok) headers.Authorization = 'Token ' + tok;
    }
    const r = await fetch(u, { headers });
    // 401/403 da Sketchfab = token piattaforma mancante o rifiutato: messaggio chiaro
    if ((r.status === 401 || r.status === 403) && u.hostname === 'api.sketchfab.com') {
      const tok = await skfToken();
      return res.status(502).json({ error: tok
        ? 'Sketchfab ha rifiutato il token della piattaforma: la redazione deve reimpostarlo'
        : 'Import non ancora attivo: la redazione deve impostare il token Sketchfab (menu Modello 3D in editor)' });
    }
    const len = +(r.headers.get('content-length') || 0);
    if (len > 150 * 1024 * 1024) return res.status(413).json({ error: 'file troppo grande (' + Math.round(len / 1048576) + ' MB)' });
    res.status(r.status);
    res.setHeader('Content-Type', r.headers.get('content-type') || 'application/octet-stream');
    res.send(Buffer.from(await r.arrayBuffer()));
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ─── Upload contenuti (modelli .glb) e copertina ─────────────────────────────
app.post('/api/projects/:slug/upload', requireAuth, upload.single('model'), async (req, res) => {
  try {
    const slug = req.params.slug;
    const proj = await store.getProject(slug);
    if (!proj) return res.status(404).json({ error: 'Progetto non trovato' });
    if (!req.file) return res.status(400).json({ error: 'Nessun file' });
    const safe = req.file.originalname.replace(/[^a-zA-Z0-9._() -]/g, '_');
    if (!/\.glb$/i.test(safe)) return res.status(400).json({ error: 'Solo .GLB unico: il .gltf multi-file caricato da solo dà una scena rotta' });
    const prefix = proj.assetPrefix || slug;   // usa il prefisso reale (non rompe il 32)
    const ct = /\.glb$/i.test(safe) ? 'model/gltf-binary' : 'model/gltf+json';
    // Stesso nome di un file già presente? NON si sovrascrive niente in automatico:
    // il nuovo entra come "nome (1).glb", "nome (2)"… — a sostituire decide l'utente.
    const existing = new Set((await store.listAssetFiles(`${prefix}/gltfModels/`)).map(k => k.split('/').pop()));
    let finalName = safe;
    if (existing.has(finalName)) {
      const base = safe.replace(/\.glb$/i, ''), ext = safe.slice(base.length);
      let i = 1;
      while (existing.has(`${base} (${i})${ext}`)) i++;
      finalName = `${base} (${i})${ext}`;
    }
    await store.putAsset(`${prefix}/gltfModels/${finalName}`, req.file.buffer, ct);
    // rigenera il manifest models.json del progetto
    const files = (await store.listAssetFiles(`${prefix}/gltfModels/`))
      .map(k => k.split('/').pop()).filter(n => /\.(glb|gltf)$/i.test(n)).sort();
    await store.putAsset(`${prefix}/gltfModels/models.json`, Buffer.from(JSON.stringify(files)), 'application/json');
    if (!proj.assetPrefix) await store.saveProject(slug, { assetPrefix: prefix });
    res.json({ ok: true, file: finalName, count: files.length });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Asset degli oggetti utente del menu + (immagini, PDF, MP4, 360°, GLB) — solo redazione
const ASSET_EXT = { '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.webp': 'image/webp',
  '.pdf': 'application/pdf', '.mp4': 'video/mp4', '.glb': 'model/gltf-binary',
  // audio: senza queste OGNI audio della redazione (oggetto Audio, audiopoint, registrazioni
  // microfono .webm) veniva rifiutato con 400 e restava per sempre solo sul browser di chi lo caricava
  '.mp3': 'audio/mpeg', '.ogg': 'audio/ogg', '.wav': 'audio/wav', '.m4a': 'audio/mp4', '.webm': 'audio/webm' };
app.post('/api/projects/:slug/asset', upload.single('file'), async (req, res) => {
  try {
    const slug = req.params.slug;
    const proj = await store.getProject(slug);
    if (!proj) return res.status(404).json({ error: 'Progetto non trovato' });
    // redazione sempre; ospiti solo se il progetto lo permette (spunta in dashboard)
    if (!isAuthed(req) && !proj.guestEdit) return res.status(401).json({ error: 'Non autorizzato' });
    if (!isAuthed(req)) {
      if (guestRateLimited(req, 60)) return res.status(429).json({ error: 'Troppe richieste: riprova tra qualche secondo' });
      if (req.file && req.file.buffer.length > 25 * 1024 * 1024) return res.status(413).json({ error: 'File troppo grande per gli ospiti (max 25 MB)' });
    }
    if (!req.file) return res.status(400).json({ error: 'Nessun file' });
    const safe = req.file.originalname.replace(/[^a-zA-Z0-9._-]/g, '_');
    const ext = (safe.match(/\.[a-z0-9]+$/i) || [''])[0].toLowerCase();
    const ct = ASSET_EXT[ext];
    if (!ct) return res.status(400).json({ error: 'Formato non supportato' });
    const prefix = proj.assetPrefix || slug;
    const key = `${prefix}/objects/${Date.now()}_${safe}`;
    await store.putAsset(key, req.file.buffer, ct);
    // URL che passa dalla rotta di serving firmata (bucket privato): /api/asset/<key>
    res.json({ ok: true, url: `/api/asset/${key}` });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ─── Bundle PROGETTO CUSTOM (SDK): un file per chiamata sotto <prefix>/custom/ ─
// Il client (dashboard) scompatta lo .zip con JSZip e carica ogni file qui.
const CUSTOM_CT = { '.js': 'text/javascript', '.mjs': 'text/javascript', '.json': 'application/json',
  '.glb': 'model/gltf-binary', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
  '.webp': 'image/webp', '.bin': 'application/octet-stream', '.ktx2': 'image/ktx2', '.hdr': 'application/octet-stream',
  '.mp3': 'audio/mpeg', '.ogg': 'audio/ogg', '.wav': 'audio/wav',     // audio ambient nei bundle (es. cantiere 32)
  '.mp4': 'video/mp4', '.webm': 'video/webm',                         // video in scena (es. schermo DPI sicurezza-costruzioni)
  '.pdf': 'application/pdf' };                                        // PDF sfogliabili dei contenuti + consegnati nel bundle (es. enginelab)
app.post('/api/projects/:slug/custom-file', requireAuth, upload.single('file'), async (req, res) => {
  try {
    const slug = req.params.slug;
    const proj = await store.getProject(slug);
    if (!proj) return res.status(404).json({ error: 'Progetto non trovato' });
    if (!req.file) return res.status(400).json({ error: 'Nessun file' });
    let rel = String((req.body && req.body.path) || req.file.originalname || '').replace(/\\/g, '/').replace(/^\/+/, '');
    if (!rel || rel.includes('..')) return res.status(400).json({ error: 'Path non valido' });
    rel = rel.split('/').map(s => s.replace(/[^a-zA-Z0-9._ -]/g, '_')).join('/');
    const ext = (rel.match(/\.[a-z0-9]+$/i) || [''])[0].toLowerCase();
    const ct = CUSTOM_CT[ext];
    if (!ct) return res.status(400).json({ error: 'Tipo file non ammesso nel bundle: ' + (ext || '(senza estensione)') });
    const prefix = proj.assetPrefix || slug;
    await store.putAsset(`${prefix}/custom/${rel}`, req.file.buffer, ct);
    const patch = {};
    if (!proj.assetPrefix) patch.assetPrefix = prefix;
    if (rel === 'project.json') patch.sceneConfig = Object.assign({ version: 1 }, proj.sceneConfig || {}, { custom: true, customEntry: 'entry.js' });
    if (Object.keys(patch).length) await store.saveProject(slug, patch);
    res.json({ ok: true, file: 'custom/' + rel });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Serve i file del bundle custom SAME-ORIGIN (proxy dei byte da S3): così l'import()
// dell'entry.js e i fetch del manifest/asset non incappano in CORS/MIME del redirect S3.
app.get('/api/projects/:slug/custom/*', async (req, res) => {
  try {
    const proj = await store.getProject(req.params.slug);
    if (!proj) return res.status(404).send('Progetto non trovato');
    if (proj.status !== 'published' && !isAuthed(req)) return res.status(403).send('Bozza riservata');
    const rel = String(req.params[0] || '').replace(/^\/+/, '');
    if (!rel || rel.includes('..')) return res.status(400).send('Path non valido');
    const prefix = proj.assetPrefix || req.params.slug;
    const buf = await store.getAssetBuffer(`${prefix}/custom/${rel}`);
    if (!buf) return res.status(404).send('File non trovato');
    const ext = (rel.match(/\.[a-z0-9]+$/i) || [''])[0].toLowerCase();
    res.set('Content-Type', CUSTOM_CT[ext] || 'application/octet-stream');
    res.set('Cache-Control', 'no-store');
    res.send(buf);
  } catch (e) { res.status(500).send(e.message); }
});

app.post('/api/projects/:slug/cover', requireAuth, upload.single('cover'), async (req, res) => {
  try {
    const slug = req.params.slug;
    const proj = await store.getProject(slug);
    if (!proj) return res.status(404).json({ error: 'Progetto non trovato' });
    if (!req.file) return res.status(400).json({ error: 'Nessun file' });
    const m = req.file.originalname.match(/\.(png|jpe?g|webp)$/i);
    const ext = (m ? m[0] : '.png').toLowerCase().replace('.jpeg', '.jpg');
    const key = `${slug}/cover${ext}`;
    await store.putAsset(key, req.file.buffer, req.file.mimetype || 'image/png');
    // URL via rotta firmata (bucket privato); ?v= per cache-busting lato browser.
    const url = `/api/asset/${key}?v=${Date.now()}`;
    await store.saveProject(slug, { cover: url });
    res.json({ ok: true, cover: url });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Home: con ?project apre il viewer (play/editor); con la sessione SSO porta
// alla pagina giusta per ruolo (user/teacher → home scuola, redazione →
// pannello); senza sessione mostra la porta d'ingresso. La redazione col
// vecchio accesso a password raggiunge il pannello su /redazione o /admin.
app.get('/', (req, res) => {
  if (req.query.project) return res.sendFile(path.join(VIEWER_DIR, 'index.html'));
  const s = sso.sessione(req);
  if (s && (s.role === 'user' || s.role === 'teacher')) return res.sendFile(path.join(VIEWER_DIR, 'scuola.html'));
  if (s && s.role === 'redazione') return res.sendFile(path.join(VIEWER_DIR, 'admin.html'));
  res.sendFile(path.join(VIEWER_DIR, 'accesso.html'));
});
app.get('/admin', (req, res) => res.sendFile(path.join(VIEWER_DIR, 'admin.html')));
app.get('/redazione', (req, res) => res.sendFile(path.join(VIEWER_DIR, 'admin.html')));

// ─── Static + fallback ───────────────────────────────────────────────────────
app.use(express.static(VIEWER_DIR, {
  index: false,   // niente index.html automatico su "/" (la home è la redazione)
  setHeaders(res, filePath) {
    if (filePath.endsWith('manifest.json') || filePath.endsWith('scene-config.json')) {
      res.set('Cache-Control', 'no-store');
    }
  },
}));
app.get('*', (req, res) => {
  if (path.extname(req.path)) return res.status(404).send('Not found');
  res.sendFile(path.join(VIEWER_DIR, 'admin.html'));   // rotte sconosciute → home redazione
});

const PORT = process.env.PORT || 3003;
app.listen(PORT, () => {
  console.log(`SpatialConverter in ascolto su http://localhost:${PORT}`);
  console.log(`ASSET_BASE = ${process.env.ASSET_BASE || '(vuoto → viewer/models locale)'}`);
  console.log(`Progetti (S3) = ${store.available() ? 'attivi' : 'NON configurati (mancano le credenziali S3)'}`);
});
