using System.ComponentModel;
using System.Diagnostics;
using System.Reflection;
using System.Text.Json;
using FilaAgent.Setup;
using Microsoft.Data.Sqlite;

internal static class AgentLegacyPreActivationRecoveryChecks
{
    public static void Run()
    {
        var root = Directory.CreateTempSubdirectory("fila-legacy-operational-recovery-contract-").FullName;
        var checks = 0;
        void Check(bool success, string name)
        {
            if (!success) throw new InvalidOperationException(name);
            Console.WriteLine("PASS " + name);
            checks++;
        }
        void Refuses(Action action, string name)
        {
            var refused = false;
            try { action(); }
            catch (Exception error) when (error is IOException or InvalidDataException or InvalidOperationException or Win32Exception or SqliteException or JsonException) { refused = true; }
            Check(refused, name);
        }
        try
        {
            foreach (var boundary in new[] { "database-restored", "executable-published:a-host.exe" })
            {
                var fixture = Create(Path.Combine(root, Guid.NewGuid().ToString("N")));
                using (var child = Start(fixture.Root, boundary))
                {
                    try
                    {
                        var reached = child.StandardOutput.ReadLineAsync().WaitAsync(TimeSpan.FromSeconds(15)).GetAwaiter().GetResult();
                        Check(reached == boundary, "subprocesso alcanca fronteira real " + boundary);
                        child.Kill();
                        Check(child.WaitForExit(10000), "termino abrupto libera handles na fronteira " + boundary);
                    }
                    finally
                    {
                        if (!child.HasExited) { child.Kill(); child.WaitForExit(10000); }
                    }
                }
                Check(Scalar(fixture.Database, "PRAGMA user_version;") == "8", "SQLite retorna ao schema 8 antes de qualquer publicacao");
                Check(Scalar(fixture.Database, "SELECT value FROM sentinel;") == "legacy-committed", "snapshot restaura dados legados e remove dados candidatos");
                Check(File.Exists(Path.Combine(fixture.Journal, "recovery-database-restored.json")), "conclusao do banco sobrevive ao encerramento do processo");
                Check(File.Exists(Path.Combine(fixture.Installation, "a-host.exe")) == boundary.StartsWith("executable-", StringComparison.Ordinal), "queda conserva exatamente a publicacao alcançada");
                Execute(fixture.Database, "INSERT INTO sentinel VALUES('new-runtime-row');");
                using (var journal = fixture.OpenJournal())
                {
                    fixture.Restore(journal);
                    fixture.Restore(journal);
                    Refuses(() => journal.Advance(journal.Phase + 1), "recuperacao impede seguir transicao e ativar candidato");
                }
                Check(Scalar(fixture.Database, "SELECT count(*) FROM sentinel;") == "2", "retomada e repeticao nao reaplicam snapshot nem apagam linha nova");
                Check(File.ReadAllText(Path.Combine(fixture.Installation, "support.dll")) == "original-support", "recuperacao preserva suporte legado original");
                Check(File.Exists(Path.Combine(fixture.Installation, "runtime", "b-node.exe")), "retomada publica segundo executavel em subdiretorio original");
                Check(Launch(Path.Combine(fixture.Installation, "a-host.exe")), "executavel recuperado inicia processo Windows real da fixture");
                Check(File.Exists(fixture.Archive) && File.Exists(fixture.Snapshot), "recuperacao preserva ZIP e snapshot para investigacao");
            }

            var collision = Create(Path.Combine(root, "collision"));
            File.WriteAllText(Path.Combine(collision.Installation, "a-host.exe"), "unknown-existing-executable");
            using (var journal = collision.OpenJournal())
                Refuses(() => collision.Restore(journal), "executavel preexistente impede restaurar banco antes da primeira publicacao");
            Check(Scalar(collision.Database, "PRAGMA user_version;") == "11", "colisao conserva schema candidato sem aplicar snapshot");
            Check(File.ReadAllText(Path.Combine(collision.Installation, "a-host.exe")) == "unknown-existing-executable", "colisao nunca substitui arquivo existente");

            var activated = Create(Path.Combine(root, "activated"));
            using (var journal = activated.OpenJournal())
            {
                while (journal.Phase < AgentLegacyTransitionPhase.ActivationAuthorized) journal.Advance(journal.Phase + 1);
                Refuses(() => activated.Restore(journal), "apos ativacao recusa restaurar SQLite e executaveis");
            }
            Check(Scalar(activated.Database, "PRAGMA user_version;") == "11" && !File.Exists(Path.Combine(activated.Installation, "a-host.exe")), "recusa apos ativacao preserva dados e ausencia de executavel");

            var damaged = Create(Path.Combine(root, "damaged"));
            using (var journal = damaged.OpenJournal()) damaged.Restore(journal);
            File.WriteAllText(Path.Combine(damaged.Journal, "recovery-database-restored.json"), "{");
            Execute(damaged.Database, "INSERT INTO sentinel VALUES('preserve-on-partial-record');");
            using (var journal = damaged.OpenJournal())
                Refuses(() => damaged.Restore(journal), "registro parcial de recuperacao falha fechado sem reiniciar snapshot");
            Check(Scalar(damaged.Database, "SELECT count(*) FROM sentinel;") == "2", "registro parcial conserva novos dados existentes");

            var changed = Create(Path.Combine(root, "changed-snapshot"));
            using (var journal = changed.OpenJournal()) changed.Restore(journal);
            Execute(changed.Snapshot, "INSERT INTO sentinel VALUES('altered-snapshot');");
            using (var journal = changed.OpenJournal())
                Refuses(() => changed.Restore(journal), "retomada recusa snapshot cujo hash mudou");
            Check(Scalar(changed.Database, "SELECT count(*) FROM sentinel;") == "1", "snapshot adulterado nao substitui banco recuperado");

            var sidecar = Create(Path.Combine(root, "snapshot-sidecar"));
            File.WriteAllText(sidecar.Snapshot + "-wal", "unbound-sidecar");
            using (var journal = sidecar.OpenJournal())
                Refuses(() => sidecar.Restore(journal), "snapshot com sidecar nao coberto pelo hash e recusado");
            Check(Scalar(sidecar.Database, "PRAGMA user_version;") == "11", "sidecar recusado antes de substituir banco candidato");

            var directoryRecord = Create(Path.Combine(root, "directory-record"));
            Directory.CreateDirectory(Path.Combine(directoryRecord.Journal, "recovery.json"));
            using (var journal = directoryRecord.OpenJournal())
            {
                Refuses(() => directoryRecord.Restore(journal), "diretorio ocupando registro de recuperacao impede escrita permissiva");
                Refuses(() => journal.Advance(journal.Phase + 1), "diretorio ocupando registro tambem impede autorizar ativacao");
            }
            Check(Scalar(directoryRecord.Database, "PRAGMA user_version;") == "11" && Scalar(directoryRecord.Database, "SELECT value FROM sentinel;") == "candidate-only",
                "colisao no registro inicial preserva schema e dados candidatos");

            var directoryCommit = Create(Path.Combine(root, "directory-commit"));
            Directory.CreateDirectory(Path.Combine(directoryCommit.Journal, "recovery-database-restored.json"));
            using (var journal = directoryCommit.OpenJournal())
                Refuses(() => directoryCommit.Restore(journal), "diretorio ocupando conclusao impede restaurar SQLite");
            Check(Scalar(directoryCommit.Database, "PRAGMA user_version;") == "11" && Scalar(directoryCommit.Database, "SELECT value FROM sentinel;") == "candidate-only",
                "colisao na conclusao preserva schema e dados candidatos antes de mutacao");
            Console.WriteLine($"{checks} verificacoes de recuperacao operacional passaram.");
        }
        finally
        {
            SqliteConnection.ClearAllPools();
            if (!Path.GetFileName(root).StartsWith("fila-legacy-operational-recovery-contract-", StringComparison.Ordinal) ||
                !string.Equals(Path.GetDirectoryName(root), Path.TrimEndingDirectorySeparator(Path.GetFullPath(Path.GetTempPath())), StringComparison.OrdinalIgnoreCase))
                throw new InvalidOperationException("Raiz temporaria desconhecida; preservar fixture.");
            Directory.Delete(root, recursive: true);
        }
    }

