// Collaudo della Parte B dell'integrazione Nexus (docs/INTEGRAZIONE_NEXUS.md, cap. 6).
// Avvia IN QUESTO PROCESSO un Keycloak finto (scripts/mock-idp.js) e la piattaforma
// con le variabili KEYCLOAK_* puntate sul finto, poi esercita il flusso di login
// VERO (redirect, PKCE, cookie, verifica firma) con soli dati finti (prefisso
// TEST-SSO-) e pulizia finale del bucket. Uso:  node scripts/test-sso.js
process.chdir(__dirname + '/..');

// L'ambiente del collaudo va impostato PRIMA di dotenv (dotenv non sovrascrive
// le variabili già presenti) e PRIMA del require del server.
const PORTA_APP = 3021, PORTA_IDP = 3920;
process.env.PORT = String(PORTA_APP);
process.env.EDITOR_PASSWORD = process.env.EDITOR_PASSWORD || 'collaudo-sso-locale';
process.env.KEYCLOAK_ISSUER = `http://127.0.0.1:${PORTA_IDP}/realms/collaudo`;
process.env.KEYCLOAK_CLIENT_ID = 'portale-collaudo';
process.env.KEYCLOAK_CLIENT_SECRET = 'segreto-finto-collaudo';
process.env.KEYCLOAK_REDIRECT_URI = `http://127.0.0.1:${PORTA_APP}/api/sso/callback`;
process.env.KEYCLOAK_POST_LOGOUT_REDIRECT_URI = `http://127.0.0.1:${PORTA_APP}/`;
// Il collaudo del cap. 6 verifica il regime COMPLETO (ruoli + licenza): si attiva
// il controllo licenza, sospeso di default dall'apertura temporanea del 27/11.
process.env.NEXUS_CONTROLLO_LICENZE = '1';
require('dotenv').config();

const mock = require('./mock-idp');
const store = require('../server/store');
const nexus = require('../server/nexus');

const BASE = `http://127.0.0.1:${PORTA_APP}`;
const TS = Date.now();
const ORG_OK = `TEST-SSO-${TS}-ORG-OK`, LIC_OK = `TEST-SSO-${TS}-LIC-OK`;
const ORG_SCAD = `TEST-SSO-${TS}-ORG-SCADUTA`, LIC_SCAD = `TEST-SSO-${TS}-LIC-SCADUTA`;
const ORG_FANTASMA = `TEST-SSO-${TS}-ORG-FANTASMA`;   // mai creata apposta
const SUB = n => `test-sso-${TS}-utente-${n}`;
const SUBS_USATI = new Set();

function utente(n, over = {}) {
  SUBS_USATI.add(SUB(n));
  return {
    sub: SUB(n), preferred_username: `collaudo.${n}`, email: `collaudo${n}@example.com`,
    given_name: 'Utente', family_name: 'Collaudo', role: 'user', organization_code: ORG_OK,
    ...over,
  };
}

let passati = 0, falliti = 0;
function check(nome, cond, dettaglio) {
  if (cond) { passati++; console.log(`  OK   ${nome}`); }
  else { falliti++; console.log(`  FAIL ${nome}\n       ${JSON.stringify(dettaglio)}`); }
}

// Piccolo barattolo di cookie per seguire il giro di login come farebbe il browser.
function barattolo() {
  const jar = new Map();
  return {
    header: () => [...jar.entries()].map(([k, v]) => `${k}=${v}`).join('; '),
    conserva(res) {
      for (const sc of res.headers.getSetCookie()) {
        const kv = sc.split(';')[0];
        const i = kv.indexOf('=');
        const nome = kv.slice(0, i), val = kv.slice(i + 1);
        if (!val || /expires=thu, 01 jan 1970/i.test(sc)) jar.delete(nome); else jar.set(nome, val);
      }
    },
  };
}

// Il giro completo: /api/sso/login → keycloak finto → callback → /api/sso/me.
async function giroDiLogin(idp, claims, jar = barattolo()) {
  idp.setUtente(claims);
  let r = await fetch(BASE + '/api/sso/login', { redirect: 'manual', headers: { cookie: jar.header() } });
  jar.conserva(r);
  r = await fetch(r.headers.get('location'), { redirect: 'manual' });           // "pagina di login"
  r = await fetch(r.headers.get('location'), { redirect: 'manual', headers: { cookie: jar.header() } }); // callback
  jar.conserva(r);
  const dove = r.headers.get('location') || '';
  const me = await (await fetch(BASE + '/api/sso/me', { headers: { cookie: jar.header() } })).json();
  return { dove, me, jar };
}

