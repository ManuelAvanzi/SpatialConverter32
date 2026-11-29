# Integrazione Metareality con Nexus

Specifiche tecniche per lo sviluppo – Carraro Lab – versione 1.0 (novembre 2026)

## 0. Come usare questo documento

Il documento descrive due funzionalità da sviluppare sulla piattaforma Metareality:

- **Parte A – Ricezione delle attivazioni**: un endpoint che riceve da Nexus le nuove organizzazioni abilitate e le relative licenze.
- **Parte B – Login e autorizzazione**: l'accesso degli utenti tramite il nostro Keycloak, consentito solo agli utenti delle organizzazioni abilitate.

Vanno sviluppate in quest'ordine: il login (Parte B) controlla i dati salvati dall'endpoint (Parte A).

Se usi un assistente IA (ad esempio Claude) per l'implementazione:

- Fornisci all'assistente il file `INTEGRAZIONE_NEXUS.md` allegato: ha lo stesso contenuto di questo documento in un formato più adatto. Puoi salvarlo nel repository del progetto (es. `docs/INTEGRAZIONE_NEXUS.md`) e indicarlo come riferimento.
- Chiedi di implementare una parte alla volta (prima la A, poi la B) e di usare la sezione 6 "Test di accettazione" per verificare il lavoro.
- **Non incollare mai nell'assistente, nel codice o nel repository la chiave `NEXUS_API_KEY` o il `client_secret`**: vanno solo nelle variabili d'ambiente del server (vedi sezione 5).

## 1. Panoramica

1. In Nexus (il nostro gestionale) assegniamo una licenza Metareality a un cliente (scuola, ITS, azienda).
2. Nexus chiama il tuo endpoint e ti comunica l'organizzazione e la licenza. La licenza è **già attiva**: ricevi le date di inizio e fine validità.
3. Tu salvi l'organizzazione e la licenza nel tuo database.
4. Gli utenti di quell'organizzazione esistono già nel nostro Keycloak: fanno login sulla tua piattaforma con le credenziali che hanno già.
5. Al login controlli il ruolo dell'utente e che la sua organizzazione abbia una licenza valida. Se è tutto in regola, salvi o aggiorni il suo record e lo fai entrare.

Il campo che collega tutto è **`organization_code`**: è il codice dell'organizzazione che ricevi da Nexus ed è lo stesso valore che trovi nel token Keycloak di ogni utente.

## 2. Regole fisse

- **Non creare, modificare o eliminare utenti**, né in Keycloak né in nessun altro modo. Utenti, password, ruoli e organizzazioni degli utenti sono gestiti esclusivamente da Carraro Lab tramite Nexus. Il tuo client Keycloak non ha comunque i permessi per farlo.
- **Non calcolare le date delle licenze**: salva quelle che ricevi da Nexus.
- **Non salvare token** (access token, refresh token) nel database.
- **Non mettere segreti nel codice** né nel frontend: `NEXUS_API_KEY` e `client_secret` stanno solo nelle variabili d'ambiente del server.
- Per qualsiasi variazione sugli utenti (nuovi utenti, cambi di organizzazione, reset password) rivolgiti a Carraro Lab.

## 3. Parte A – Ricezione delle attivazioni

### 3.1 Endpoint da creare

```
POST https://portale.metareality.it/api/nexus/organizations
Content-Type: application/json
X-Nexus-Key: <valore di NEXUS_API_KEY, ricevuto separatamente>
```

- Se l'header `X-Nexus-Key` manca o non coincide con la chiave configurata, rispondi `401` e non salvare nulla.
- L'endpoint deve essere raggiungibile solo in HTTPS.
- L'endpoint non richiede login utente: l'unica autenticazione è la chiave.

### 3.2 Dati ricevuti

```json
{
  "organization_code": "SCUOLA123",
  "organization_name": "Istituto Tecnico Esempio",
  "organization_type": 3,
  "organization_email": "referente@scuola.it",
  "reseller_email": "rivenditore@esempio.it",
  "license_code": "MR-XXXX-XXXX",
  "duration_days": 365,
  "activation_date": "2026-11-16",
  "expiration_date": "2027-11-16"
}
```

