// Strumenti GLB per il download dei progetti.
// I modelli ottimizzati per il viewer usano EXT_mesh_gpu_instancing (container, boe,
// alberi ripetuti): three.js la renderizza, ma Blender e molti altri software la
// IGNORANO — il modello scaricato appariva "spoglio", con soli segnaposto vuoti.
// blenderFriendlyGlb espande ogni istanza in un nodo vero (la geometria resta
// condivisa: il file cresce di poco) e rimuove l'estensione.
const { NodeIO } = require('@gltf-transform/core');
const { ALL_EXTENSIONS } = require('@gltf-transform/extensions');

const _io = new NodeIO().registerExtensions(ALL_EXTENSIONS);

async function blenderFriendlyGlb(buf) {
  const doc = await _io.readBinary(new Uint8Array(buf));
  let espanse = 0;
  for (const node of doc.getRoot().listNodes()) {
    const inst = node.getExtension('EXT_mesh_gpu_instancing');
    if (!inst) continue;
    const mesh = node.getMesh();
    const t = inst.getAttribute('TRANSLATION');
    const r = inst.getAttribute('ROTATION');
    const s = inst.getAttribute('SCALE');
    const count = (t || r || s) ? (t || r || s).getCount() : 0;
    for (let i = 0; i < count; i++) {
      const child = doc.createNode((node.getName() || 'ist') + '_' + i).setMesh(mesh);
      if (t) child.setTranslation(t.getElement(i, []));
      if (r) child.setRotation(r.getElement(i, []));
      if (s) child.setScale(s.getElement(i, []));
      node.addChild(child);
    }
    node.setMesh(null);
    node.setExtension('EXT_mesh_gpu_instancing', null);
    espanse += count;
  }
  if (!espanse) return null;   // niente istanze: meglio il file originale, byte per byte
  for (const ext of doc.getRoot().listExtensionsUsed()) if (ext.extensionName === 'EXT_mesh_gpu_instancing') ext.dispose();
  const out = await _io.writeBinary(doc);
  return { buf: Buffer.from(out), espanse };
}

module.exports = { blenderFriendlyGlb };
