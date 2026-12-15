using System.ComponentModel;
using System.Diagnostics;
using System.IO.Compression;
using System.Security.Cryptography;
using System.Text.Json;
using System.Text.Json.Nodes;
using FilaAgent.Setup;

internal static class AgentLegacyRecoveryStageChecks
{
    public static void Run()
    {
        var root = Directory.CreateTempSubdirectory("fila-legacy-recovery-stage-contract-").FullName;
        var stages = new List<string>();
        var checks = 0;
        void Check(bool passed, string name)
        {
            if (!passed) throw new InvalidOperationException(name);
            Console.WriteLine("PASS " + name);
            checks++;
        }
        void Refuses(Action action, string name)
        {
            var refused = false;
            try { action(); }
            catch (Exception error) when (error is IOException or InvalidDataException or InvalidOperationException or Win32Exception or JsonException)
            { refused = true; }
            Check(refused, name);
        }
        string NewStage()
        {
            var path = Path.Combine(Path.GetTempPath(), AgentLegacyRecoveryStage.DirectoryPrefix + Guid.NewGuid().ToString("N"));
            stages.Add(path);
            return path;
        }
        try
        {
            var installation = Directory.CreateDirectory(Path.Combine(root, "installation")).FullName;
            var source = Path.Combine(Environment.SystemDirectory, "cmd.exe");
            File.Copy(source, Path.Combine(installation, "a-host.exe"));
            var runtime = Directory.CreateDirectory(Path.Combine(installation, "runtime")).FullName;
            File.Copy(source, Path.Combine(runtime, "b-node.exe"));
            var archive = Path.Combine(root, "backup.zip");
            AgentLegacyExecutableBackup.Capture(installation, archive);
            var originalArchive = File.ReadAllBytes(archive);
            var sourceHashes = Directory.GetFiles(installation, "*.exe", SearchOption.AllDirectories)
                .ToDictionary(path => path, path => SHA256.HashData(File.ReadAllBytes(path)));
            var data = Directory.CreateDirectory(Path.Combine(root, "data")).FullName;
            File.WriteAllText(Path.Combine(data, "sentinel"), "preserved");
            using var journal = AgentLegacyTransitionJournal.Create(Path.Combine(root, "journal"), installation,
                Path.Combine(root, "evacuation"), Path.Combine(root, "backup-root"), data);
            var complete = NewStage();
            using (var stage = AgentLegacyRecoveryStage.Create(complete))
            {
                stage.Capture(installation, archive, journal);
                Check(Directory.GetFiles(complete, "*.recovery").Length == 2, "staging extrai dois containers sem restaurar caminhos operacionais");
                stage.Verify(installation, archive, journal);
                stage.Verify(installation, archive, journal);
                Check(true, "verificacao repetida confirma bytes e SHA de todos containers");
                Check(Directory.GetFiles(complete, "*.recovery").All(path => !Launch(path)), "containers extraidos nao iniciam mesmo com handles de payload fechados");
                Refuses(() => { using var contender = AgentLegacyRecoveryStage.Open(complete); }, "lease impede abertura concorrente do staging");
                Refuses(() => stage.Capture(installation, archive, journal), "segunda captura na mesma instancia e recusada sem sobrescrever");
                Refuses(() => { using var duplicate = AgentLegacyRecoveryStage.Create(complete); }, "criacao repetida recusa diretorio preexistente");
            }
            using (var reopened = AgentLegacyRecoveryStage.Open(complete))
            {
                reopened.Verify(installation, archive, journal);
                Check(true, "reabertura apos perda de leases verifica staging completo");
                Refuses(() => reopened.Capture(installation, archive, journal), "reabertura permite verificar mas nunca reiniciar captura");
                var payload = Path.Combine(complete, "000000.recovery");
                var bytes = File.ReadAllBytes(payload);
                bytes[^1] ^= 1;
                File.WriteAllBytes(payload, bytes);
                Refuses(() => reopened.Verify(installation, archive, journal), "SHA detecta corrupcao do corpo com comprimento preservado");
                bytes[^1] ^= 1;
                File.WriteAllBytes(payload, bytes);
                bytes[0] ^= 1;
                File.WriteAllBytes(payload, bytes);
                Refuses(() => reopened.Verify(installation, archive, journal), "verificacao recusa prefixo inerte adulterado");
                bytes[0] ^= 1;
                File.WriteAllBytes(payload, bytes);
                reopened.Verify(installation, archive, journal);
                Check(true, "restaurar bytes da fixture restabelece verificacao sem recapturar");
            }

            var partial = NewStage();
            using (var stage = AgentLegacyRecoveryStage.Create(partial))
            {
                Directory.CreateDirectory(Path.Combine(partial, "000001.recovery"));
                Refuses(() => stage.Capture(installation, archive, journal), "colisao real na segunda criacao provoca falha parcial");
                Check(File.Exists(Path.Combine(partial, "000000.recovery")) && !File.Exists(Path.Combine(partial, "complete.json")),
                    "falha parcial conserva primeiro container e nao declara conclusao");
                Check(!Launch(Path.Combine(partial, "000000.recovery")), "container parcial fechado continua inerte");
                Refuses(() => stage.Capture(installation, archive, journal), "repeticao apos falha parcial exige recuperacao assistida");
            }
            using (var reopenedPartial = AgentLegacyRecoveryStage.Open(partial))
                Refuses(() => reopenedPartial.Verify(installation, archive, journal), "reabertura nao aceita staging parcial como completo");

            var corrupt = NewStage();
            File.WriteAllBytes(archive, [0, 1, 2, 3]);
            using (var stage = AgentLegacyRecoveryStage.Create(corrupt))
            {
                Refuses(() => stage.Capture(installation, archive, journal), "ZIP corrompido e recusado antes de criar payload");
                Check(Directory.GetFiles(corrupt, "*.recovery").Length == 0, "falha de validacao do ZIP nao extrai bytes");
            }
            File.WriteAllBytes(archive, originalArchive);
            using (var zip = ZipFile.Open(archive, ZipArchiveMode.Update))
            {
                var entry = zip.GetEntry("executables.json")!;
                JsonNode node;
                using (var input = entry.Open()) node = JsonNode.Parse(input)!;
                node["Executables"]![0]!["RelativePath"] = "../escaped.exe";
                entry.Delete();
                using var output = zip.CreateEntry("executables.json").Open();
                using var writer = new Utf8JsonWriter(output);
                node.WriteTo(writer);
            }
            var traversal = NewStage();
            using (var stage = AgentLegacyRecoveryStage.Create(traversal))
            {
                Refuses(() => stage.Capture(installation, archive, journal), "path traversal no manifesto e recusado antes de staging");
                Check(Directory.GetFiles(traversal, "*.recovery").Length == 0 && !File.Exists(Path.Combine(root, "escaped.exe")),
                    "traversal nao cria arquivo fora nem payload no staging");
            }
            File.WriteAllBytes(archive, originalArchive);

            using (var wrongJournal = AgentLegacyTransitionJournal.Create(Path.Combine(root, "wrong-journal"), Path.Combine(root, "wrong-install"),
                Path.Combine(root, "wrong-evacuation"), Path.Combine(root, "wrong-backup"), Path.Combine(root, "wrong-data")))
            using (var stage = AgentLegacyRecoveryStage.Open(complete))
                Refuses(() => stage.Verify(installation, archive, wrongJournal), "journal de outra instalacao nao autoriza staging");
            while (journal.Phase < AgentLegacyTransitionPhase.ActivationAuthorized) journal.Advance(journal.Phase + 1);
            using (var stage = AgentLegacyRecoveryStage.Open(complete))
                Refuses(() => stage.Verify(installation, archive, journal), "ativacao autorizada bloqueia uso como recuperacao anterior");
            Check(sourceHashes.All(item => SHA256.HashData(File.ReadAllBytes(item.Key)).SequenceEqual(item.Value)), "staging nao altera executaveis operacionais");
            Check(File.ReadAllText(Path.Combine(data, "sentinel")) == "preserved", "staging conserva dados da instalacao");
            Check(stages.SelectMany(path => Directory.GetFiles(path, "*.recovery")).All(path => !Launch(path)), "todos containers sobreviventes seguem inertes apos liberar leases");
            Console.WriteLine($"{checks} verificacoes de staging inerte passaram.");
        }
        finally
        {
            foreach (var stage in stages)
            {
                if (!Path.GetFileName(stage).StartsWith(AgentLegacyRecoveryStage.DirectoryPrefix, StringComparison.Ordinal) ||
                    !string.Equals(Path.GetDirectoryName(stage), Path.TrimEndingDirectorySeparator(Path.GetFullPath(Path.GetTempPath())), StringComparison.OrdinalIgnoreCase))
                    throw new InvalidOperationException("Staging temporario desconhecido.");
                if (Directory.Exists(stage)) Directory.Delete(stage, recursive: true);
            }
            if (!Path.GetFileName(root).StartsWith("fila-legacy-recovery-stage-contract-", StringComparison.Ordinal) ||
                !string.Equals(Path.GetDirectoryName(root), Path.TrimEndingDirectorySeparator(Path.GetFullPath(Path.GetTempPath())), StringComparison.OrdinalIgnoreCase))
                throw new InvalidOperationException("Raiz temporaria desconhecida.");
            Directory.Delete(root, recursive: true);
        }
    }

    private static bool Launch(string executable)
    {
        try
        {
            var start = new ProcessStartInfo(executable) { UseShellExecute = false, CreateNoWindow = true, WindowStyle = ProcessWindowStyle.Hidden };
            foreach (var argument in new[] { "/d", "/c", "exit", "0" }) start.ArgumentList.Add(argument);
            using var process = Process.Start(start) ?? throw new InvalidOperationException("Fixture nao iniciou.");
            if (!process.WaitForExit(5000)) { process.Kill(); process.WaitForExit(5000); }
            return true;
        }
        catch (Win32Exception error) when (error.NativeErrorCode is 193 or 216) { return false; }
    }
}
