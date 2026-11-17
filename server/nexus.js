// Integrazione Nexus — Parte A: ricezione delle attivazioni (organizzazioni + licenze).
// Specifica: docs/INTEGRAZIONE_NEXUS.md (sez. 3). Autenticazione: header X-Nexus-Key.
//
// Persistenza nello stile della casa (vedi store.js: "niente DB da provisionare"):
// documenti JSON sul bucket, che sopravvivono ai deploy (il container è usa-e-getta).
//   _nexus/orgs/<organization_code>.json  → l'organizzazione con le SUE licenze
//   _nexus/licenses/<license_code>.json   → indice di unicità globale dei codici
//     licenza: serve al controllo "licenza già usata da un'altra organizzazione" (409).
//
// Nota per la Parte B (login): i ruoli autorizzati saranno 'user', 'teacher' e
// 'redazione' — NON 'admin', che nei sistemi Carraro Lab è un ruolo diverso.
const crypto = require('crypto');
const store = require('./store');

const ORG_KEY = c => `_nexus/orgs/${c}.json`;
const LIC_KEY = c => `_nexus/licenses/${c}.json`;

// I codici finiscono nelle chiavi del bucket: set di caratteri ristretto per sicurezza.
const COD_RE = /^[A-Za-z0-9._-]{1,80}$/;
const DATA_RE = /^\d{4}-\d{2}-\d{2}$/;

function dataValida(s) {
  if (typeof s !== 'string' || !DATA_RE.test(s)) return false;
  const d = new Date(s + 'T00:00:00Z');
  return !isNaN(d) && d.toISOString().slice(0, 10) === s;
}

// Confronto a tempo costante della chiave (null = endpoint non configurato).
function chiaveOk(req) {
  const attesa = process.env.NEXUS_API_KEY || '';
  if (!attesa) return null;
  const ricevuta = String(req.headers['x-nexus-key'] || '');
  const a = crypto.createHash('sha256').update(attesa).digest();
  const b = crypto.createHash('sha256').update(ricevuta).digest();
  return crypto.timingSafeEqual(a, b);
}

async function leggi(key) {
  const buf = await store.getAssetBuffer(key);
  return buf ? JSON.parse(buf.toString('utf8')) : null;
}
function scrivi(key, doc) {
  return store.putAsset(key, Buffer.from(JSON.stringify(doc, null, 2)), 'application/json');
}

// Validazione dei campi (sez. 3.2): al primo errore si risponde 422 col motivo.
function valida(b) {
  const err = m => ({ err: m });
  if (!b || typeof b !== 'object' || Array.isArray(b)) return err('corpo JSON mancante o non valido');
  if (typeof b.organization_code !== 'string' || !COD_RE.test(b.organization_code))
    return err('organization_code mancante o non valido');
  if (typeof b.organization_name !== 'string' || !b.organization_name.trim() || b.organization_name.length > 300)
    return err('organization_name mancante o non valido');
  if (!Number.isInteger(b.organization_type)) return err('organization_type mancante o non valido');
  if (typeof b.license_code !== 'string' || !COD_RE.test(b.license_code))
    return err('license_code mancante o non valido');
  if (!Number.isInteger(b.duration_days) || b.duration_days < 0)
    return err('duration_days mancante o non valido');
  if (!dataValida(b.activation_date)) return err('activation_date mancante o non valida (formato AAAA-MM-GG)');
  if (b.expiration_date != null && !dataValida(b.expiration_date))
    return err('expiration_date non valida (AAAA-MM-GG oppure null)');
  for (const k of ['organization_email', 'reseller_email'])
    if (b[k] != null && (typeof b[k] !== 'string' || b[k].length > 200)) return err(k + ' non valido');
  return {};
}

// S3 non ha transazioni: le scritture si fanno UNA ALLA VOLTA (coda in-process).
// Il traffico atteso (attivazioni licenze) è minimo: va più che bene.
let _coda = Promise.resolve();
function inCoda(fn) {
  const p = _coda.catch(() => {}).then(fn);
  _coda = p.catch(() => {});
  return p;
}

