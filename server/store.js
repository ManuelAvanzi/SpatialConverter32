// Archivio progetti su object storage S3 (niente DB da provisionare, persistente).
// Ogni progetto = un JSON in _projects/<slug>.json nello stesso bucket degli asset.
// Compatibile S3 (AWS) e S3-like (R2) tramite endpoint opzionale.
const {
  S3Client, ListObjectsV2Command, GetObjectCommand, PutObjectCommand, DeleteObjectCommand, CopyObjectCommand,
} = require('@aws-sdk/client-s3');
const { getSignedUrl } = require('@aws-sdk/s3-request-presigner');

const BUCKET = process.env.S3_BUCKET || process.env.R2_BUCKET || 'immersivelab-assets';
// Endpoint opzionale: vuoto su AWS (l'SDK lo deduce dalla region), valorizzato per R2.
const ENDPOINT = process.env.S3_ENDPOINT || process.env.R2_ENDPOINT || '';
// R2 accetta SOLO 'auto' come region (le region AWS tipo eu-south-1 fanno fallire i LIST
// con "region name not valid"): con endpoint R2 si forza 'auto', su AWS non cambia nulla.
const REGION = /r2\.cloudflarestorage\.com/i.test(ENDPOINT) ? 'auto'
  : (process.env.AWS_REGION || process.env.S3_REGION || 'eu-south-1');
const ACCESS_KEY = process.env.AWS_ACCESS_KEY_ID || process.env.R2_ACCESS_KEY_ID;
const SECRET_KEY = process.env.AWS_SECRET_ACCESS_KEY || process.env.R2_SECRET_ACCESS_KEY;
// TTL dei presigned URL (default 12h): generoso perché i GLB sono pesanti e il
// download deve completarsi entro la scadenza. Override via SIGNED_URL_TTL (secondi).
const SIGNED_URL_TTL = parseInt(process.env.SIGNED_URL_TTL || '43200', 10);

const PREFIX = '_projects/';
// Storia delle versioni: PRIMA di ogni salvataggio il file precedente viene copiato qui.
// Prefisso SEPARATO da _projects/ (listProjects elenca tutto cio' che sta li' dentro).
// R2 non ha il versioning nativo: senza questa copia un salvataggio sbagliato e' irrecuperabile.
const HIST_PREFIX = '_history/';
const HIST_KEEP = 30;

let _client = null;
function s3() {
  if (_client) return _client;
  if (!ACCESS_KEY || !SECRET_KEY) return null;
  _client = new S3Client({
    region: REGION,
    ...(ENDPOINT ? { endpoint: ENDPOINT } : {}),   // solo per R2/S3-like; su AWS si omette
    credentials: { accessKeyId: ACCESS_KEY, secretAccessKey: SECRET_KEY },
  });
  return _client;
}
function available() { return !!s3(); }

// URL firmato a scadenza per scaricare un asset privato dal bucket (GLB, oggetti, cover).
async function getSignedAssetUrl(key, ttl = SIGNED_URL_TTL) {
  const cl = s3(); if (!cl) return null;
  return getSignedUrl(cl, new GetObjectCommand({ Bucket: BUCKET, Key: key }), { expiresIn: ttl });
}

function streamToString(stream) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    stream.on('data', c => chunks.push(c));
    stream.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    stream.on('error', reject);
  });
}

function slugify(s) {
  return String(s).toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '')
    .replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60) || 'progetto';
}

function keyOf(slug) { return `${PREFIX}${slug}.json`; }
function summary(p) {
  return {
    slug: p.slug, name: p.name, status: p.status,
    assetPrefix: p.assetPrefix || '', tags: Array.isArray(p.tags) ? p.tags : [],
    cover: p.cover || '', updatedAt: p.updatedAt, createdAt: p.createdAt,
    custom: !!(p.sceneConfig && p.sceneConfig.custom),   // progetto custom (SDK): badge "custom" + "Aggiorna bundle"; si apre nell'editor standard (index.html)
    guestEdit: !!p.guestEdit,   // badge "+ Ospiti" in dashboard
  };
}

