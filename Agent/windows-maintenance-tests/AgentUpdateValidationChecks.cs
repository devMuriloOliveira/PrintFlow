using System.Diagnostics;
using System.Net;
using System.Net.Sockets;
using System.Reflection;
using System.Text.Json;
using FilaAgent.Runtime;
using FilaAgent.Setup;
using Microsoft.Data.Sqlite;

internal static class AgentUpdateValidationChecks
{
    public static void Run(string host)
    {
        host = Path.GetFullPath(host);
        if (!File.Exists(host)) throw new FileNotFoundException("Compile o host antes deste teste.", host);
        var root = Directory.CreateTempSubdirectory("fila-update-validation-contract-").FullName;
        var checks = 0;
        void Check(bool ok, string name)
        {
            if (!ok) throw new InvalidOperationException(name);
            Console.WriteLine("PASS " + name);
            checks++;
        }
        try
        {
            var installation = Path.Combine(root, "installation");
            var hostDirectory = Path.Combine(installation, "host");
            CopyDirectory(Path.GetDirectoryName(host)!, hostDirectory);
            var candidate = Path.Combine(hostDirectory, Path.GetFileName(host));
            File.WriteAllText(Path.Combine(installation, "package.json"), "{\"version\":\"0.0.100\"}");
            var marker = Path.Combine(installation, AgentUpdateValidation.PendingFileName);
            File.WriteAllText(marker, "{}");
            var data = Directory.CreateDirectory(Path.Combine(root, "data")).FullName;
            var database = AgentLocalPaths.FromDataDirectory(data).Database;
            using (var fixture = new AgentLocalOperationsStore(database))
                fixture.Begin(new AgentCommand("never-recover-in-validation", "start_print"));
            SqliteConnection.ClearAllPools();
            using var source = Open(database);
            Execute(source, "PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; PRAGMA user_version=8; DROP TABLE print_start_resolutions; DROP TABLE print_start_identities; CREATE TABLE update_sentinel(value TEXT NOT NULL); INSERT INTO update_sentinel VALUES('committed-in-wal');");
            Check(File.Exists(database + "-wal") && new FileInfo(database + "-wal").Length > 0,
                "fixture possui linhas confirmadas no WAL antes do snapshot");
            var snapshot = new AgentUpdateDatabaseSnapshot(database, Path.Combine(root, "before.sqlite"));
            snapshot.Capture();
            Check(snapshot.Created, "snapshot consistente criado com WAL existente");

            var credentials = Path.Combine(data, "agent.json");
            File.WriteAllText(credentials, "fixture-credential-do-not-read-or-rewrite");
            var pairing = Path.Combine(data, "pending-pairing.json");
            File.WriteAllText(pairing, "fixture-pairing-do-not-read-or-rewrite");
            using var trap = new TcpListener(IPAddress.Loopback, 0);
            trap.Start();
            var api = $"http://127.0.0.1:{((IPEndPoint)trap.LocalEndpoint).Port}";
            var nonce = Guid.NewGuid().ToString("N");
            var validation = RunCandidate(candidate,
                ["--validate-update", "--data-dir", data, "--validation-nonce", nonce], api);
            Check(validation.ExitCode == 0, "executavel real valida banco sem iniciar UI/runtime: " + validation.Error);
            using var response = JsonDocument.Parse(validation.Output);
            var value = response.RootElement;
            Check(value.GetProperty("protocol").GetInt32() == 1 && value.GetProperty("nonce").GetString() == nonce &&
                value.GetProperty("version").GetString() == "0.0.100" && value.GetProperty("processId").GetInt32() == validation.ProcessId &&
                value.GetProperty("schemaVersion").GetInt32() == 11,
                "resposta pertence a PID nonce versao e schema do candidato");
            Check(Scalar(source, "PRAGMA user_version;") == "11", "candidato migra banco 8 para 11");
            Check(Scalar(source, "SELECT state FROM processed_commands WHERE command_id='never-recover-in-validation';") == "processing" &&
                Scalar(source, "SELECT count(*) FROM command_completions;") == "0",
                "validacao nao recupera comandos interrompidos nem produz outbox");
            Check(File.ReadAllText(credentials) == "fixture-credential-do-not-read-or-rewrite" &&
                File.ReadAllText(pairing) == "fixture-pairing-do-not-read-or-rewrite",
                "validacao nao le ou regrava credenciais e pareamento");
            Check(!trap.Pending(), "validacao nao realiza conexao com API de teste");

            var blocked = RunCandidate(candidate, ["--data-dir", data, "--api-url", api, "--test-mode"], api);
            Check(blocked.ExitCode == 0 && !trap.Pending() &&
                Scalar(source, "SELECT state FROM processed_commands WHERE command_id='never-recover-in-validation';") == "processing",
                "marcador persistente bloqueia host normal mesmo sem Setup ativo");

            Execute(source, "DELETE FROM update_sentinel; INSERT INTO update_sentinel VALUES('candidate-only');");
            snapshot.Restore();
            Check(Scalar(source, "PRAGMA user_version;") == "8", "rollback anterior a ativacao restaura user_version 8");
            Check(Scalar(source, "SELECT value FROM update_sentinel;") == "committed-in-wal" &&
                Scalar(source, "SELECT count(*) FROM sqlite_master WHERE name='print_start_identities';") == "0",
                "rollback restaura linhas WAL antigas e remove schema candidato");
            Check(Scalar(source, "SELECT state FROM processed_commands WHERE command_id='never-recover-in-validation';") == "processing",
                "rollback preserva estado original do comando sem repeticao");

            using (var writer = source.BeginTransaction(deferred: false))
            {
                var busy = new AgentUpdateDatabaseSnapshot(database, Path.Combine(root, "busy.sqlite"));
                var refused = false;
                try { busy.Capture(); }
                catch (SqliteException error) when (error.SqliteErrorCode is 5 or 6) { refused = true; }
                Check(refused && !busy.Created, "writer ativo impede snapshot em vez de assumir quiescencia");
                writer.Rollback();
            }

            snapshot.BeginActivation();
            Execute(source, "INSERT INTO update_sentinel VALUES('after-activation');");
            var rejected = false;
            try { snapshot.Restore(); }
            catch (InvalidOperationException) { rejected = true; }
            Check(rejected && Scalar(source, "SELECT count(*) FROM update_sentinel;") == "2",
                "ativacao impede snapshot antigo de apagar novos registros");

            Execute(source, "PRAGMA user_version=99;");
            var failed = RunCandidate(candidate,
                ["--validate-update", "--data-dir", data, "--validation-nonce", Guid.NewGuid().ToString("N")], api);
            Check(failed.ExitCode != 0 && Scalar(source, "PRAGMA user_version;") == "99" && !trap.Pending(),
                "schema futuro falha sem abrir operacao ou alterar user_version");

            var name = @"Local\FilaAgentUpdateFixture-" + Guid.NewGuid().ToString("N");
            using var observer = new Mutex(initiallyOwned: false, name);
            using (var startup = new AgentUpdateStartupLease(name))
                Check(ReadMutexState(name) == "BUSY", "outro processo nao adquire startup durante lease");
            Check(ReadMutexState(name) == "FREE", "ReleaseMutex libera startup mesmo com outro handle vivo");
            Check(File.Exists(marker), "validador e rollback isolado preservam marcador ate commit explicito");
            Console.WriteLine($"{checks} verificacoes de pre-ativacao passaram.");
        }
        finally
        {
            SqliteConnection.ClearAllPools();
            if (!string.Equals(Path.GetDirectoryName(root), Path.TrimEndingDirectorySeparator(Path.GetFullPath(Path.GetTempPath())), StringComparison.OrdinalIgnoreCase) ||
                !Path.GetFileName(root).StartsWith("fila-update-validation-contract-", StringComparison.Ordinal))
                throw new InvalidOperationException("Raiz temporaria desconhecida; limpeza interrompida.");
            Directory.Delete(root, recursive: true);
        }
    }

