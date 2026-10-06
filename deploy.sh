#!/usr/bin/env bash

set -euo pipefail

cd "$(dirname "$0")"

echo "▶ Pull ultime modifiche da git..."
git pull --ff-only

# ── Spazio su disco (aggiunto 05/10/26: deploy fallito con "No space left on device",
#    disco saturato da immagini e build-cache accumulate dai deploy precedenti).
#    Sopra l'85% di uso: pulizia aggressiva PRIMA del build — la cache si ricrea,
#    un deploy rotto no. Il container in esecuzione non viene toccato.
echo "▶ Spazio su disco:"
df -h / | tail -1
USO=$(df --output=pcent / | tail -1 | tr -dc '0-9')
if [ "${USO:-0}" -ge 75 ]; then
  echo "▶ Disco al ${USO}%: pulizia Docker (immagini inutilizzate + cache di build)..."
  docker system prune -af || true
  docker builder prune -af || true
  df -h / | tail -1
fi

echo "▶ Rebuild + restart container..."

docker compose up -d --build

echo "▶ Pulizia immagini orfane (solo dangling, NON tutte)..."

docker image prune -f

echo "▶ Stato container:"
docker compose ps

echo "✅ Deploy completato. Health:"
sleep 3
docker inspect --format='{{.State.Health.Status}}' spatialconverter 2>/dev/null || echo "(healthcheck in avvio)"

# ── Certificato HTTPS (aggiunto 11/09/26: il cert Let's Encrypt era scaduto perche'
#    il rinnovo automatico non era mai stato attivato). Rinnova se in scadenza/scaduto,
#    ricarica nginx e ABILITA il timer cosi' non ricapita. Tutto best-effort: il deploy
#    dell'app non deve mai fallire per colpa del certificato.
echo "▶ Certificato HTTPS: rinnovo se necessario..."
sudo certbot renew --quiet || sudo certbot renew || true
sudo systemctl reload nginx 2>/dev/null || sudo nginx -s reload 2>/dev/null || true
sudo systemctl enable --now certbot.timer 2>/dev/null || true
echo "▶ Scadenza certificato attuale:"
(echo | openssl s_client -connect localhost:443 -servername portale.metareality.it 2>/dev/null | openssl x509 -noout -enddate) || true
# (file normalizzato LF l'11/09/2026 - non salvare con fine riga Windows)