// Asset (modelli/copertine) su R2 sotto il prefisso del progetto
async function putAsset(key, body, contentType) {
  const cl = s3(); if (!cl) throw new Error('S3 non configurato');
  await cl.send(new PutObjectCommand({ Bucket: BUCKET, Key: key, Body: body, ContentType: contentType }));
}
async function listAssetFiles(prefix) {
  const cl = s3(); if (!cl) return [];
  const out = await cl.send(new ListObjectsV2Command({ Bucket: BUCKET, Prefix: prefix }));
  return (out.Contents || []).map(o => o.Key);
}
async function getAssetBuffer(key) {
  const cl = s3(); if (!cl) return null;
  try {
    const out = await cl.send(new GetObjectCommand({ Bucket: BUCKET, Key: key }));
    const chunks = [];
    for await (const c of out.Body) chunks.push(c);
    return Buffer.concat(chunks);
  } catch { return null; }
}
async function deleteAsset(key) {
  const cl = s3(); if (!cl) throw new Error('S3 non configurato');
  await cl.send(new DeleteObjectCommand({ Bucket: BUCKET, Key: key }));
}

// Copia TUTTI i file di una cartella asset su un nuovo prefisso. CopyObject lavora
// LATO S3 (i byte non passano dal server): anche progetti pesanti si copiano in fretta.
// Batch da 8 in parallelo; segmenti del CopySource codificati (i nomi hanno spazi/parentesi).
async function copyAssetFolder(srcPrefix, dstPrefix) {
  const cl = s3(); if (!cl) throw new Error('S3 non configurato');
  let token, n = 0;
  do {
    const out = await cl.send(new ListObjectsV2Command({ Bucket: BUCKET, Prefix: srcPrefix + '/', ContinuationToken: token }));
    const keys = (out.Contents || []).map(o => o.Key);
    for (let i = 0; i < keys.length; i += 8) {
      await Promise.all(keys.slice(i, i + 8).map(k => cl.send(new CopyObjectCommand({
        Bucket: BUCKET,
        CopySource: [BUCKET, ...k.split('/')].map(encodeURIComponent).join('/'),
        Key: dstPrefix + '/' + k.slice(srcPrefix.length + 1),
      }))));
      n += Math.min(8, keys.length - i);
    }
    token = out.IsTruncated ? out.NextContinuationToken : undefined;
  } while (token);
  return n;
}

// "Solo scena FISICA": via contenuti multimediali e interazioni/didattica, restano
// modelli, posizioni, gerarchie, forme/luci/cartelle, atmosfera e mare. Caso d'uso
// fiere: stessa scena 3D, allestimenti diversi per ogni edizione.
const PHYS_UO_TYPES = new Set(['model', 'shape', 'light', 'empty', 'bg360']);
const DIDACTIC_KEYS = ['teleports', 'interactables', 'quests', 'taskTriggers', 'actionZones',
  'quizzes', 'levelSpawns', 'infopoints', 'audiopoints', 'sceneMenu'];
function sceneOnlyConfig(sc) {
  const c = { ...sc };
  for (const k of DIDACTIC_KEYS) delete c[k];
  if (Array.isArray(c.userObjects)) c.userObjects = c.userObjects.filter(o => o && PHYS_UO_TYPES.has(o.type));
  return c;
}

