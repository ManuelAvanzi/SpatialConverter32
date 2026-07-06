# Avatar terza persona

Due avatar realistici **Avaturn** (rig humanoid a 52 ossa, niente `mixamorig`), serviti
come file statici dal viewer (non da S3/R2) e caricati lazy quando l'utente attiva la
terza persona.

- `uomo.glb` — avatar maschile.
- `donna.glb` — avatar femminile.

Ognuno include 4 clip d'animazione proprie, mappate in `loadAvatar()` ai nomi logici
`idle` / `walk` / `run` / `jump` via regex (i nomi interni sono `uomo-cammina/corre/salta/idle`
e `ragazza-cammina/corre/idle/salta`).

Note tecniche:
- GLB **non compressi** (niente Meshopt/Draco): il `GLTFLoader` base li carica senza decoder.
- Texturizzati: i materiali hanno `.map`, quindi nessuna tinta runtime.
- La scelta uomo/donna è per-visitatore (modale alla pressione di "Terza persona",
  salvata in `localStorage`).
- Sono whitelistati in `.dockerignore` (`!viewer/avatar/uomo.glb`, `!viewer/avatar/donna.glb`):
  servono nel container, altrimenti in produzione darebbero 404.
