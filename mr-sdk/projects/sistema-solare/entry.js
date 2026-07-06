// ─────────────────────────────────────────────────────────────────────────
// Mini Sistema Solare — progetto custom di RIFERIMENTO per l'SDK MetaReality.
//
// Mostra le regole del contratto (vedi docs/SDK-PROGETTI-CUSTOM.md):
//  • NON importa three: usa SOLO ctx.THREE (istanza condivisa della piattaforma).
//  • createScene(ctx) ritorna { root, update, colliders, entrances, dispose }.
//  • Tutto vive dentro la closure (niente window.*, niente listener globali).
//  • Legge i parametri da ctx.settings (con fallback): è "parametrico".
//  • update(dt) muove SOLO i propri oggetti, SENZA allocare nel loop.
//  • La piattaforma possiede camera/renderer/luci/VR: qui non si toccano.
// Procedurale al 100% (nessun GLB): è anche il test più pulito del runtime.
// ─────────────────────────────────────────────────────────────────────────

export function createScene(ctx) {
  const THREE = ctx.THREE;
  const S = ctx.settings || {};

  // — Parametri (sempre letti con fallback) ----------------------------------
  const velocita   = S.velocita     ?? 1;     // moltiplicatore velocità orbitale
  const numPianeti = Math.max(1, Math.min(9, Math.round(S.numPianeti ?? 6)));
  const scala      = S.scala        ?? 1;     // dimensione complessiva del sistema
  const mostraOrbite = S.mostraOrbite !== false;

  const root = new THREE.Group();
  root.name = 'mini-sistema-solare';

  const CY = 3.0;            // il sistema "fluttua" a 3 m: lo guardi camminando sotto/attorno
  const palette = [0x9aa7b4, 0xe3a14e, 0x4a90e2, 0xd9534f, 0xe6b800, 0xc69a6b, 0x6fcf97, 0x56ccf2, 0xb07de0];
  const _keep = [];         // risorse da liberare in dispose()

  // — Sfondo "spazio" (l'host ha cielo azzurro; il progetto NON tocca scene.background) --
  {
    const sg = new THREE.SphereGeometry(140, 24, 16);
    const sm = new THREE.MeshBasicMaterial({ color: 0x05060d, side: THREE.BackSide, depthWrite: false });
    root.add(new THREE.Mesh(sg, sm)); _keep.push(sg, sm);
  }

  // — Stelle di sfondo (Points) ----------------------------------------------
  {
    const N = 700, pos = new Float32Array(N * 3);
    let seed = 1234567;                         // PRNG deterministico (niente Math.random nel bundle)
    const rnd = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x7fffffff; };
    for (let i = 0; i < N; i++) {
      const u = rnd() * 2 - 1, a = rnd() * Math.PI * 2, r = 60 + rnd() * 40;
      const s = Math.sqrt(1 - u * u);
      pos[i * 3] = Math.cos(a) * s * r; pos[i * 3 + 1] = Math.abs(u) * r * 0.6 + 4; pos[i * 3 + 2] = Math.sin(a) * s * r;
    }
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    const m = new THREE.PointsMaterial({ color: 0xffffff, size: 0.5, sizeAttenuation: true, transparent: true, opacity: 0.85 });
    root.add(new THREE.Points(g, m)); _keep.push(g, m);
  }

  // — Sole (auto-illuminato) + una luce puntiforme che illumina i pianeti -----
  const sunGeo = new THREE.SphereGeometry(1.1 * scala, 32, 24);
  const sunMat = new THREE.MeshStandardMaterial({ color: 0xffd24d, emissive: 0xff9b00, emissiveIntensity: 1.6, roughness: 1 });
  const sun = new THREE.Mesh(sunGeo, sunMat);
  sun.position.set(0, CY, 0);
  root.add(sun); _keep.push(sunGeo, sunMat);
  const sunLight = new THREE.PointLight(0xfff1c2, 2.2, 80, 1.4);
  sunLight.position.set(0, CY, 0);
  root.add(sunLight);

  // — Pianeti su pivot orbitali + anelli d'orbita ----------------------------
  const planets = [];        // { pivot, mesh, speed }
  const planetGeo = new THREE.SphereGeometry(1, 20, 16);  // geometria condivisa, scalata per pianeta
  _keep.push(planetGeo);
  for (let i = 0; i < numPianeti; i++) {
    const r = (3 + i * 1.5) * scala;                       // raggio orbitale crescente
    const size = (0.28 + (i % 3) * 0.12) * scala;
    const mat = new THREE.MeshStandardMaterial({ color: palette[i % palette.length], roughness: 0.65, metalness: 0.05 });
    _keep.push(mat);
    const mesh = new THREE.Mesh(planetGeo, mat);
    mesh.scale.setScalar(size);
    mesh.position.set(r, 0, 0);

    const pivot = new THREE.Group();
    pivot.position.set(0, CY, 0);
    pivot.rotation.y = (i * 2.39996);                       // angolo di partenza sfalsato (angolo aureo)
    pivot.add(mesh);
    root.add(pivot);

    // velocità ~ 1/√r (più vicino = più veloce, come Keplero): didattico
    planets.push({ pivot, mesh, speed: 0.6 / Math.sqrt(r) });

    if (mostraOrbite) {                                     // anello d'orbita (LineLoop)
      const seg = 96, op = new Float32Array(seg * 3);
      for (let k = 0; k < seg; k++) { const a = (k / seg) * Math.PI * 2; op[k * 3] = Math.cos(a) * r; op[k * 3 + 1] = 0; op[k * 3 + 2] = Math.sin(a) * r; }
      const og = new THREE.BufferGeometry(); og.setAttribute('position', new THREE.BufferAttribute(op, 3));
      const om = new THREE.LineBasicMaterial({ color: 0x6c7a89, transparent: true, opacity: 0.4 });
      const ring = new THREE.LineLoop(og, om); ring.position.set(0, CY, 0);
      root.add(ring); _keep.push(og, om);
    }
  }

  // — Pavimento camminabile (collider) ---------------------------------------
  const floorGeo = new THREE.CircleGeometry(22, 64);
  const floorMat = new THREE.MeshStandardMaterial({ color: 0x121826, roughness: 1, metalness: 0 });
  const floor = new THREE.Mesh(floorGeo, floorMat);
  floor.rotation.x = -Math.PI / 2;
  floor.receiveShadow = true;
  root.add(floor); _keep.push(floorGeo, floorMat);

  // — Etichetta-titolo 3D (CanvasTexture, niente DOM) -------------------------
  {
    const cv = document.createElement('canvas'); cv.width = 1024; cv.height = 256;
    const g = cv.getContext('2d');
    g.fillStyle = 'rgba(0,0,0,0)'; g.fillRect(0, 0, cv.width, cv.height);
    g.fillStyle = '#eaf2ff'; g.textAlign = 'center'; g.font = 'bold 92px Segoe UI, system-ui, sans-serif';
    g.fillText('Mini Sistema Solare', cv.width / 2, 110);
    g.fillStyle = '#9fb3cc'; g.font = '40px Segoe UI, system-ui, sans-serif';
    g.fillText(numPianeti + ' pianeti · velocità ×' + velocita.toFixed(1), cv.width / 2, 180);
    const tex = new THREE.CanvasTexture(cv); tex.colorSpace = THREE.SRGBColorSpace;
    const lm = new THREE.MeshBasicMaterial({ map: tex, transparent: true, depthWrite: false });
    const label = new THREE.Mesh(new THREE.PlaneGeometry(6, 1.5), lm);
    label.position.set(0, CY + (3.2 * scala), 0);
    root.add(label); _keep.push(tex, lm, label.geometry);
    // il titolo guarda sempre il giocatore (billboard) — aggiornato in update
    label.userData.billboard = true;
    planets._label = label;
  }

  // — Loop: ruota i pivot (niente allocazioni qui) ---------------------------
  const _v = new THREE.Vector3();   // riutilizzato per il billboard
  function update(dt) {
    for (let i = 0; i < planets.length; i++) {
      planets[i].pivot.rotation.y += planets[i].speed * velocita * dt;
      planets[i].mesh.rotation.y  += dt * 0.4;
    }
    sun.rotation.y += dt * 0.05;
    // il titolo si orienta verso il giocatore
    const label = planets._label;
    if (label && ctx.avatar) { ctx.avatar.getWorldPosition(_v); label.lookAt(_v.x, label.position.y, _v.z); }   // billboard, niente alloc
  }

  // — Spawn + collider per la piattaforma ------------------------------------
  const entrances = [{ position: [0, 0, 17], yaw: 0, radius: 1.5 }];   // a z=+17, yaw 0 = guarda verso -z, cioè il sistema al centro
  const colliders = [floor];

  // — Oggetti EDITABILI col gizmo (l'autore li piazza, in editor li si riposiziona) --
  // Ogni editable: { id, object (già in root, con userData.editId), label, kind }.
  // L'host riapplica le pose salvate (sceneConfig.customEdits) dopo ogni build.
  const editables = [];
  {
    const sondaGeo = new THREE.SphereGeometry(0.4, 16, 12); _keep.push(sondaGeo);
    const places = [[-8, 1.3, 6], [9, 1.3, 5], [0, 1.3, -9]];
    for (let i = 0; i < places.length; i++) {
      const m = new THREE.MeshStandardMaterial({ color: 0xbfe3ff, emissive: 0x274a66, emissiveIntensity: 0.5, roughness: 0.4, metalness: 0.3 }); _keep.push(m);
      const o = new THREE.Mesh(sondaGeo, m); o.position.set(places[i][0], places[i][1], places[i][2]);
      o.userData.editId = 'sonda#' + i;
      root.add(o);
      editables.push({ id: 'sonda#' + i, object: o, label: 'Sonda ' + (i + 1), kind: 'sonda' });
    }
  }

  // (Niente UI custom: i parametri regolabili sono i `settings` del manifest,
  //  resi automaticamente dall'editor. Per UI 3D oltre i settings → §7.5 del contratto.)

  // — Pulizia ----------------------------------------------------------------
  function dispose() {
    for (const r of _keep) { if (r && r.dispose) r.dispose(); }
  }

  // background: l'host imposta scene.background a questo colore (sfondo "spazio");
  // così l'azzurro di default dell'host non traspare (p.es. in vista aerea nell'editor).
  return { root, update, colliders, entrances, editables, dispose, background: 0x05060d };
}