| Campo | Obbligatorio | Note |
|---|---|---|
| `organization_code` | sì | Codice univoco dell'organizzazione; coincide con il claim `organization_code` del token Keycloak |
| `organization_name` | sì | Ragione sociale o nome della scuola |
| `organization_type` | sì | 3 = Scuola, 4 = Demo, 5 = ITS, 6 = Azienda |
| `organization_email` | no | Email di riferimento del cliente |
| `reseller_email` | no | Email del rivenditore, se presente |
| `license_code` | sì | Codice univoco della licenza |
| `duration_days` | sì | Durata in giorni (365, 1095, 1825); 0 = illimitata. Solo informativo |
| `activation_date` | sì | Data di inizio validità, formato AAAA-MM-GG |
| `expiration_date` | no | Data di fine validità, formato AAAA-MM-GG; `null` = licenza illimitata |

### 3.3 Dati da salvare

Tabella **`organizations`**

| Colonna | Tipo | Note |
|---|---|---|
| `id` | intero, chiave primaria | interno |
| `organization_code` | stringa, UNIQUE | chiave di collegamento con Keycloak |
| `name` | stringa | |
| `type` | intero | codice Nexus (vedi 3.2) |
| `contact_email` | stringa, nullable | |
| `reseller_email` | stringa, nullable | |
| `created_at`, `updated_at` | datetime | |