    public static void Hold(string root, string boundary)
    {
        var fixture = new Fixture(root);
        using var journal = fixture.OpenJournal();
        fixture.Restore(journal, reached =>
        {
            if (reached != boundary) return;
            Console.WriteLine(reached);
            Console.Out.Flush();
            Console.ReadLine();
            throw new InvalidOperationException("O pai deve encerrar abruptamente a fixture.");
        });
    }

    private static Fixture Create(string root)
    {
        var fixture = new Fixture(root);
        Directory.CreateDirectory(fixture.Installation);
        Directory.CreateDirectory(Path.Combine(fixture.Installation, "runtime"));
        Directory.CreateDirectory(fixture.Backup);
        Directory.CreateDirectory(fixture.Data);
        File.Copy(Path.Combine(Environment.SystemDirectory, "cmd.exe"), Path.Combine(fixture.Installation, "a-host.exe"));
        File.Copy(Path.Combine(Environment.SystemDirectory, "cmd.exe"), Path.Combine(fixture.Installation, "runtime", "b-node.exe"));
        File.WriteAllText(Path.Combine(fixture.Installation, "support.dll"), "original-support");
        AgentLegacyExecutableBackup.Capture(fixture.Installation, fixture.Archive);
        File.Delete(Path.Combine(fixture.Installation, "support.dll"));
        File.Delete(Path.Combine(fixture.Installation, "a-host.exe"));
        File.Delete(Path.Combine(fixture.Installation, "runtime", "b-node.exe"));
        Execute(fixture.Snapshot, "PRAGMA journal_mode=WAL; PRAGMA user_version=8; CREATE TABLE sentinel(value TEXT); INSERT INTO sentinel VALUES('legacy-committed');");
        Execute(fixture.Database, "PRAGMA user_version=11; CREATE TABLE sentinel(value TEXT); INSERT INTO sentinel VALUES('candidate-only');");
        using var journal = AgentLegacyTransitionJournal.Create(fixture.Journal, fixture.Installation, fixture.Evacuation, fixture.Backup, fixture.Data);
        journal.Advance(AgentLegacyTransitionPhase.EvacuationStarted);
        journal.Advance(AgentLegacyTransitionPhase.Evacuated);
        journal.Advance(AgentLegacyTransitionPhase.CandidateValidated);
        return fixture;
    }

