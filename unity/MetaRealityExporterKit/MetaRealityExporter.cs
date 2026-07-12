// MetaRealityExporter.cs
// UN CLICK, UN FILE: esporta un progetto Spatial verso la piattaforma MetaReality.
//
// Uso: Tools ▸ Esporta per MetaReality  →  salvi un file .zip già pronto.
// Nella piattaforma: apri il progetto in editor ▸ colonna Tools ▸ "Importa da Unity".
//
// COSA FINISCE NELLO ZIP
//   - <scena>.glb              l'ambiente (via UnityGLTF)
//   - unity-interactables.json i componenti SpatialInteractable (se presenti)
//   - unity-quests.json        SpatialQuest + zone-trigger (se presenti)
//   - LEGGIMI-IMPORT.txt       promemoria dei passi
//
// COSA ESPORTA NEL GLB (in quest'ordine di priorità)
//   1. il GameObject radice chiamato "EXPORT" (consigliato: crea un empty EXPORT
//      e metti dentro tutti gli oggetti fisici della scena)
//   2. se non c'è: la selezione corrente
//   3. se non c'è nulla di selezionato: tutti i root attivi della scena
//
// NB personaggi animati: prima usa Tools ▸ Combina Skinned Mesh, poi tienili
// dentro EXPORT come il resto (o esportali come GLB separati e aggiungili allo zip).

using System;
using System.IO;
using System.Linq;
using System.Text;
using UnityEditor;
using UnityEditor.SceneManagement;
using UnityEngine;

public static class MetaRealityExporter
{
    [MenuItem("Tools/Esporta per MetaReality", false, 1)]
    public static void ExportAll()
    {
        string sceneName = Sanitize(EditorSceneManager.GetActiveScene().name);
        string desktop = Environment.GetFolderPath(Environment.SpecialFolder.Desktop);
        string zipPath = EditorUtility.SaveFilePanel(
            "Salva l'export per MetaReality (un unico file)",
            desktop, "metareality-" + sceneName, "zip");
        if (string.IsNullOrEmpty(zipPath)) return;

        // cartella di lavoro accanto allo zip (poi viene zippata e rimossa)
        string workDir = Path.Combine(Path.GetDirectoryName(zipPath),
            Path.GetFileNameWithoutExtension(zipPath) + "_tmp");
        if (Directory.Exists(workDir)) Directory.Delete(workDir, true);
        Directory.CreateDirectory(workDir);

        int nIa = SpatialInteractableExporter.ExportToPath(Path.Combine(workDir, "unity-interactables.json"));
        int nQ = SpatialQuestExporter.ExportToPath(Path.Combine(workDir, "unity-quests.json"));

        string rootLabel;
        Transform[] roots = ResolveRoots(out rootLabel);
        string glbErr = null;
        bool glbOk = roots.Length > 0 && TryExportGlb(roots, workDir, sceneName, out glbErr);
        if (roots.Length == 0) glbErr = "nessun oggetto da esportare";

        File.WriteAllText(Path.Combine(workDir, "LEGGIMI-IMPORT.txt"),
            Leggimi(sceneName, nIa, nQ, glbOk), new UTF8Encoding(false));

        // zip automatico; se non riesce resta la cartella (da comprimere a mano)
        string zipErr;
        bool zipOk = TryZipFolder(workDir, zipPath, out zipErr);
        if (zipOk) Directory.Delete(workDir, true);

        var sb = new StringBuilder();
        sb.Append(glbOk ? "OK  ambiente " + sceneName + ".glb (" + rootLabel + ")\n"
                        : "NO  GLB non esportato (" + (glbErr ?? "?") + ")\n" +
                          "    Fallo a mano: click destro sull'oggetto ▸ UnityGLTF ▸ Export selected as GLB\n");
        sb.Append(nIa >= 0 ? "OK  " + nIa + " interactable\n" : "--  nessun interactable nella scena\n");
        sb.Append(nQ >= 0 ? "OK  " + nQ + " quest\n" : "--  nessuna quest nella scena\n");
        sb.Append("\n");
        if (zipOk)
            sb.Append("FILE PRONTO:\n" + zipPath +
                      "\n\nNella piattaforma: apri il progetto in editor ▸ colonna Tools ▸ \"Importa da Unity\".");
        else
            sb.Append("Zip automatico non riuscito (" + (zipErr ?? "?") + "):\n" +
                      "comprimi a mano la cartella\n" + workDir);

        Debug.Log("[MetaReality] " + sb.ToString().Replace("\n", " | "));
        EditorUtility.DisplayDialog("Esporta per MetaReality", sb.ToString(), "OK");
        EditorUtility.RevealInFinder(zipOk ? zipPath : workDir);
    }

    // Cosa esportare nel GLB: 1) l'empty radice "EXPORT", 2) la selezione, 3) tutta la scena
    private static Transform[] ResolveRoots(out string label)
    {
        var sceneRoots = EditorSceneManager.GetActiveScene().GetRootGameObjects();
        var export = sceneRoots.FirstOrDefault(g =>
            g.name.Trim().Equals("EXPORT", StringComparison.OrdinalIgnoreCase));
        if (export != null) { label = "dall'empty EXPORT"; return new[] { export.transform }; }
        if (Selection.transforms != null && Selection.transforms.Length > 0)
        { label = "dalla selezione"; return Selection.transforms; }
        label = "tutta la scena attiva";
        return sceneRoots.Where(g => g.activeInHierarchy).Select(g => g.transform).ToArray();
    }