Tabella **`organization_licenses`** (un'organizzazione può avere più licenze nel tempo, ad esempio con i rinnovi)

| Colonna | Tipo | Note |
|---|---|---|
| `id` | intero, chiave primaria | |
| `organization_id` | intero, FK verso `organizations` | |
| `license_code` | stringa, UNIQUE | |
| `duration_days` | intero | 0 = illimitata |
| `activation_date` | data | come ricevuta da Nexus |
| `expiration_date` | data, nullable | come ricevuta da Nexus; NULL = illimitata |
| `created_at` | datetime | |

### 3.4 Logica

1. Verifica `X-Nexus-Key`: se non è valida rispondi `401`.
2. Verifica i campi obbligatori e il formato delle date: se ci sono errori rispondi `422`.
3. Cerca l'organizzazione per `organization_code`: se non esiste la crei, se esiste aggiorni nome, tipo ed email.
4. Cerca la licenza per `license_code`:
   - se non esiste, la crei collegata all'organizzazione;
   - se esiste già sulla stessa organizzazione, non modifichi nulla e rispondi comunque `200` (è un reinvio: l'endpoint deve poter ricevere lo stesso messaggio più volte senza creare duplicati);
   - se esiste su un'altra organizzazione, rispondi `409` e non modifichi nulla.
5. Esegui i passi 3 e 4 in un'unica transazione.
6. Rispondi entro pochi secondi; non eseguire operazioni lente nella stessa richiesta.

Le licenze arrivano già attive: **non** devi chiamare nessun endpoint di attivazione verso Nexus.

### 3.5 Risposte

| Caso | Codice HTTP | Corpo |
|---|---|---|
| Salvato o reinvio | 200 | `{ "status": "OK", "organization_code": "...", "license_code": "..." }` |
| Chiave mancante o errata | 401 | `{ "status": "KO", "message": "Unauthorized" }` |
| Licenza già usata da un'altra organizzazione | 409 | `{ "status": "KO", "message": "..." }` |
| Dati non validi | 422 | `{ "status": "KO", "message": "..." }` |
| Errore interno | 500 | `{ "status": "KO", "message": "..." }` |

## 4. Parte B – Login e autorizzazione

### 4.1 Dati del nostro Keycloak

| Voce | Valore |
|---|---|
| Server | `https://idp.metareality.it` |
| Realm | `carrarolab_prod` |
| Configurazione OIDC | `https://idp.metareality.it/realms/carrarolab_prod/.well-known/openid-configuration` |
| Issuer (`iss`) | `https://idp.metareality.it/realms/carrarolab_prod` |
| Login | `https://idp.metareality.it/realms/carrarolab_prod/protocol/openid-connect/auth` |
| Token | `https://idp.metareality.it/realms/carrarolab_prod/protocol/openid-connect/token` |
| Userinfo | `https://idp.metareality.it/realms/carrarolab_prod/protocol/openid-connect/userinfo` |
| Logout | `https://idp.metareality.it/realms/carrarolab_prod/protocol/openid-connect/logout` |
| Chiavi pubbliche (JWKS) | `https://idp.metareality.it/realms/carrarolab_prod/protocol/openid-connect/certs` |
| `client_id` | `portale-metareality-prod` |
| `client_secret` | ti arriva separatamente |

### 4.2 Autenticazione

- Usa il flusso OIDC standard **Authorization Code + PKCE** con una libreria OIDC consolidata per il tuo linguaggio o framework. Non scrivere a mano la gestione dei token.
- L'utente viene reindirizzato alla pagina di login di Keycloak e torna sulla tua piattaforma all'URL di callback che ci comunicherai.
- Verifica sempre il token lato server con le chiavi pubbliche (JWKS). Tienile in cache, senza scaricarle a ogni richiesta.
- Controlla:
  - firma RS256;
  - scadenza (`exp`);
  - emittente: `iss` deve essere `https://idp.metareality.it/realms/carrarolab_prod`;
  - client: `azp` deve essere uguale al tuo `client_id`.

### 4.3 Dati dell'utente

Li trovi nei claim dell'ID token o nella risposta di `userinfo`:

| Claim | Significato |
|---|---|
| `sub` | Id univoco e stabile dell'utente in Keycloak |
| `preferred_username` | Username |
| `email`, `given_name`, `family_name` | Email, nome, cognome |
| `role` | Ruolo dell'utente (es. `user`, `teacher`) |
| `organization_code` | Codice dell'organizzazione dell'utente |
| `organization_type`, `licence_code` | Informativi, possono mancare |

### 4.4 Regola di autorizzazione

> **Nota di attuazione (27/11/2026)** — su richiesta dell'Ing. Facchetti via
> mail ("Non riesco ad attivare l'API per l'attivazione delle organizzazioni,
> apri temporaneamente l'accesso a tutte le organizzazioni, valuteremo poi se
> implementare questo controllo"), la condizione **2** (licenza
> dell'organizzazione) è **temporaneamente sospesa** nel server: entra qualunque
> organizzazione. La condizione **1** (ruoli ammessi: `user`, `teacher`,
> `redazione` — mai `admin`) resta attiva. Per ripristinare il regime completo:
> variabile d'ambiente `NEXUS_CONTROLLO_LICENZE=1`.

> **Nota di attuazione (30/11/2026) — l'account personale e il pannello della
> redazione.** Il pannello si apre ancora con la password comune. Il server sa
> già aprirlo anche a chi è entrato con Keycloak e ha il ruolo `redazione`, ma
> la cosa è **spenta di default**: si accende con `REDAZIONE_CON_ACCOUNT=1` e,
> volendo, si restringe ai soli nomi utente elencati in
> `REDAZIONE_ACCOUNT_AMMESSI` (separati da virgola). Motivo della prudenza: il
> ruolo viene cercato in tutti i client di Keycloak, anche quelli delle altre
> piattaforme, quindi prima di accendere va deciso con Carraro Lab chi ha quel
> ruolo. Con l'interruttore spento il ruolo `redazione` porta solo alla pagina
> del pannello, che chiede comunque la password. Il cerchietto in alto a destra
> del pannello mostra le iniziali dell'account personale (una R se si è entrati
> con la sola password comune). Collaudo: `node scripts/test-sso.js`.

Un utente autenticato può entrare **solo se entrambe** queste condizioni sono vere:

1. `role` vale `user` oppure `teacher`;
2. in `organizations` esiste un'organizzazione con lo stesso `organization_code` che ha almeno una licenza valida, cioè una riga di `organization_licenses` con `activation_date` minore o uguale a oggi e `expiration_date` NULL oppure maggiore o uguale a oggi.

Se una delle due condizioni non è rispettata:

- non far entrare l'utente e mostra un messaggio chiaro (es. "Il tuo account non è abilitato a questa piattaforma. Contatta il tuo referente.");
- non creare né aggiornare il suo record;
- se il record esiste già da un accesso precedente, non cancellarlo: semplicemente non consentire l'accesso.

Ripeti il controllo a ogni login: la licenza di un'organizzazione può scadere.

### 4.5 Salvataggio dell'utente

Se l'utente è autorizzato, fai un upsert nella tua tabella utenti usando come chiave **`sub`** (non l'email, che può cambiare):

| Colonna | Origine |
|---|---|
| `keycloak_id` (UNIQUE) | `sub` |
| `username` | `preferred_username` |
| `email` | `email` |
| `first_name`, `last_name` | `given_name`, `family_name` |
| `role` | `role` |
| `organization_id` | id dell'organizzazione trovata tramite `organization_code` |
| `last_login_at` | data e ora del login |

Aggiorna `role` e `organization_id` a ogni login, perché possono cambiare.

### 4.6 Logout

Chiudi la sessione locale e reindirizza l'utente all'endpoint di logout di Keycloak, passando `id_token_hint` e `post_logout_redirect_uri`.

## 5. Configurazione

Variabili d'ambiente del server (nomi indicativi, adattali alle convenzioni del tuo progetto):

| Variabile | Valore |
|---|---|
| `NEXUS_API_KEY` | chiave per l'endpoint della Parte A (te la comunichiamo noi) |
| `KEYCLOAK_ISSUER` | `https://idp.metareality.it/realms/carrarolab_prod` |
| `KEYCLOAK_CLIENT_ID` | `portale-metareality-prod` |
| `KEYCLOAK_CLIENT_SECRET` | ti arriva separatamente |
| `KEYCLOAK_REDIRECT_URI` | URL di callback della tua piattaforma |
| `KEYCLOAK_POST_LOGOUT_REDIRECT_URI` | URL a cui tornare dopo il logout |

Questi valori non vanno salvati nel repository: per le variabili sensibili usa un file `.env` escluso dal controllo di versione o il sistema di segreti del tuo hosting.

## 6. Test di accettazione

Parte A – endpoint:

1. Chiamata senza `X-Nexus-Key` o con chiave errata: risposta `401`, nessun dato salvato.
2. Chiamata valida con organizzazione nuova: risposta `200`, create una riga in `organizations` e una in `organization_licenses`.
3. Stessa chiamata ripetuta: risposta `200`, nessun duplicato.
4. Nuova licenza per un'organizzazione esistente: risposta `200`, l'organizzazione ha due licenze.
5. Stesso `license_code` con un altro `organization_code`: risposta `409`, nessuna modifica.
6. Campo obbligatorio mancante o data non valida: risposta `422`.
7. `expiration_date` = `null`: licenza salvata come illimitata.

Parte B – login:

1. Utente con `role` = `user` e organizzazione con licenza valida: accesso consentito e record utente creato.
2. Lo stesso utente al secondo login: accesso consentito e record aggiornato, nessun duplicato.
3. Utente con `role` diverso da `user` e `teacher`: accesso negato, nessun record creato.
4. Utente la cui organizzazione non è in `organizations`: accesso negato.
5. Utente la cui organizzazione ha solo licenze scadute: accesso negato.
6. Token con `azp` diverso dal tuo `client_id` o con firma non valida: rifiutato.
7. Logout: sessione chiusa sia sulla piattaforma sia su Keycloak.

Per i test useremo insieme un'organizzazione demo (`organization_type` = 4).

## 7. Cosa ti forniamo e cosa ci serve da te

Ti forniamo:

- il `client_secret` del tuo client Keycloak (su un canale separato);
- `NEXUS_API_KEY` (su un canale separato);
- uno o più utenti di prova e un'organizzazione demo.

Ci serve da te:

- conferma dell'URL di produzione dell'endpoint della Parte A (`https://portale.metareality.it/api/nexus/organizations`) ed eventuale URL di test;
- gli URL di callback del login e di ritorno dopo il logout (test e produzione, compresi eventuali indirizzi `http://localhost` per lo sviluppo);
- conferma quando l'endpoint è pronto, per fare una prova di invio dalla nostra parte.