async function leggiUtente(sub) {
  const buf = await store.getAssetBuffer(`_nexus/users/${sub}.json`);
  return buf ? JSON.parse(buf.toString('utf8')) : null;
}

async function attendiServer(url) {
  for (let i = 0; i < 50; i++) {
    try { if ((await fetch(url)).ok) return; } catch {}
    await new Promise(r => setTimeout(r, 200));
  }
  throw new Error('il server non è partito');
}

(async () => {
  let idp;
  try {
    console.log('Collaudo login SSO (Parte B) su ' + BASE + '\n');
    const KEY = process.env.NEXUS_API_KEY;
    if (!KEY) throw new Error('NEXUS_API_KEY assente nel .env (serve per preparare le organizzazioni)');

    idp = await mock.avvia(PORTA_IDP);
    require('../server/index.js');            // la piattaforma, in questo stesso processo
    await attendiServer(BASE + '/api/config');

    // Preparazione: due organizzazioni finte tramite l'endpoint VERO della Parte A.
    const org = (code, lic, date) => fetch(BASE + '/api/nexus/organizations', {
      method: 'POST', headers: { 'content-type': 'application/json', 'X-Nexus-Key': KEY },
      body: JSON.stringify({
        organization_code: code, organization_name: 'Org collaudo SSO (finta)', organization_type: 4,
        license_code: lic, duration_days: 365, ...date,
      }),
    });
    let r = await org(ORG_OK, LIC_OK, { activation_date: '2026-01-01', expiration_date: null });
    if (r.status !== 200) throw new Error('setup ORG_OK fallito: ' + r.status);
    r = await org(ORG_SCAD, LIC_SCAD, { activation_date: '2020-01-01', expiration_date: '2020-12-31' });
    if (r.status !== 200) throw new Error('setup ORG_SCAD fallito: ' + r.status);

    // extra — smistamento della home (cablaggio 27/11): senza sessione, "/"
    // mostra la porta d'ingresso (accesso.html)
    const anonima = await (await fetch(BASE + '/')).text();
    check('extra "/" senza sessione → porta d\'ingresso',
      anonima.includes('Accedi — MetaReality'), anonima.slice(0, 120));

    // B1 — role user + licenza valida → entra, record creato
    let esito = await giroDiLogin(idp, utente(1));
    let doc = await leggiUtente(SUB(1));
    check('B1 user con licenza valida → entra e record creato',
      esito.dove === '/' && esito.me.authed === true && esito.me.role === 'user' &&
      !!doc && doc.username === 'collaudo.1' && !!doc.first_login_at, { esito, doc });
    const primoLogin = doc && doc.first_login_at;
    // smistamento: con la sessione appena creata (role user), "/" → home scuola
    let home = await (await fetch(BASE + '/', { headers: { cookie: esito.jar.header() } })).text();
    check('extra "/" con sessione user → home scuola',
      home.includes('I laboratori della tua scuola'), home.slice(0, 120));

    // B2 — secondo login dello stesso utente (nel frattempo promosso teacher) → aggiornato, niente duplicati
    await new Promise(r2 => setTimeout(r2, 20));
    esito = await giroDiLogin(idp, utente(1, { role: 'teacher' }));
    doc = await leggiUtente(SUB(1));
    const docUtente1 = (await store.listAssetFiles('_nexus/users/')).filter(k => k.includes(SUB(1)));
    check('B2 secondo login → record aggiornato (role teacher), nessun duplicato',
      esito.me.authed === true && doc && doc.role === 'teacher' &&
      doc.first_login_at === primoLogin && doc.last_login_at !== primoLogin &&
      docUtente1.length === 1, { esito: esito.me, doc, docUtente1 });

    // B3 — ruolo NON autorizzato → fuori, nessun record. 'admin' è il caso critico:
    // nei sistemi Carraro Lab esiste ma NON va fatto entrare (nota Facchetti 17/11).
    esito = await giroDiLogin(idp, utente(2, { role: 'admin' }));
    doc = await leggiUtente(SUB(2));
    check('B3 role admin → accesso negato, nessun record',
      esito.dove.includes('accesso-negato') && esito.me.authed === false && !doc, { esito, doc });
    esito = await giroDiLogin(idp, utente(3, { role: 'ospite' }));
    check('B3b role sconosciuto → accesso negato',
      esito.dove.includes('accesso-negato') && esito.me.authed === false, esito);

    // extra — role redazione → ENTRA (correzione Facchetti 17/11)
    esito = await giroDiLogin(idp, utente(4, { role: 'redazione' }));
    check('extra role redazione → entra', esito.me.authed === true && esito.me.role === 'redazione', esito.me);
    // smistamento: la sessione redazione atterra sul pannello redazione
    home = await (await fetch(BASE + '/', { headers: { cookie: esito.jar.header() } })).text();
    check('extra "/" con sessione redazione → pannello redazione',
      home.includes('MetaReality — Redazione'), home.slice(0, 120));
    check('extra la sessione porta nome e cognome (iniziali del cerchietto)',
      esito.me.name === 'Utente Collaudo', esito.me);

    // extra — L'ACCOUNT PERSONALE APRE IL PANNELLO (30/11/2026): solo con
    // REDAZIONE_CON_ACCOUNT=1, solo col ruolo redazione, e se c'è l'elenco
    // REDAZIONE_ACCOUNT_AMMESSI solo per i nomi utente scritti lì.
    const pannello = async jar => ({
      me: (await (await fetch(BASE + '/api/me', { headers: { cookie: jar.header() } })).json()).authed,
      progetti: (await fetch(BASE + '/api/projects', { headers: { cookie: jar.header() } })).status,
    });
    const redaz = esito.jar;
    delete process.env.REDAZIONE_CON_ACCOUNT; delete process.env.REDAZIONE_ACCOUNT_AMMESSI;
    let p = await pannello(redaz);
    check('extra account redazione, interruttore spento → pannello chiuso', p.me === false && p.progetti === 401, p);
    process.env.REDAZIONE_CON_ACCOUNT = '1';
    p = await pannello(redaz);
    check('extra account redazione, interruttore acceso → pannello aperto', p.me === true && p.progetti === 200, p);
    const docente = await giroDiLogin(idp, utente(18, { role: 'teacher' }));
    p = await pannello(docente.jar);
    check('extra account docente, interruttore acceso → pannello chiuso', p.me === false && p.progetti === 401, p);
    p = await pannello(barattolo());
    check('extra nessuna sessione, interruttore acceso → pannello chiuso', p.me === false && p.progetti === 401, p);
    process.env.REDAZIONE_ACCOUNT_AMMESSI = 'qualcun.altro, altro.ancora';
    p = await pannello(redaz);
    check('extra elenco degli ammessi senza questo utente → pannello chiuso', p.me === false && p.progetti === 401, p);
    process.env.REDAZIONE_ACCOUNT_AMMESSI = 'qualcun.altro, Collaudo.4';
    p = await pannello(redaz);
    check('extra elenco degli ammessi con questo utente → pannello aperto', p.me === true && p.progetti === 200, p);
    delete process.env.REDAZIONE_CON_ACCOUNT; delete process.env.REDAZIONE_ACCOUNT_AMMESSI;

    // extra — ruolo nei posti standard di Keycloak (scoperto col test vero del
    // 27/11: il claim piatto `role` della specifica non c'era, utente respinto).
    esito = await giroDiLogin(idp, utente(10, { role: '', realm_access: { roles: ['uma_authorization', 'teacher'] } }));
    check('extra ruolo in realm_access.roles → entra',
      esito.me.authed === true && esito.me.role === 'teacher', esito.me);
    esito = await giroDiLogin(idp, utente(11, { role: '', resource_access: { 'xr-edulab': { roles: ['redazione'] } } }));
    check('extra ruolo sotto il client di un\'altra piattaforma → entra',
      esito.me.authed === true && esito.me.role === 'redazione', esito.me);
    esito = await giroDiLogin(idp, utente(15, { role: '', groups: ['/scuole', '/teacher'] }));
    check('extra ruolo nei gruppi → entra',
      esito.me.authed === true && esito.me.role === 'teacher', esito.me);
    // sez. 4.3: "nei claim dell'ID token O nella risposta di userinfo"
    esito = await giroDiLogin(idp, utente(17, { role: '', _soloUserinfo: { role: 'teacher' } }));
    check('extra ruolo solo nella userinfo → entra',
      esito.me.authed === true && esito.me.role === 'teacher', esito.me);

    // B4 — organizzazione mai ricevuta da Nexus → fuori
    esito = await giroDiLogin(idp, utente(5, { organization_code: ORG_FANTASMA }));
    check('B4 organizzazione sconosciuta → accesso negato',
      esito.dove.includes('accesso-negato') && esito.me.authed === false, esito);

    // B5 — organizzazione con sola licenza scaduta → fuori
    esito = await giroDiLogin(idp, utente(6, { organization_code: ORG_SCAD }));
    doc = await leggiUtente(SUB(6));
    check('B5 licenza scaduta → accesso negato, nessun record',
      esito.dove.includes('accesso-negato') && esito.me.authed === false && !doc, { esito, doc });

    // extra — APERTURA TEMPORANEA (richiesta Facchetti 27/11/2026): senza
    // NEXUS_CONTROLLO_LICENZE il controllo licenza è sospeso → entra anche
    // un'organizzazione mai ricevuta da Nexus; i RUOLI restano vincolanti.
    delete process.env.NEXUS_CONTROLLO_LICENZE;
    esito = await giroDiLogin(idp, utente(12, { organization_code: ORG_FANTASMA }));
    check('extra apertura temporanea → org sconosciuta entra',
      esito.dove === '/' && esito.me.authed === true, esito.me);
    esito = await giroDiLogin(idp, utente(13, { role: 'admin' }));
    check('extra apertura temporanea → admin resta comunque fuori',
      esito.me.authed === false, esito.me);
    process.env.NEXUS_CONTROLLO_LICENZE = '1';

    // B6 — tesserini truccati: azp di un altro client / firma non valida → rifiutati
    esito = await giroDiLogin(idp, utente(7, { _azp: 'un-altro-client' }));
    check('B6a azp diverso dal client_id → rifiutato', esito.me.authed === false, esito);
    esito = await giroDiLogin(idp, utente(8, { _firmaSbagliata: true }));
    check('B6b firma non valida → rifiutato', esito.me.authed === false, esito);

    // B7 — logout: sessione chiusa qui E su Keycloak (id_token_hint + redirect)
    esito = await giroDiLogin(idp, utente(9));
    check('B7 (premessa) login ok', esito.me.authed === true, esito.me);
    let rl = await fetch(BASE + '/api/sso/logout', { redirect: 'manual', headers: { cookie: esito.jar.header() } });
    esito.jar.conserva(rl);
    const versoKc = rl.headers.get('location') || '';
    const logoutUrl = new URL(versoKc);
    rl = await fetch(versoKc, { redirect: 'manual' });   // il finto Keycloak conta e rimanda indietro
    const me = await (await fetch(BASE + '/api/sso/me', { headers: { cookie: esito.jar.header() } })).json();
    check('B7 logout → redirect a Keycloak con id_token_hint, sessione chiusa',
      versoKc.startsWith(idp.issuer) && !!logoutUrl.searchParams.get('id_token_hint') &&
      logoutUrl.searchParams.get('post_logout_redirect_uri') === process.env.KEYCLOAK_POST_LOGOUT_REDIRECT_URI &&
      idp.logoutRicevuti() === 1 && me.authed === false, { versoKc, me, ricevuti: idp.logoutRicevuti() });
  } catch (e) {
    falliti++;
    console.error('ERRORE IMPREVISTO:', e);
  } finally {
    // Pulizia: il bucket di sviluppo è pubblico, non deve restare nulla.
    try {
      await nexus._rimuoviPerTest(ORG_OK, [LIC_OK]);
      await nexus._rimuoviPerTest(ORG_SCAD, [LIC_SCAD]);
      for (const sub of SUBS_USATI) { try { await store.deleteAsset(`_nexus/users/${sub}.json`); } catch {} }
      const residui = (await store.listAssetFiles('_nexus/')).filter(k => k.includes('TEST-SSO') || k.includes('test-sso'));
      console.log('\nPulizia dati di prova: ' + (residui.length ? 'ATTENZIONE, residui! ' + residui.join(', ') : 'fatta'));
    } catch (e) { console.error('\nPulizia fallita:', e.message); }
    if (idp) idp.chiudi();
  }
  console.log(`Risultato: ${passati} passati, ${falliti} falliti`);
  process.exit(falliti ? 1 : 0);
})();