    // Esporta i root in GLB via UnityGLTF SENZA riferimento diretto al package
    // (reflection: questo script compila anche se UnityGLTF non è installato).
    private static bool TryExportGlb(Transform[] roots, string dir, string fileName, out string err)
    {
        err = null;
        try
        {
            Type exporterType = FindType("UnityGLTF.GLTFSceneExporter");
            if (exporterType == null) { err = "package UnityGLTF non installato"; return false; }

            // Le versioni di UnityGLTF differiscono: ExportContext (recenti) o ExportOptions (vecchie)
            object settings = null;
            Type settingsType = FindType("UnityGLTF.ExportContext") ?? FindType("UnityGLTF.ExportOptions");
            if (settingsType != null)
                foreach (var c in settingsType.GetConstructors())
                    if (c.GetParameters().Length == 0) { settings = c.Invoke(null); break; }

            object exporter = null;
            foreach (var c in exporterType.GetConstructors())
            {
                var ps = c.GetParameters();
                if (ps.Length == 2 && ps[0].ParameterType == typeof(Transform[]) &&
                    settings != null && ps[1].ParameterType.IsInstanceOfType(settings))
                { exporter = c.Invoke(new object[] { roots, settings }); break; }
            }
            if (exporter == null) { err = "versione UnityGLTF non compatibile con l'export automatico"; return false; }

            var save = exporterType.GetMethod("SaveGLB", new[] { typeof(string), typeof(string) });
            if (save == null) { err = "metodo SaveGLB non trovato"; return false; }
            save.Invoke(exporter, new object[] { dir, fileName });
            return File.Exists(Path.Combine(dir, fileName + ".glb"));
        }
        catch (Exception e)
        {
            err = (e.InnerException ?? e).Message;
            return false;
        }
    }

    // Zippa la cartella con System.IO.Compression via reflection (nessuna
    // dipendenza a compile-time: su qualche configurazione l'assembly manca
    // e in quel caso si comprime a mano — il resto funziona comunque).
    private static bool TryZipFolder(string dir, string zipPath, out string err)
    {
        err = null;
        try
        {
            Type zt = FindType("System.IO.Compression.ZipFile");
            if (zt == null)
            {
                try { System.Reflection.Assembly.Load("System.IO.Compression.FileSystem"); } catch { }
                zt = FindType("System.IO.Compression.ZipFile");
            }
            if (zt == null) { err = "libreria zip non disponibile"; return false; }
            var m = zt.GetMethod("CreateFromDirectory", new[] { typeof(string), typeof(string) });
            if (m == null) { err = "CreateFromDirectory non trovato"; return false; }
            if (File.Exists(zipPath)) File.Delete(zipPath);
            m.Invoke(null, new object[] { dir, zipPath });
            return File.Exists(zipPath);
        }
        catch (Exception e)
        {
            err = (e.InnerException ?? e).Message;
            return false;
        }
    }

    private static string Leggimi(string sceneName, int nIa, int nQ, bool glbOk)
    {
        var sb = new StringBuilder();
        sb.AppendLine("EXPORT METAREALITY — scena \"" + sceneName + "\" — " + DateTime.Now.ToString("dd/MM/yyyy HH:mm"));
        sb.AppendLine();
        sb.AppendLine("PER IMPORTARE NELLA PIATTAFORMA:");
        sb.AppendLine("  1. dashboard MetaReality ▸ Nuovo progetto ▸ apri l'Editor");
        sb.AppendLine("  2. colonna Tools ▸ \"Importa da Unity\" ▸ scegli questo zip");
        sb.AppendLine("  3. sistema entrance point e luci, verifica le posizioni su 2-3 punti");
        sb.AppendLine("  4. Salva ▸ metti lo stato su Pubblico");
        sb.AppendLine();
        sb.AppendLine("Contenuto:");
        if (glbOk) sb.AppendLine("  - " + sceneName + ".glb : l'ambiente 3D");
        else sb.AppendLine("  - (GLB ambiente NON esportato: fallo a mano con UnityGLTF e aggiungilo allo zip)");
        if (nIa >= 0) sb.AppendLine("  - unity-interactables.json : " + nIa + " interactable");
        if (nQ >= 0) sb.AppendLine("  - unity-quests.json : " + nQ + " quest con zone-trigger");
        sb.AppendLine();
        sb.AppendLine("Logiche complesse (oggetti che si accendono, quiz)? Dal repo piattaforma:");
        sb.AppendLine("  node tools/parse_actions.js <scena.unity> unity-actions.json");
        sb.AppendLine("  node tools/parse_quiz.js    <scena.unity> unity-quiz.json");
        sb.AppendLine("e importa anche quei JSON con lo stesso pulsante \"Importa da Unity\".");
        return sb.ToString();
    }

    private static Type FindType(string fullName)
    {
        foreach (var asm in AppDomain.CurrentDomain.GetAssemblies())
        {
            var t = asm.GetType(fullName);
            if (t != null) return t;
        }
        return null;
    }

    private static string Sanitize(string s)
    {
        if (string.IsNullOrEmpty(s)) return "scena";
        foreach (char c in Path.GetInvalidFileNameChars()) s = s.Replace(c, '-');
        return s.Replace(' ', '-');
    }
}
