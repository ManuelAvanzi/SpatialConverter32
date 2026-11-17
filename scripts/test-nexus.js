// Collaudo della Parte A dell'integrazione Nexus (docs/INTEGRAZIONE_NEXUS.md, cap. 6).
// Chiama l'endpoint POST /api/nexus/organizations con SOLI DATI FINTI (prefisso
// TEST-NEXUS-) e a fine corsa rimuove dal bucket tutto ciò che ha creato.
// Uso: avviare il server, poi  node scripts/test-nexus.js
//      (base diversa da http://127.0.0.1:3017 via env NEXUS_TEST_BASE)
process.chdir(__dirname + '/..');
require('dotenv').config();
const nexus = require('../server/nexus');

const BASE = process.env.NEXUS_TEST_BASE || 'http://127.0.0.1:3017';
const KEY = process.env.NEXUS_API_KEY;
const TS = Date.now();
const ORG_A = `TEST-NEXUS-${TS}-ORG-A`;
const ORG_B = `TEST-NEXUS-${TS}-ORG-B`;
const LIC_1 = `TEST-NEXUS-${TS}-LIC-1`;
const LIC_2 = `TEST-NEXUS-${TS}-LIC-2`;

// Payload di base conforme alla sez. 3.2 (type 4 = Demo); i singoli test lo variano.
function payload(over = {}) {
  return {
    organization_code: ORG_A,
    organization_name: 'Organizzazione di collaudo (dati finti)',
    organization_type: 4,
    organization_email: 'test@example.com',
    reseller_email: null,
    license_code: LIC_1,
    duration_days: 365,
    activation_date: '2026-11-17',
    expiration_date: '2027-11-17',
    ...over,
  };
}

async function post(body, key = KEY) {
  const r = await fetch(BASE + '/api/nexus/organizations', {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(key ? { 'X-Nexus-Key': key } : {}) },
    body: JSON.stringify(body),
  });
  return { code: r.status, body: await r.json().catch(() => null) };
}

let passati = 0, falliti = 0;
function check(nome, cond, dettaglio) {
  if (cond) { passati++; console.log(`  OK   ${nome}`); }
  else { falliti++; console.log(`  FAIL ${nome}\n       ${JSON.stringify(dettaglio)}`); }
}

(async () => {
  try {
    console.log('Collaudo endpoint Nexus su ' + BASE + '\n');
    if (!KEY) throw new Error('NEXUS_API_KEY assente nel .env');

    // A1 — chiave errata → 401, nessuna scrittura
    let r = await post(payload(), 'chiave-volutamente-sbagliata');
    check('A1 chiave errata → 401 KO', r.code === 401 && r.body && r.body.status === 'KO', r);

    // A2 — chiave assente → 401
    r = await post(payload(), null);
    check('A2 chiave assente → 401', r.code === 401, r);

    // A3 — payload valido, organizzazione nuova → 200 OK e salvataggio su bucket
    r = await post(payload());
    check('A3 attivazione nuova → 200 OK', r.code === 200 && r.body && r.body.status === 'OK', r);
    let org = await nexus.getOrganizzazione(ORG_A);
    check('A3 organizzazione salvata con 1 licenza',
      !!org && org.name === 'Organizzazione di collaudo (dati finti)' && org.licenses.length === 1, org);

    // A4 — reinvio IDENTICO → 200 e nessun duplicato (idempotenza)
    r = await post(payload());
    org = await nexus.getOrganizzazione(ORG_A);
    check('A4 reinvio identico → 200, ancora 1 licenza',
      r.code === 200 && org && org.licenses.length === 1, { r, licenze: org && org.licenses.length });

    // A5 — seconda licenza (illimitata) sulla stessa org → 200, 2 licenze
    r = await post(payload({ license_code: LIC_2, duration_days: 0, expiration_date: null }));
    org = await nexus.getOrganizzazione(ORG_A);
    check('A5 seconda licenza illimitata → 200, 2 licenze (expiration null)',
      r.code === 200 && org && org.licenses.length === 2 &&
      org.licenses[1].license_code === LIC_2 && org.licenses[1].expiration_date === null,
      { r, licenze: org && org.licenses });

    // A6 — la STESSA licenza su un'ALTRA organizzazione → 409 e nessuna scrittura
    r = await post(payload({ organization_code: ORG_B, organization_name: 'Org B finta', license_code: LIC_1 }));
    const orgB = await nexus.getOrganizzazione(ORG_B);
    check('A6 licenza già di altra org → 409 e org B NON creata',
      r.code === 409 && r.body && r.body.status === 'KO' && !orgB, { r, orgB });

    // A7 — dati invalidi → 422 (tre varianti)
    r = await post(payload({ activation_date: '17/11/2026' }));
    check('A7a data in formato sbagliato → 422', r.code === 422, r);
    r = await post(payload({ organization_code: undefined }));
    check('A7b organization_code mancante → 422', r.code === 422, r);
    r = await post(payload({ duration_days: -5 }));
    check('A7c duration_days negativo → 422', r.code === 422, r);

    // Extra per la Parte B: la verifica "licenza valida oggi" sui dati appena scritti
    org = await nexus.getOrganizzazione(ORG_A);
    check('extra haLicenzaValida(oggi) → true', nexus.haLicenzaValida(org) === true, org);
    check('extra haLicenzaValida(2030) → true (c\'è la licenza illimitata)',
      nexus.haLicenzaValida(org, '2030-01-01') === true, org);
  } catch (e) {
    falliti++;
    console.error('ERRORE IMPREVISTO:', e.message);
  } finally {
    // Pulizia: il bucket di sviluppo è pubblico, qui non deve restare nulla.
    try {
      await nexus._rimuoviPerTest(ORG_A, [LIC_1, LIC_2]);
      await nexus._rimuoviPerTest(ORG_B, []);
      const residuo = await nexus.getOrganizzazione(ORG_A);
      console.log('\nPulizia dati di prova: ' + (residuo ? 'ATTENZIONE, residui!' : 'fatta'));
    } catch (e) { console.error('\nPulizia fallita:', e.message); }
  }
  console.log(`Risultato: ${passati} passati, ${falliti} falliti`);
  process.exit(falliti ? 1 : 0);
})();
