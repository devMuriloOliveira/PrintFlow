using System.ComponentModel;
using System.Diagnostics;
using System.IO.Compression;
using System.Reflection;
using System.Security.Cryptography;
using System.Text.Json.Nodes;
using FilaAgent.Setup;

internal static class AgentLegacyExecutableBackupChecks
{
    public static void Hold(string root)
    {
        RequireFixtureRoot(root);
        AgentLegacyExecutableBackup.Capture(Path.Combine(root, "installation"), Path.Combine(root, "crash.zip"));
        Console.WriteLine("PERSISTED");
        Console.In.ReadLine();
    }

    public static void Run()
    {
        var root = Directory.CreateTempSubdirectory("fila-legacy-executable-backup-contract-").FullName;
        var installation = Directory.CreateDirectory(Path.Combine(root, "installation")).FullName;
        var sources = new[] { Path.Combine(installation, "a-host.exe"), Path.Combine(installation, "runtime", "z-node.exe") };
        var junction = Path.Combine(installation, "linked");
        var junctionTarget = Path.Combine(root, "junction-target");
        var checks = 0;
        void Check(bool passed, string name)
        {
            if (!passed) throw new InvalidOperationException(name);
            checks++;
            Console.WriteLine("PASS " + name);
        }
        void Refuses(Action action, string name)
        {
            var rejected = false;
            try { action(); }
            catch (Exception error) when (error is IOException or InvalidDataException or InvalidOperationException or System.Text.Json.JsonException)
            { rejected = true; }
            Check(rejected, name);
        }
        try
        {
            foreach (var source in sources)
            {
                Directory.CreateDirectory(Path.GetDirectoryName(source)!);
                File.Copy(Path.Combine(Environment.SystemDirectory, "cmd.exe"), source);
            }
            var hashes = sources.Select(path => Convert.ToHexString(SHA256.HashData(File.ReadAllBytes(path)))).ToArray();
            var archive = Path.Combine(root, "executables.zip");
            AgentLegacyExecutableBackup.Capture(installation, archive);
            var manifest = AgentLegacyExecutableBackup.Verify(installation, archive);
            Check(manifest.Count == 2 && manifest.Select(entry => entry.Sha256).SequenceEqual(hashes), "backup reaberto confirma hashes dos dois executaveis");
            Check(manifest.Select(entry => entry.RelativePath).SequenceEqual(new[] { "a-host.exe", "runtime/z-node.exe" }), "manifesto preserva caminhos relativos sem extrair executaveis");
            Check(sources.Select(path => Convert.ToHexString(SHA256.HashData(File.ReadAllBytes(path)))).SequenceEqual(hashes), "captura preserva originais byte a byte");
            Check(!CanExecute(archive), "container ZIP e recusado por CreateProcess como executavel PE");
            var renamed = Path.Combine(root, "renamed-backup.exe");
            File.Copy(archive, renamed);
            Check(!CanExecute(renamed), "renomear container para EXE nao torna backup executavel");
            File.Delete(renamed);
            Check(Directory.EnumerateFiles(root, "*.exe", SearchOption.AllDirectories).All(path => sources.Contains(path)), "nenhum executavel de backup fica solto fora da instalacao");
            Refuses(() => AgentLegacyExecutableBackup.Capture(installation, archive), "captura nunca sobrescreve backup existente");

            var partial = Path.Combine(root, "partial.zip");
            using (var writer = new FileStream(sources[1], FileMode.Open, FileAccess.ReadWrite, FileShare.None))
                Refuses(() => AgentLegacyExecutableBackup.Capture(installation, partial), "arquivo bloqueado provoca falha durante captura parcial");
            Refuses(() => AgentLegacyExecutableBackup.Verify(installation, partial), "arquivo parcial sem manifesto nao e backup valido");
            Check(!CanExecute(partial), "falha parcial tambem nao deixa PE executavel");
            Check(sources.Select(path => Convert.ToHexString(SHA256.HashData(File.ReadAllBytes(path)))).SequenceEqual(hashes), "falha parcial nao altera nem remove originais");

            var tampered = Path.Combine(root, "tampered.zip");
            File.Copy(archive, tampered);
            using (var zip = ZipFile.Open(tampered, ZipArchiveMode.Update))
            {
                var entry = zip.GetEntry("payload/000000.bin")!;
                byte[] bytes;
                using (var stream = entry.Open())
                using (var memory = new MemoryStream()) { stream.CopyTo(memory); bytes = memory.ToArray(); }
                bytes[bytes.Length / 2] ^= 1;
                entry.Delete();
                using var output = zip.CreateEntry("payload/000000.bin").Open();
                output.Write(bytes);
            }
            Refuses(() => AgentLegacyExecutableBackup.Verify(installation, tampered), "SHA256 detecta payload alterado com tamanho preservado");

            var traversal = Path.Combine(root, "traversal.zip");
            File.Copy(archive, traversal);
            using (var zip = ZipFile.Open(traversal, ZipArchiveMode.Update))
            {
                var entry = zip.GetEntry("executables.json")!;
                JsonNode manifestNode;
                using (var input = entry.Open()) manifestNode = JsonNode.Parse(input)!;
                manifestNode["Executables"]![0]!["RelativePath"] = "../escaped.exe";
                entry.Delete();
                using var output = zip.CreateEntry("executables.json").Open();
                using var writer = new System.Text.Json.Utf8JsonWriter(output);
                manifestNode.WriteTo(writer);
            }
            Refuses(() => AgentLegacyExecutableBackup.Verify(installation, traversal), "manifesto com path traversal e recusado sem extracao");
            Refuses(() => AgentLegacyExecutableBackup.Verify(Path.Combine(root, "wrong-install"), archive), "reabertura exige identidade original da instalacao");
            Refuses(() => AgentLegacyExecutableBackup.Capture(installation, Path.Combine(installation, "inside.zip")), "backup dentro da instalacao e recusado");
            Refuses(() => AgentLegacyExecutableBackup.Capture(installation, Path.Combine(root, "unsafe~1.zip")), "alias de nome curto e recusado");

            using (var child = StartHolder(root))
            {
                try
                {
                    Check(child.StandardOutput.ReadLineAsync().WaitAsync(TimeSpan.FromSeconds(15)).GetAwaiter().GetResult() == "PERSISTED", "auxiliar confirma fechamento e flush do backup");
                    child.Kill(entireProcessTree: false);
                    if (!child.WaitForExit(10_000)) throw new InvalidOperationException("Auxiliar nao encerrou.");
                    Check(AgentLegacyExecutableBackup.Verify(installation, Path.Combine(root, "crash.zip")).Count == 2,
                        "queda real do auxiliar conserva backup verificavel e inerte");
                    Check(!CanExecute(Path.Combine(root, "crash.zip")), "perda dos handles apos queda nao torna backup executavel");
                }
                finally { if (!child.HasExited) { child.Kill(entireProcessTree: false); child.WaitForExit(10_000); } }
            }

            Directory.CreateDirectory(junctionTarget);
            var start = new ProcessStartInfo("cmd.exe") { UseShellExecute = false, CreateNoWindow = true,
                WindowStyle = ProcessWindowStyle.Hidden, RedirectStandardOutput = true, RedirectStandardError = true };
            foreach (var arg in new[] { "/d", "/c", "mklink", "/J", junction, junctionTarget }) start.ArgumentList.Add(arg);
            using (var process = Process.Start(start) ?? throw new InvalidOperationException("Junction de fixture nao iniciou."))
            {
                if (!process.WaitForExit(10_000)) throw new InvalidOperationException("Junction excedeu prazo.");
                Check(process.ExitCode == 0 && (File.GetAttributes(junction) & FileAttributes.ReparsePoint) != 0, "fixture cria junction real sem alterar instalacao externa");
            }
            Refuses(() => AgentLegacyExecutableBackup.Capture(installation, Path.Combine(root, "reparse.zip")), "inventario recusa junction na instalacao");
            Refuses(() => AgentLegacyExecutableBackup.Capture(junction, Path.Combine(root, "aliased.zip")), "raiz de instalacao com junction e recusada");
            Directory.Delete(junction, recursive: false);

            var movedInstallation = Path.Combine(root, "moved-installation");
            Directory.Move(installation, movedInstallation);
            Check(AgentLegacyExecutableBackup.Verify(installation, archive).Count == 2, "reabertura funciona com caminho original ausente sem restaurar executaveis");
            Check(!Directory.Exists(installation), "verificacao apos movimentacao nao recria instalacao");
            Console.WriteLine($"{checks} verificacoes de backup inerte passaram.");
        }
        finally
        {
            RequireFixtureRoot(root);
            if (Directory.Exists(junction))
            {
                var link = new DirectoryInfo(junction);
                if ((link.Attributes & FileAttributes.ReparsePoint) == 0 ||
                    !string.Equals(link.ResolveLinkTarget(returnFinalTarget: true)?.FullName, junctionTarget, StringComparison.OrdinalIgnoreCase))
                    throw new InvalidOperationException("Junction de fixture divergente; limpeza interrompida.");
                Directory.Delete(junction, recursive: false);
            }
            Directory.Delete(root, recursive: true);
        }
    }