// Duplica un progetto (record + scene-config + tag; la copertina NON si eredita).
// opts.mode: 'full' (default, tutto l'ambiente) oppure 'scene' (solo la scena fisica).
// opts.linked (default false): la scena fisica resta COLLEGATA all'originale — stessa
// cartella di modelli, aggiornare un GLB nell'uno lo aggiorna nell'altro ("entanglement"
// scelto, non più bug); contenuti/quiz/interazioni restano comunque indipendenti (vivono
// nella sceneConfig, che è per-progetto). Con linked spento gli asset vengono COPIATI su
// un prefisso tutto del duplicato e i riferimenti /api/asset/<vecchio>/ riscritti.
async function duplicateProject(slug, opts = {}) {
  const src = await getProject(slug);
  if (!src) return null;
  const mode = opts.mode === 'scene' ? 'scene' : 'full';
  const linked = !!opts.linked;
  // Il NOME arriva dalla dashboard (la modale lo chiede): da lì nasce lo slug/URL del nuovo
  // progetto. Fallback al vecchio "<nome> (copia)" se per qualche motivo non è stato passato.
  const name = (opts.name != null && String(opts.name).trim()) || ((src.name || 'Progetto') + ' (copia)');
  const tags = Array.isArray(opts.tags) ? opts.tags : src.tags;
  const copy = await createProject(name, { tags });
  const srcPrefix = src.assetPrefix || slug;   // senza prefisso gli upload finiscono sotto lo slug
  let newPrefix = srcPrefix;
  // 'spatial32' è la base STATICA condivisa del vecchio 32: resta in comune per design
  // (copiarla moltiplicherebbe centinaia di MB a ogni duplicato)
  if (srcPrefix !== 'spatial32' && !linked) {
    newPrefix = copy.slug;
    try {
      await copyAssetFolder(srcPrefix, newPrefix);
    } catch (e) {
      // copia fallita: meglio NESSUN duplicato che un "gemello siamese" silenzioso
      try { await deleteProject(copy.slug); } catch {}
      throw new Error('Copia degli asset fallita: ' + e.message);
    }
  }
  let sceneConfig = src.sceneConfig || { version: 1 };
  if (mode === 'scene') sceneConfig = sceneOnlyConfig(sceneConfig);
  if (newPrefix !== srcPrefix) {
    sceneConfig = JSON.parse(JSON.stringify(sceneConfig)
      .split(`/api/asset/${srcPrefix}/`).join(`/api/asset/${newPrefix}/`));
  }
  // descrizione: campo top-level (non in sceneConfig) → copiala se il chiamante non l'ha data
  const description = opts.description != null ? String(opts.description) : src.description;
  return saveProject(copy.slug, { assetPrefix: newPrefix, sceneConfig,
    ...(description != null ? { description } : {}) });
}

async function getProject(slug) {
  const cl = s3(); if (!cl) return null;
  try {
    const out = await cl.send(new GetObjectCommand({ Bucket: BUCKET, Key: keyOf(slug) }));
    return JSON.parse(await streamToString(out.Body));
  } catch { return null; }
}

async function putProject(p) {
  const cl = s3(); if (!cl) throw new Error('S3 non configurato');
  await cl.send(new PutObjectCommand({
    Bucket: BUCKET, Key: keyOf(p.slug),
    Body: JSON.stringify(p), ContentType: 'application/json',
  }));
  return p;
}

async function listProjects() {
  const cl = s3(); if (!cl) return [];
  const out = await cl.send(new ListObjectsV2Command({ Bucket: BUCKET, Prefix: PREFIX }));
  const keys = (out.Contents || []).map(o => o.Key).filter(k => k.endsWith('.json'));
  const projects = [];
  for (const k of keys) {
    const slug = k.slice(PREFIX.length, -'.json'.length);
    const p = await getProject(slug);
    if (p) projects.push(summary(p));
  }
  // Ordine STABILE: per data di CREAZIONE (i nuovi in cima). Aprire o salvare un
  // progetto non lo sposta più in cima alla dashboard: la lista non si rimescola.
  return projects.sort((a, b) => {
    const ka = String(a.createdAt || a.updatedAt || '');
    const kb = String(b.createdAt || b.updatedAt || '');
    return kb.localeCompare(ka) || String(a.slug).localeCompare(String(b.slug));
  });
}

async function createProject(name, opts = {}) {
  const base = slugify(name);
  let slug = base, i = 1;
  while (await getProject(slug)) slug = `${base}-${++i}`;
  const now = new Date().toISOString();
  const p = {
    slug, name,
    status: 'draft',
    assetPrefix: opts.assetPrefix || '',
    tags: Array.isArray(opts.tags) ? opts.tags : [],
    cover: opts.cover || '',
    sceneConfig: opts.sceneConfig || { version: 1 },
    createdAt: now, updatedAt: now,
  };
  return putProject(p);
}

