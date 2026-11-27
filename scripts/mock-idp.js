// Keycloak FINTO per i collaudi locali (usato da scripts/test-sso.js).
// Implementa il minimo indispensabile del protocollo OIDC (discovery, auth,
// token con verifica PKCE, JWKS, logout) per esercitare il flusso vero di
// server/sso.js senza il Keycloak di produzione, il cui client_secret arriva
// su canale separato. SOLO per i test: non va mai usato in produzione.
const http = require('http');
const crypto = require('crypto');
const jwt = require('jsonwebtoken');

function avvia(porta) {
  // Coppia di chiavi "ufficiale" del finto Keycloak + una chiave ESTRANEA per
  // simulare un tesserino con la firma sbagliata (test B6).
  const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const { privateKey: privataEstranea } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const KID = 'collaudo-1';
  const base = `http://127.0.0.1:${porta}`;
  const issuer = `${base}/realms/collaudo`;
  const P = '/realms/collaudo/protocol/openid-connect';

  let prossimoUtente = {};     // claims del prossimo "login", impostati dal test
  const codici = new Map();    // authorization code → { nonce, challenge, utente }
  const sessioni = new Map();  // access token → claims per la userinfo
  let logoutRicevuti = 0;

  const server = http.createServer((req, res) => {
    const u = new URL(req.url, base);
    const json = (code, o) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(o)); };

    if (u.pathname === '/realms/collaudo/.well-known/openid-configuration') {
      return json(200, {
        issuer,
        authorization_endpoint: issuer + '/protocol/openid-connect/auth',
        token_endpoint: issuer + '/protocol/openid-connect/token',
        userinfo_endpoint: issuer + '/protocol/openid-connect/userinfo',
        jwks_uri: issuer + '/protocol/openid-connect/certs',
        end_session_endpoint: issuer + '/protocol/openid-connect/logout',
        response_types_supported: ['code'],
        subject_types_supported: ['public'],
        id_token_signing_alg_values_supported: ['RS256'],
        token_endpoint_auth_methods_supported: ['client_secret_basic', 'client_secret_post'],
        grant_types_supported: ['authorization_code'],
        code_challenge_methods_supported: ['S256'],
      });
    }

    if (u.pathname === P + '/certs') {
      const jwk = publicKey.export({ format: 'jwk' });
      return json(200, { keys: [{ ...jwk, kid: KID, use: 'sig', alg: 'RS256' }] });
    }

    if (u.pathname === P + '/auth') {
      // La "pagina di login": nei collaudi l'utente è già deciso dal test,
      // quindi si torna subito al callback con l'authorization code.
      const code = crypto.randomBytes(16).toString('hex');
      codici.set(code, {
        nonce: u.searchParams.get('nonce'),
        challenge: u.searchParams.get('code_challenge'),
        utente: { ...prossimoUtente },
      });
      const back = new URL(u.searchParams.get('redirect_uri'));
      back.searchParams.set('code', code);
      back.searchParams.set('state', u.searchParams.get('state'));
      res.writeHead(302, { location: back.toString() });
      return res.end();
    }

    if (u.pathname === P + '/token' && req.method === 'POST') {
      let corpo = '';
      req.on('data', c => { corpo += c; });
      req.on('end', () => {
        const p = new URLSearchParams(corpo);
        const dati = codici.get(p.get('code'));
        if (!dati) return json(400, { error: 'invalid_grant' });
        codici.delete(p.get('code'));
        // Verifica PKCE come farebbe il Keycloak vero (S256 sul code_verifier).
        const atteso = crypto.createHash('sha256').update(p.get('code_verifier') || '').digest('base64url');
        if (atteso !== dati.challenge) return json(400, { error: 'invalid_grant', error_description: 'PKCE' });
        // _soloUserinfo: claims che NON finiscono nell'id_token ma solo nella
        // risposta della userinfo (come i mapper Keycloak "solo userinfo").
        const { _firmaSbagliata, _azp, _soloUserinfo, ...claims } = dati.utente;
        const idToken = jwt.sign(
          { iss: issuer, aud: 'portale-collaudo', azp: _azp || 'portale-collaudo', nonce: dati.nonce, ...claims },
          _firmaSbagliata ? privataEstranea : privateKey,
          { algorithm: 'RS256', keyid: KID, expiresIn: '5m' },
        );
        const accessToken = 'finto-' + crypto.randomBytes(8).toString('hex');
        sessioni.set(accessToken, { ...claims, ...(_soloUserinfo || {}) });
        return json(200, { access_token: accessToken, token_type: 'Bearer', expires_in: 300, id_token: idToken });
      });
      return;
    }

    if (u.pathname === P + '/userinfo') {
      const grezzo = (req.headers.authorization || '').replace(/^Bearer\s+/i, '');
      const dati = sessioni.get(grezzo);
      if (!dati) return json(401, { error: 'invalid_token' });
      return json(200, dati);
    }

    if (u.pathname === P + '/logout') {
      logoutRicevuti++;
      const dove = u.searchParams.get('post_logout_redirect_uri');
      if (dove) { res.writeHead(302, { location: dove }); return res.end(); }
      res.writeHead(200); return res.end('logout ok');
    }

    res.writeHead(404); res.end();
  });

  return new Promise(resolve => server.listen(porta, '127.0.0.1', () => resolve({
    issuer,
    clientId: 'portale-collaudo',
    clientSecret: 'segreto-finto-collaudo',
    setUtente: u => { prossimoUtente = u; },
    logoutRicevuti: () => logoutRicevuti,
    chiudi: () => server.close(),
  })));
}

module.exports = { avvia };