// Logica della sez. 3.4. L'ordine è pensato perché un reinvio (stesso messaggio due
// volte) non crei duplicati e un conflitto (409) non modifichi nulla.
async function processa(b) {
  const adesso = new Date().toISOString();

  // 1) indice licenza: se il codice è già di un'ALTRA organizzazione → 409, stop.
  const idx = await leggi(LIC_KEY(b.license_code));
  if (idx && idx.organization_code !== b.organization_code)
    return { code: 409, body: { status: 'KO', message: `license_code già associato all'organizzazione ${idx.organization_code}` } };

  // 2) organizzazione: creata se nuova, aggiornata (nome/tipo/email) se esiste.
  const org = (await leggi(ORG_KEY(b.organization_code))) || {
    organization_code: b.organization_code, created_at: adesso, licenses: [],
  };
  org.name = b.organization_name;
  org.type = b.organization_type;
  org.contact_email = b.organization_email || null;
  org.reseller_email = b.reseller_email || null;
  org.updated_at = adesso;
  if (!Array.isArray(org.licenses)) org.licenses = [];

  // 3) licenza: aggiunta solo se non c'è già (reinvio → nessun duplicato, risposta 200).
  //    Le date si salvano ESATTAMENTE come arrivano da Nexus (regola fissa).
  if (!org.licenses.some(l => l.license_code === b.license_code)) {
    org.licenses.push({
      license_code: b.license_code,
      duration_days: b.duration_days,
      activation_date: b.activation_date,
      expiration_date: b.expiration_date ?? null,
      created_at: adesso,
    });
  }

  // 4) scritture: prima l'indice, poi l'organizzazione. Se la seconda fallisse,
  //    l'endpoint è idempotente: il reinvio di Nexus completa il lavoro.
  if (!idx) await scrivi(LIC_KEY(b.license_code), {
    license_code: b.license_code, organization_code: b.organization_code, created_at: adesso,
  });
  await scrivi(ORG_KEY(b.organization_code), org);

  return { code: 200, body: { status: 'OK', organization_code: b.organization_code, license_code: b.license_code } };
}

// POST /api/nexus/organizations — l'unica autenticazione è la chiave (niente login).
async function riceviOrganizzazione(req, res) {
  try {
    const ok = chiaveOk(req);
    if (ok === null) return res.status(503).json({ status: 'KO', message: 'Endpoint non configurato (NEXUS_API_KEY assente)' });
    if (!ok) return res.status(401).json({ status: 'KO', message: 'Unauthorized' });
    if (!store.available()) return res.status(503).json({ status: 'KO', message: 'Storage non configurato' });
    const v = valida(req.body);
    if (v.err) return res.status(422).json({ status: 'KO', message: v.err });
    const esito = await inCoda(() => processa(req.body));
    res.status(esito.code).json(esito.body);
  } catch (e) {
    console.error('nexus/organizations:', e);
    res.status(500).json({ status: 'KO', message: 'Errore interno' });
  }
}

// ── Letture per la Parte B (login) e per la redazione ───────────────────────
async function getOrganizzazione(code) {
  if (!COD_RE.test(String(code || ''))) return null;
  return leggi(ORG_KEY(code));
}

// Licenza valida OGGI: attivazione <= oggi e scadenza nulla (illimitata) o >= oggi.
function haLicenzaValida(org, oggi = new Date().toISOString().slice(0, 10)) {
  return !!(org && Array.isArray(org.licenses) && org.licenses.some(l =>
    l.activation_date <= oggi && (l.expiration_date == null || l.expiration_date >= oggi)));
}

// Solo per i collaudi: rimuove i documenti di prova creati dai test.
async function _rimuoviPerTest(orgCode, licCodes = []) {
  for (const lc of licCodes) if (COD_RE.test(lc)) await store.deleteAsset(LIC_KEY(lc));
  if (COD_RE.test(orgCode)) await store.deleteAsset(ORG_KEY(orgCode));
}

module.exports = { riceviOrganizzazione, getOrganizzazione, haLicenzaValida, _rimuoviPerTest };