async function saveProject(slug, patch) {
  const p = await getProject(slug);
  if (!p) return null;
  try { await writeHistory(slug, p); } catch (e) { console.warn('[history] non scritta:', e.message); }   // mai bloccare il salvataggio
  if (patch.name != null) p.name = patch.name;
  if (patch.status != null) p.status = patch.status;
  if (patch.assetPrefix != null) p.assetPrefix = patch.assetPrefix;
  if (patch.tags != null) p.tags = Array.isArray(patch.tags) ? patch.tags : p.tags;
  if (patch.description != null) p.description = patch.description;
  if (patch.cover != null) p.cover = patch.cover;
  if (patch.sceneConfig != null) {
    // Un client con l'HTML VECCHIO in cache serializza la scena senza i campi delle feature
    // nate dopo: sovrascrivendo cancellerebbe dati che non ha mai conosciuto. Chiave assente
    // nel body = client che la ignora → si preserva; presente (anche []) = scelta esplicita.
    const prev = p.sceneConfig || {};
    for (const k of ['textLabels']) if (!(k in patch.sceneConfig) && Array.isArray(prev[k]) && prev[k].length) patch.sceneConfig[k] = prev[k];
    p.sceneConfig = patch.sceneConfig;
  }
  if (patch.guestEdit != null) p.guestEdit = !!patch.guestEdit;   // ospiti col link possono modificare gli oggetti del +
  p.updatedAt = new Date().toISOString();
  return putProject(p);
}

// Aggiorna SOLO gli oggetti del + (usato dall'endpoint per gli ospiti): il resto del
// progetto — quest, modelli, impostazioni — non e' toccabile da questa via.
async function saveUserObjectsOnly(slug, list) {
  const p = await getProject(slug);
  if (!p) return null;
  try { await writeHistory(slug, p); } catch (e) { console.warn('[history] non scritta:', e.message); }
  p.sceneConfig = p.sceneConfig || { version: 1 };
  p.sceneConfig.userObjects = list;
  p.updatedAt = new Date().toISOString();
  return putProject(p);
}

// ── Storia: copia della versione precedente + potatura oltre HIST_KEEP ──
function histKey(slug, ts) { return `${HIST_PREFIX}${slug}/${ts}.json`; }
async function writeHistory(slug, prev) {
  const cl = s3(); if (!cl) return;
  const ts = new Date().toISOString().replace(/[:.]/g, '-');
  await cl.send(new PutObjectCommand({ Bucket: BUCKET, Key: histKey(slug, ts), Body: JSON.stringify(prev), ContentType: 'application/json' }));
  const all = await listHistory(slug);
  for (const h of all.slice(HIST_KEEP)) { try { await cl.send(new DeleteObjectCommand({ Bucket: BUCKET, Key: h.key })); } catch {} }
}
// Elenco versioni (piu' recenti prima): {key, ts, size, userObjects, infopoints}
async function listHistory(slug) {
  const cl = s3(); if (!cl) return [];
  const out = await cl.send(new ListObjectsV2Command({ Bucket: BUCKET, Prefix: `${HIST_PREFIX}${slug}/` }));
  return (out.Contents || []).map(o => ({ key: o.Key, ts: o.Key.slice(`${HIST_PREFIX}${slug}/`.length, -'.json'.length), size: o.Size, lastModified: o.LastModified }))
    .sort((a, b) => String(b.ts).localeCompare(String(a.ts)));
}
async function getHistoryVersion(slug, ts) {
  const cl = s3(); if (!cl) return null;
  try { const out = await cl.send(new GetObjectCommand({ Bucket: BUCKET, Key: histKey(slug, ts) })); return JSON.parse(await streamToString(out.Body)); }
  catch { return null; }
}
// Ripristina una versione: la versione ATTUALE finisce a sua volta in storia (si puo' tornare indietro)
async function restoreHistoryVersion(slug, ts) {
  const old = await getHistoryVersion(slug, ts); if (!old) return null;
  const cur = await getProject(slug);
  if (cur) { try { await writeHistory(slug, cur); } catch {} }
  old.slug = slug; old.updatedAt = new Date().toISOString();
  return putProject(old);
}

async function deleteProject(slug) {
  const cl = s3(); if (!cl) return;
  await cl.send(new DeleteObjectCommand({ Bucket: BUCKET, Key: keyOf(slug) }));
}

module.exports = {
  available, listProjects, getProject, createProject, saveProject, deleteProject, slugify,
  listHistory, getHistoryVersion, restoreHistoryVersion, saveUserObjectsOnly,
  putAsset, listAssetFiles, getAssetBuffer, deleteAsset, getSignedAssetUrl, duplicateProject,
};
