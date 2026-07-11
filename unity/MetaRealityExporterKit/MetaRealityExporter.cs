// MetaRealityExporter.cs
// UN SOLO CLICK per esportare un progetto Spatial verso la piattaforma MetaReality.
//
// Uso: Tools ▸ Esporta TUTTO per MetaReality
// Scrive in una cartella a scelta:
//   - unity-interactables.json   (i componenti SpatialInteractable)
//   - unity-quests.json          (SpatialQuest + zone-trigger delle task)
//   - <scena>.glb                (l'ambiente, via UnityGLTF: se hai una SELEZIONE
//                                 esporta quella, altrimenti tutti i root attivi)
//   - LEGGIMI-IMPORT.txt         (i passi per portare tutto sulla piattaforma)
//
// Poi: comprimi la cartella in .zip → piattaforma MetaReality → apri il progetto
// in editor → colonna Tools ▸ "Importa progetto (.zip)". Fine.
//
// NB personaggi animati: prima di esportare usa Tools ▸ Combina Skinned Mesh,
// poi esporta i personaggi come GLB separati (selezione + questo menu, o click
// destro ▸ UnityGLTF ▸ Export selected as GLB) e mettili nello stesso zip.

using System;
using System.IO;
using System.Linq;
using System.Text;
using UnityEditor;
using UnityEditor.SceneManagement;
using UnityEngine;

public static class MetaRealityExporter
{
    [MenuItem("Tools/Esporta TUTTO per MetaReality", false, 1)]
    public static void ExportAll()
    {
        string sceneName = Sanitize(EditorSceneManager.GetActiveScene().name);
        string desktop = Environment.GetFolderPath(Environment.SpecialFolder.Desktop);
        string dir = EditorUtility.SaveFolderPanel("Cartella di export per MetaReality", desktop, "metareality-" + sceneName);
        if (string.IsNullOrEmpty(dir)) return;
        Directory.CreateDirectory(dir);

        int nIa = SpatialInteractableExporter.ExportToPath(Path.Combine(dir, "unity-interactables.json"));
        int nQ = SpatialQuestExporter.ExportToPath(Path.Combine(dir, "unity-quests.json"));

        string glbErr;
        bool glbOk = TryExportGlb(dir, sceneName, out glbErr);

        File.WriteAllText(Path.Combine(dir, "LEGGIMI-IMPORT.txt"),
            Leggimi(sceneName, nIa, nQ, glbOk), new UTF8Encoding(false));

        var sb = new StringBuilder();
        sb.Append(nIa >= 0 ? "OK  " + nIa + " interactable\n" : "--  nessun interactable nella scena\n");
        sb.Append(nQ >= 0 ? "OK  " + nQ + " quest (con zone-trigger)\n" : "--  nessuna quest nella scena\n");
        if (glbOk) sb.Append("OK  ambiente " + sceneName + ".glb\n");
        else
        {
            sb.Append("NO  GLB automatico non riuscito");
            if (!string.IsNullOrEmpty(glbErr)) sb.Append(" (" + glbErr + ")");
            sb.Append("\n    Esporta l'ambiente a mano: seleziona il GameObject radice,\n" +
                      "    click destro ▸ UnityGLTF ▸ Export selected as GLB, salva nella stessa cartella.\n");
        }
        sb.Append("\nProssimo passo: comprimi la cartella in .zip e nella piattaforma\n" +
                  "apri il progetto in editor ▸ colonna Tools ▸ Importa progetto (.zip).");

        Debug.Log("[MetaReality] Export completato in " + dir + "\n" + sb);
        EditorUtility.DisplayDialog("Esporta per MetaReality", "Cartella:\n" + dir + "\n\n" + sb, "OK");
        EditorUtility.RevealInFinder(dir);
    }

    // Esporta l'ambiente in GLB via UnityGLTF SENZA riferimento diretto al package
    // (reflection: questo script compila anche se UnityGLTF non è installato).
    // Con una selezione attiva esporta quella; altrimenti tutti i root attivi della scena.
    private static bool TryExportGlb(string dir, string fileName, out string err)
    {
        err = null;
        try
        {
            Type exporterType = FindType("UnityGLTF.GLTFSceneExporter");
            if (exporterType == null) { err = "package UnityGLTF non installato"; return false; }

            Transform[] roots = (Selection.transforms != null && Selection.transforms.Length > 0)
                ? Selection.transforms
                : EditorSceneManager.GetActiveScene().GetRootGameObjects()
                    .Where(g => g.activeInHierarchy).Select(g => g.transform).ToArray();
            if (roots.Length == 0) { err = "nessun oggetto attivo da esportare"; return false; }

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

    private static string Leggimi(string sceneName, int nIa, int nQ, bool glbOk)
    {
        var sb = new StringBuilder();
        sb.AppendLine("EXPORT METAREALITY — scena \"" + sceneName + "\" — " + DateTime.Now.ToString("dd/MM/yyyy HH:mm"));
        sb.AppendLine();
        sb.AppendLine("Contenuto della cartella:");
        if (glbOk) sb.AppendLine("  - " + sceneName + ".glb : l'ambiente 3D");
        else sb.AppendLine("  - (GLB ambiente DA ESPORTARE A MANO: click destro sul GameObject radice ▸ UnityGLTF ▸ Export selected as GLB, salvalo qui)");
        if (nIa >= 0) sb.AppendLine("  - unity-interactables.json : " + nIa + " interactable (testi, raggi, posizioni)");
        if (nQ >= 0) sb.AppendLine("  - unity-quests.json : " + nQ + " quest con task e zone-trigger");
        sb.AppendLine();
        sb.AppendLine("Se il laboratorio ha logiche complesse (oggetti che compaiono premendo");
        sb.AppendLine("altri oggetti, quiz A/B/C), dal repo della piattaforma:");
        sb.AppendLine("  node tools/parse_actions.js <scena.unity> unity-actions.json");
        sb.AppendLine("  node tools/parse_quiz.js    <scena.unity> unity-quiz.json");
        sb.AppendLine("e aggiungi anche quei JSON a questa cartella.");
        sb.AppendLine();
        sb.AppendLine("PER IMPORTARE NELLA PIATTAFORMA:");
        sb.AppendLine("  1. comprimi questa cartella in un file .zip");
        sb.AppendLine("  2. dashboard MetaReality ▸ Nuovo progetto ▸ apri l'Editor");
        sb.AppendLine("  3. colonna Tools ▸ \"Importa progetto (.zip)\" ▸ scegli lo zip");
        sb.AppendLine("  4. sistema entrance point e luci, verifica le posizioni delle feature");
        sb.AppendLine("     su 2-3 punti (gli assi Unity/web possono richiedere un ritocco)");
        sb.AppendLine("  5. Salva ▸ metti lo stato su Pubblico");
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