    private sealed record Fixture(string Root)
    {
        public string Installation => Path.Combine(Root, "installation");
        public string Archive => Path.Combine(Root, "backup.zip");
        public string Backup => Path.Combine(Root, "backup");
        public string Snapshot => Path.Combine(Backup, "before.sqlite");
        public string Data => Path.Combine(Root, "data");
        public string Database => Path.Combine(Data, "agent-operations.sqlite");
        public string Journal => Path.Combine(Root, "journal");
        public string Evacuation => Path.Combine(Root, "evacuation");
        public AgentLegacyTransitionJournal OpenJournal() => AgentLegacyTransitionJournal.Open(Journal, Installation, Evacuation, Backup, Data);
        public void Restore(AgentLegacyTransitionJournal journal, Action<string>? checkpoint = null) =>
            AgentLegacyPreActivationRecovery.Restore(Installation, Archive, Database, Snapshot, journal, checkpoint);
    }

    private static Process Start(string root, string boundary)
    {
        var executable = Environment.ProcessPath!;
        var info = new ProcessStartInfo(executable) { UseShellExecute = false, CreateNoWindow = true, RedirectStandardOutput = true, RedirectStandardInput = true };
        if (Path.GetFileNameWithoutExtension(executable).Equals("dotnet", StringComparison.OrdinalIgnoreCase)) info.ArgumentList.Add(Assembly.GetExecutingAssembly().Location);
        foreach (var argument in new[] { "--hold-legacy-operational-recovery", root, boundary }) info.ArgumentList.Add(argument);
        return Process.Start(info) ?? throw new InvalidOperationException("Subprocesso de fixture indisponivel.");
    }

    private static bool Launch(string path)
    {
        var info = new ProcessStartInfo(path) { UseShellExecute = false, CreateNoWindow = true };
        foreach (var argument in new[] { "/d", "/c", "exit", "0" }) info.ArgumentList.Add(argument);
        using var process = Process.Start(info)!;
        if (!process.WaitForExit(5000)) { process.Kill(); process.WaitForExit(5000); return false; }
        return process.ExitCode == 0;
    }

    private static void Execute(string path, string sql)
    {
        using var connection = new SqliteConnection(new SqliteConnectionStringBuilder { DataSource = path, Pooling = false }.ToString());
        connection.Open();
        using var command = connection.CreateCommand();
        command.CommandText = sql;
        command.ExecuteNonQuery();
    }

    private static string Scalar(string path, string sql)
    {
        using var connection = new SqliteConnection(new SqliteConnectionStringBuilder { DataSource = path, Pooling = false }.ToString());
        connection.Open();
        using var command = connection.CreateCommand();
        command.CommandText = sql;
        return command.ExecuteScalar()?.ToString() ?? "";
    }
}