    private static bool CanExecute(string path)
    {
        try
        {
            var start = new ProcessStartInfo(path) { UseShellExecute = false, CreateNoWindow = true, WindowStyle = ProcessWindowStyle.Hidden };
            using var process = Process.Start(start);
            if (process is not null && !process.WaitForExit(5000)) { process.Kill(); process.WaitForExit(5000); }
            return true;
        }
        catch (Win32Exception error) when (error.NativeErrorCode is 193 or 216) { return false; }
    }

    private static void RequireFixtureRoot(string root)
    {
        var full = Path.GetFullPath(root);
        if (!Path.GetFileName(full).StartsWith("fila-legacy-executable-backup-contract-", StringComparison.Ordinal) ||
            !string.Equals(Path.GetDirectoryName(full), Path.TrimEndingDirectorySeparator(Path.GetFullPath(Path.GetTempPath())), StringComparison.OrdinalIgnoreCase))
            throw new InvalidOperationException("Raiz temporaria de backup nao reconhecida.");
    }

    private static Process StartHolder(string root)
    {
        var executable = Environment.ProcessPath ?? throw new InvalidOperationException("Processo de teste desconhecido.");
        var start = new ProcessStartInfo(executable) { UseShellExecute = false, CreateNoWindow = true,
            WindowStyle = ProcessWindowStyle.Hidden, RedirectStandardInput = true, RedirectStandardOutput = true };
        if (Path.GetFileNameWithoutExtension(executable).Equals("dotnet", StringComparison.OrdinalIgnoreCase))
            start.ArgumentList.Add(Assembly.GetExecutingAssembly().Location);
        start.ArgumentList.Add("--hold-legacy-executable-backup");
        start.ArgumentList.Add(root);
        return Process.Start(start) ?? throw new InvalidOperationException("Auxiliar de backup nao iniciou.");
    }
}