    private static SqliteConnection Open(string path)
    {
        var database = new SqliteConnection(new SqliteConnectionStringBuilder
            { DataSource = path, Pooling = false, DefaultTimeout = 1 }.ToString());
        database.Open();
        return database;
    }

    private static void Execute(SqliteConnection database, string sql)
    {
        using var command = database.CreateCommand();
        command.CommandText = sql;
        command.ExecuteNonQuery();
    }

    private static string? Scalar(SqliteConnection database, string sql)
    {
        using var command = database.CreateCommand();
        command.CommandText = sql;
        return command.ExecuteScalar()?.ToString();
    }

    private static (int ExitCode, int ProcessId, string Output, string Error) RunCandidate(string host, string[] args, string api)
    {
        var start = new ProcessStartInfo(host)
        {
            UseShellExecute = false, CreateNoWindow = true, WindowStyle = ProcessWindowStyle.Hidden,
            RedirectStandardOutput = true, RedirectStandardError = true
        };
        foreach (var argument in args) start.ArgumentList.Add(argument);
        start.Environment["FILA_AGENT_API_URL"] = api;
        start.Environment["FILA_AGENT_WS_URL"] = api.Replace("http:", "ws:");
        using var process = Process.Start(start) ?? throw new IOException("Candidato de teste nao iniciou.");
        var output = process.StandardOutput.ReadToEndAsync();
        var error = process.StandardError.ReadToEndAsync();
        if (!process.WaitForExit(20_000))
        {
            process.Kill(entireProcessTree: true);
            process.WaitForExit();
            throw new InvalidOperationException("Candidato de teste nao encerrou sem iniciar runtime.");
        }
        return (process.ExitCode, process.Id, output.GetAwaiter().GetResult(), error.GetAwaiter().GetResult());
    }

    private static string? ReadMutexState(string name)
    {
        var executable = Environment.ProcessPath!;
        var start = new ProcessStartInfo(executable)
            { UseShellExecute = false, CreateNoWindow = true, RedirectStandardOutput = true };
        if (Path.GetFileNameWithoutExtension(executable).Equals("dotnet", StringComparison.OrdinalIgnoreCase))
            start.ArgumentList.Add(Assembly.GetExecutingAssembly().Location);
        start.ArgumentList.Add("--check-startup-mutex");
        start.ArgumentList.Add(name);
        using var child = Process.Start(start) ?? throw new IOException("Helper de mutex nao iniciou.");
        var output = child.StandardOutput.ReadLine();
        if (!child.WaitForExit(10_000)) throw new InvalidOperationException("Helper de mutex nao encerrou.");
        return output;
    }

    private static void CopyDirectory(string source, string destination)
    {
        Directory.CreateDirectory(destination);
        foreach (var file in Directory.GetFiles(source)) File.Copy(file, Path.Combine(destination, Path.GetFileName(file)));
        foreach (var directory in Directory.GetDirectories(source))
            CopyDirectory(directory, Path.Combine(destination, Path.GetFileName(directory)));
    }
}
