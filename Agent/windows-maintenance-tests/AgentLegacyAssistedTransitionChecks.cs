using System.Diagnostics;
using System.Reflection;
using System.Text.Json;
using System.Net;
using System.Net.Sockets;
using System.Security.Cryptography;
using FilaAgent.Runtime;
using FilaAgent.Setup;
using Microsoft.Data.Sqlite;

internal static class AgentLegacyAssistedTransitionChecks
{
    public static void Run(string? candidateHost = null)
    {
        var root = Directory.CreateTempSubdirectory("fila-legacy-assisted-contract-").FullName;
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
            catch (Exception error) when (error is IOException or InvalidDataException or InvalidOperationException or System.ComponentModel.Win32Exception or SqliteException or JsonException) { refused = true; }
            Check(refused, name);
        }
        try
        {
            var residual = Create(Path.Combine(root, "residual-wal"));
            KillAt(residual.Root, "wal-committed");
            Check(File.Exists(residual.Database + "-wal") && new FileInfo(residual.Database + "-wal").Length > 32,
                "processo encerrado deixa WAL com transacao confirmada");
            Refuses(() => AgentLegacyUpdatePreflight.RequireQuiescentDatabase(residual.Database),
                "inspecao imutavel continua recusando WAL nao consolidado");
            using (var transition = AgentLegacyAssistedTransition.Prepare(residual.Installation, residual.Data))
            {
                Check(AgentLegacyUpdatePreflight.RequireQuiescentDatabase(residual.Snapshot).SchemaVersion == 8,
                    "snapshot apos parada inclui schema legado consolidado");
                using var snapshot = new SqliteConnection(new SqliteConnectionStringBuilder
                {
                    DataSource = new Uri(Path.GetFullPath(residual.Snapshot)).AbsoluteUri + "?immutable=1",
                    Mode = SqliteOpenMode.ReadOnly, Pooling = false
                }.ToString());
                snapshot.Open();
                using var query = snapshot.CreateCommand();
                query.CommandText = "SELECT state_json FROM local_states WHERE entity_id='wal-sentinel';";
                Check(query.ExecuteScalar()?.ToString() == "{\"committed\":true}",
                    "backup SQLite preserva registro confirmado que estava somente no WAL");
            }
            Check(!AgentLegacyAssistedTransition.Recover(residual.Installation, residual.Data),
                "reversao apos consolidacao WAL recupera instalacao legada");
            using (var recovered = new SqliteConnection(new SqliteConnectionStringBuilder
                   {
                       DataSource = new Uri(Path.GetFullPath(residual.Database)).AbsoluteUri + "?immutable=1",
                       Mode = SqliteOpenMode.ReadOnly, Pooling = false
                   }.ToString()))
            {
                recovered.Open();
                using var query = recovered.CreateCommand();
                query.CommandText = "SELECT state_json FROM local_states WHERE entity_id='wal-sentinel';";
                Check(query.ExecuteScalar()?.ToString() == "{\"committed\":true}",
                    "banco recuperado conserva registro originalmente confirmado somente no WAL");
            }
            var busy = Create(Path.Combine(root, "busy-wal"));
            using (var writer = new SqliteConnection(new SqliteConnectionStringBuilder { DataSource = busy.Database, Pooling = false }.ToString()))
            {
                writer.Open();
                using var transaction = writer.BeginTransaction(deferred: false);
                using var command = writer.CreateCommand();
                command.Transaction = transaction;
                command.CommandText = "INSERT INTO local_states VALUES('fixture','busy-sentinel','{}','uncommitted');";
                command.ExecuteNonQuery();
                Refuses(() => AgentLegacyAssistedTransition.Prepare(busy.Installation, busy.Data),
                    "writer SQLite ativo impede consolidacao e transicao");
                Check(File.Exists(busy.LegacyHost) && !File.Exists(busy.Pending),
                    "writer ativo conserva executavel e nao autoriza candidato");
                Check(File.Exists(busy.Database + "-wal"), "falha por writer preserva WAL sob controle SQLite");
            }
            foreach (var boundary in new[] { "before-retirement", "executables-retired", "candidate-guard-persisted", "candidate-validated", "activation-authorized" })
            {
                var fixture = Create(Path.Combine(root, boundary));
                KillAt(fixture.Root, boundary);
                var forward = boundary == "activation-authorized";
                var snapshotHash = SHA256.HashData(File.ReadAllBytes(fixture.Snapshot));
                if (boundary == "before-retirement") Check(File.Exists(fixture.LegacyHost), "antes da aposentadoria o host legado permanece intacto");
                else Check(!File.Exists(fixture.LegacyHost), "nenhum host antigo permanece em " + boundary);
                if (boundary is "candidate-guard-persisted" or "candidate-validated" or "activation-authorized")
                    Check(File.Exists(fixture.Pending), "marcador persistente antecede primeira copia/ativacao em " + boundary);
                if (forward) File.Delete(fixture.Snapshot); // Forward recovery MUST NOT depend on an old snapshot.
                using (var lease = AgentLegacyAssistedTransition.AcquireInstallationLease(fixture.Installation))
                {
                    Refuses(() => { using var other = AgentLegacyAssistedTransition.AcquireInstallationLease(fixture.Installation); }, "lease de arquivo recusa segundo Setup em " + boundary);
                    var resumedForward = AgentLegacyAssistedTransition.Recover(fixture.Installation, fixture.Data);
                    Check(resumedForward == forward, "recuperacao escolhe sentido correto em " + boundary);
                    if (forward)
                    {
                        Check(Version(fixture.Database) == AgentLocalOperationsStore.CurrentSchemaVersion, "retomada autorizada conserva banco migrado mesmo sem snapshot");
                        Check(!File.Exists(fixture.Pending), "retomada autorizada libera apenas candidato validado");
                        Check(File.Exists(Path.Combine(fixture.Installation, "host", "FilaAgent.exe")) && !File.Exists(fixture.LegacyHost), "retomada forward nao republica PE legado");
                        AgentLegacyAssistedTransition.CompleteRecoveredActivation(fixture.Installation, fixture.Data);
                    }
                    else
                    {
                        Check(!new[] { "-wal", "-shm", "-journal" }.Any(suffix => Path.Exists(fixture.Snapshot + suffix)), "leitura do snapshot WAL nao cria sidecars em " + boundary);
                        Check(snapshotHash.SequenceEqual(SHA256.HashData(File.ReadAllBytes(fixture.Snapshot))), "recuperacao preserva bytes do snapshot WAL em " + boundary);
                        Check(Version(fixture.Database) == 8, "reversao devolve schema8 em " + boundary);
                        Check(File.ReadAllText(Path.Combine(fixture.Installation, "support.dll")) == "legacy-support", "reversao recupera DLL original em " + boundary);
                        Check(Directory.Exists(Path.Combine(fixture.Installation, "empty", "nested")), "reversao recupera diretorios vazios em " + boundary);
                        Check(File.Exists(fixture.LegacyHost) && !File.Exists(fixture.Pending), "reversao devolve PE legado apos banco sem marcador candidato");
                        AgentLegacyAssistedTransition.Recover(fixture.Installation, fixture.Data);
                    }
                    AgentLegacyAssistedTransition.RequireNoInterruptedTransition(fixture.Installation, fixture.Data);
                    Check(File.Exists(fixture.Archive), "backup integral e preservado em " + boundary);
                }
            }
            foreach (var corruption in new[] { "missing-snapshot", "broken-snapshot", "bad-schema", "unknown-host" })
            {
                var fixture = Create(Path.Combine(root, corruption));
                KillAt(fixture.Root, "before-retirement");
                if (corruption == "missing-snapshot") File.Delete(fixture.Snapshot);
                if (corruption == "broken-snapshot") File.WriteAllText(fixture.Snapshot, "not-sqlite");
                if (corruption == "bad-schema") Execute(fixture.Snapshot, "PRAGMA user_version=11;");
                if (corruption == "unknown-host") File.WriteAllText(fixture.LegacyHost, "unknown-executable");
                Refuses(() => AgentLegacyAssistedTransition.Recover(fixture.Installation, fixture.Data), "recuperacao recusa material desconhecido antes de aposentar host: " + corruption);
                Check(File.Exists(fixture.LegacyHost) && Version(fixture.Database) == 8, "falha de preflight conserva PE e schema originais: " + corruption);
            }
            var prepared = Create(Path.Combine(root, "incomplete-preparation"));
            Directory.CreateDirectory(Path.Combine(prepared.Operation, "backup"));
            File.WriteAllText(prepared.Archive, "partial-capture");
            Check(!AgentLegacyAssistedTransition.Recover(prepared.Installation, prepared.Data), "preparacao sem journal e arquivada sem depender de snapshot incompleto");
            Check(File.Exists(prepared.LegacyHost) && Version(prepared.Database) == 8, "preparacao interrompida conserva instalacao completa");

            var partial = Create(Path.Combine(root, "atomic-staging"));
            KillAt(partial.Root, "executables-retired");
            File.WriteAllText(Path.Combine(partial.Operation, "journal", $".fila-transition-{Guid.NewGuid():N}.pending"), "{");
            Check(!AgentLegacyAssistedTransition.Recover(partial.Installation, partial.Data), "JSON parcial nunca publicado nao bloqueia rollback");

            var tampered = Create(Path.Combine(root, "tampered-forward"));
            KillAt(tampered.Root, "activation-authorized");
            File.WriteAllText(Path.Combine(tampered.Installation, "package.json"), "{\"version\":\"0.1.99\"}");
            Refuses(() => AgentLegacyAssistedTransition.Recover(tampered.Installation, tampered.Data), "retomada forward recusa identidade divergente");
            Check(File.Exists(tampered.Pending) && Version(tampered.Database) == AgentLocalOperationsStore.CurrentSchemaVersion, "identidade divergente preserva guard e dados migrados");
            foreach (var hostName in new[] { "FilaAgent.exe", "PrintFlowAgentHost.exe" })
            {
                var ownerRoot = Path.Combine(root, "listener-" + hostName);
                var hostDirectory = Directory.CreateDirectory(Path.Combine(ownerRoot, "host")).FullName;
                foreach (var source in Directory.EnumerateFiles(AppContext.BaseDirectory)) File.Copy(source, Path.Combine(hostDirectory, Path.GetFileName(source)));
                var ownAppHost = Path.Combine(AppContext.BaseDirectory, Assembly.GetExecutingAssembly().GetName().Name + ".exe");
                var installedHost = Path.Combine(hostDirectory, hostName);
                File.Copy(ownAppHost, installedHost, overwrite: true);
                var start = new ProcessStartInfo(installedHost) { UseShellExecute = false, CreateNoWindow = true, WindowStyle = ProcessWindowStyle.Hidden, RedirectStandardOutput = true, RedirectStandardInput = true };
                start.ArgumentList.Add("--hold-installed-test-listener");
                using var listener = Process.Start(start) ?? throw new InvalidOperationException("Listener instalado de fixture nao iniciou.");
                try
                {
                    var port = listener.StandardOutput.ReadLineAsync().WaitAsync(TimeSpan.FromSeconds(15)).GetAwaiter().GetResult()!;
                    Check(AgentLegacyAssistedTransition.FindInstalledListener(ownerRoot, port)?.ProcessId == listener.Id, "dono TCP corresponde ao executavel instalado " + hostName);
                    Check(AgentLegacyAssistedTransition.FindInstalledListener(root, port) is null, "resposta em outra instalacao nao confirma health " + hostName);
                }
                finally { if (!listener.HasExited) { listener.Kill(); listener.WaitForExit(10000); } }
            }
            if (candidateHost is not null)
            {
                var actual = Create(Path.Combine(root, "real-candidate-pending"));
                using (var transition = AgentLegacyAssistedTransition.Prepare(actual.Installation, actual.Data))
                {
                    var hostDirectory = Directory.CreateDirectory(Path.Combine(actual.Installation, "host")).FullName;
                    foreach (var source in Directory.EnumerateFiles(Path.GetDirectoryName(Path.GetFullPath(candidateHost))!)) File.Copy(source, Path.Combine(hostDirectory, Path.GetFileName(source)), overwrite: true);
                    var start = new ProcessStartInfo(Path.Combine(hostDirectory, Path.GetFileName(candidateHost))) { UseShellExecute = false, CreateNoWindow = true, WindowStyle = ProcessWindowStyle.Hidden, RedirectStandardInput = true, RedirectStandardOutput = true, RedirectStandardError = true };
                    // This native command precedes the normal single-instance
                    // mutex. Its early exit therefore proves the pending guard,
                    // rather than accidental exclusion by another host.
                    start.ArgumentList.Add("--dpapi-unprotect");
                    using var process = Process.Start(start) ?? throw new InvalidOperationException("Candidato real nao iniciou.");
                    try
                    {
                        process.StandardInput.Write("AA==");
                        process.StandardInput.Close();
                        var exited = process.WaitForExit(10000);
                        var standardOutput = exited ? process.StandardOutput.ReadToEnd() : "process-still-running";
                        var standardError = exited ? process.StandardError.ReadToEnd() : "";
                        Check(exited && process.ExitCode == 0 && standardOutput == "" && standardError == "", "FilaAgent real respeita marcador persistido pelo coordenador antes de mutex e comandos nativos; " +
                            (exited ? $"exit={process.ExitCode}; stderr={standardError}; stdout={standardOutput}" : "processo nao encerrou"));
                        Check(Version(actual.Database) == 8, "candidato bloqueado conserva schema8 sem criar runtime");
                    }
                    finally { if (!process.HasExited) { process.Kill(); process.WaitForExit(10000); } }
                }
            }
            Console.WriteLine($"{checks} verificacoes de transicao assistida passaram.");
        }
        finally
        {
            if (!Path.GetFileName(root).StartsWith("fila-legacy-assisted-contract-", StringComparison.Ordinal) ||
                !string.Equals(Path.GetDirectoryName(root), Path.TrimEndingDirectorySeparator(Path.GetFullPath(Path.GetTempPath())), StringComparison.OrdinalIgnoreCase))
                throw new InvalidOperationException("Limpeza fora da fixture recusada.");
            Directory.Delete(root, recursive: true);
        }
    }

    public static void HoldListener()
    {
        var listener = new TcpListener(IPAddress.Loopback, 0);
        listener.Start();
        try
        {
            Console.WriteLine(((IPEndPoint)listener.LocalEndpoint).Port);
            Console.Out.Flush();
            Console.ReadLine();
        }
        finally { listener.Stop(); }
    }

    public static void Hold(string root, string boundary)
    {
        var fixture = new Fixture(root);
        if (boundary == "wal-committed")
        {
            using var database = new SqliteConnection(new SqliteConnectionStringBuilder { DataSource = fixture.Database, Pooling = false }.ToString());
            database.Open();
            using var query = database.CreateCommand();
            query.CommandText = "PRAGMA wal_autocheckpoint=0; INSERT INTO local_states VALUES('fixture','wal-sentinel','{\"committed\":true}','before-stop');";
            query.ExecuteNonQuery();
            Console.WriteLine(boundary);
            Console.Out.Flush();
            Console.ReadLine();
            throw new InvalidOperationException("O pai deve encerrar processo com WAL pendente.");
        }
        void Checkpoint(string reached)
        {
            if (boundary != reached) return;
            Console.WriteLine(reached);
            Console.Out.Flush();
            Console.ReadLine();
            throw new InvalidOperationException("O pai deve encerrar a fixture.");
        }
        using var lease = AgentLegacyAssistedTransition.AcquireInstallationLease(fixture.Installation);
        using var transition = AgentLegacyAssistedTransition.Prepare(fixture.Installation, fixture.Data, Checkpoint);
        Directory.CreateDirectory(Path.Combine(fixture.Installation, "host"));
        File.Copy(Path.Combine(Environment.SystemDirectory, "cmd.exe"), Path.Combine(fixture.Installation, "host", "FilaAgent.exe"));
        File.WriteAllText(Path.Combine(fixture.Installation, "package.json"), "{\"version\":\"0.1.38\"}");
        using (var operations = new AgentLocalOperationsStore(fixture.Database)) { }
        transition.CandidateValidated();
        Checkpoint("candidate-validated");
        transition.AuthorizeActivation(Checkpoint);
        throw new InvalidOperationException("Fronteira solicitada nao foi alcancada.");
    }

    private sealed record Fixture(string Root)
    {
        public string Installation => Path.Combine(Root, "installation");
        public string Operation => Installation + ".legacy-update";
        public string Data => Path.Combine(Root, "data");
        public string Database => Path.Combine(Data, "agent-operations.sqlite");
        public string LegacyHost => Path.Combine(Installation, "legacy-fixture.exe");
        public string Pending => Path.Combine(Installation, AgentUpdateValidation.PendingFileName);
        public string Archive => Path.Combine(Operation, "backup", "installation.zip");
        public string Snapshot => Path.Combine(Operation, "backup", "before.sqlite");
    }

    private static Fixture Create(string root)
    {
        var fixture = new Fixture(root);
        Directory.CreateDirectory(Path.Combine(fixture.Installation, "empty", "nested"));
        Directory.CreateDirectory(fixture.Data);
        File.Copy(Path.Combine(Environment.SystemDirectory, "cmd.exe"), fixture.LegacyHost);
        File.WriteAllText(Path.Combine(fixture.Installation, "support.dll"), "legacy-support");
        File.WriteAllText(Path.Combine(fixture.Installation, "package.json"), "{\"version\":\"0.1.37\"}");
        Execute(fixture.Database, "PRAGMA journal_mode=WAL;" + AgentLegacyUpdatePreflightChecks.Schema8);
        return fixture;
    }

    private static void KillAt(string root, string boundary)
    {
        var executable = Environment.ProcessPath!;
        var info = new ProcessStartInfo(executable) { UseShellExecute = false, CreateNoWindow = true, WindowStyle = ProcessWindowStyle.Hidden, RedirectStandardInput = true, RedirectStandardOutput = true };
        if (Path.GetFileNameWithoutExtension(executable).Equals("dotnet", StringComparison.OrdinalIgnoreCase)) info.ArgumentList.Add(Assembly.GetExecutingAssembly().Location);
        foreach (var argument in new[] { "--hold-legacy-assisted-transition", root, boundary }) info.ArgumentList.Add(argument);
        using var child = Process.Start(info) ?? throw new InvalidOperationException("Fixture de queda nao iniciou.");
        try
        {
            if (child.StandardOutput.ReadLineAsync().WaitAsync(TimeSpan.FromSeconds(30)).GetAwaiter().GetResult() != boundary)
                throw new InvalidOperationException("Fixture nao alcancou " + boundary);
            child.Kill();
            if (!child.WaitForExit(10000)) throw new InvalidOperationException("Fixture nao encerrou.");
        }
        finally { if (!child.HasExited) { child.Kill(); child.WaitForExit(10000); } }
    }

    private static void Execute(string path, string sql)
    {
        using var connection = new SqliteConnection(new SqliteConnectionStringBuilder { DataSource = path, Pooling = false }.ToString());
        connection.Open();
        using var query = connection.CreateCommand();
        query.CommandText = sql;
        query.ExecuteNonQuery();
    }

    private static int Version(string path)
    {
        using var connection = new SqliteConnection(new SqliteConnectionStringBuilder { DataSource = path, Pooling = false }.ToString());
        connection.Open();
        using var query = connection.CreateCommand();
        query.CommandText = "PRAGMA user_version;";
        return Convert.ToInt32(query.ExecuteScalar());
    }
}
