using System.Security.Cryptography;
using FilaAgent.Setup;
using Microsoft.Data.Sqlite;

internal static class AgentLegacyUpdatePreflightChecks
{
    public static void Run()
    {
        var root = Directory.CreateTempSubdirectory("fila-legacy-preflight-contract-").FullName;
        var checks = 0;
        void Check(bool condition, string name)
        {
            if (!condition) throw new InvalidOperationException(name);
            Console.WriteLine("PASS " + name);
            checks++;
        }
        void Reject(string path, string name)
        {
            var rejected = false;
            try { AgentLegacyUpdatePreflight.RequireQuiescentDatabase(path); }
            catch (InvalidDataException) { rejected = true; }
            Check(rejected, name);
        }
        string Fixture(string mutation = "")
        {
            var path = Path.Combine(root, Guid.NewGuid().ToString("N") + ".sqlite");
            using var database = Open(path);
            Execute(database, Schema8);
            if (mutation.Length != 0) Execute(database, mutation);
            return path;
        }
        try
        {
            var empty = Fixture();
            var before = SHA256.HashData(File.ReadAllBytes(empty));
            var beforeFiles = Directory.GetFiles(root).Order().ToArray();
            var report = AgentLegacyUpdatePreflight.RequireQuiescentDatabase(empty);
            Check(report.SchemaVersion == 8 && report.CompletedCommands == 0 && report.PendingMetrics == 0,
                "banco legado schema8 vazio reconhecido sem migracao");
            Check(before.SequenceEqual(SHA256.HashData(File.ReadAllBytes(empty))) &&
                beforeFiles.SequenceEqual(Directory.GetFiles(root).Order()),
                "pre-verificacao preserva bytes e nao cria WAL SHM journal ou arquivos");
            var walMode = Fixture("PRAGMA journal_mode=WAL;");
            Check(AgentLegacyUpdatePreflight.RequireQuiescentDatabase(walMode).SchemaVersion == 8 &&
                !File.Exists(walMode + "-wal") && !File.Exists(walMode + "-shm"),
                "banco WAL encerrado limpo e lido immutable sem criar sidecars");

            var queued = Fixture("""
                INSERT INTO processed_commands VALUES('status','printer_status','completed','{"success":true}','before','before');
                INSERT INTO command_completions(command_id,result_json,created_at) VALUES('status','{"success":true}','before');
                INSERT INTO agent_events(event_type,payload_json,created_at,updated_at) VALUES('printer.status','{}','before','before');
                INSERT INTO production_metrics(print_job_id,idempotency_key,payload_json,created_at) VALUES('prior-job','metric-key','{}','before');
                """);
            var queuedBefore = SHA256.HashData(File.ReadAllBytes(queued));
            var pending = AgentLegacyUpdatePreflight.RequireQuiescentDatabase(queued);
            Check(pending.CompletedCommands == 1 && pending.PendingCompletions == 1 && pending.PendingEvents == 1 && pending.PendingMetrics == 1 &&
                queuedBefore.SequenceEqual(SHA256.HashData(File.ReadAllBytes(queued))),
                "outboxes legados nao fisicos preservados e contados sem entrega");

            Reject(Fixture("INSERT INTO processed_commands VALUES('busy','printer_status','processing',NULL,'before',NULL);"),
                "comando em processamento impede transicao");
            Reject(Fixture("INSERT INTO production_job_monitors VALUES('job','start','{}','before','before');"),
                "monitor legado impede transicao mesmo sem registro do inicio");
            foreach (var result in new[]
            {
                "{\"success\":true,\"result\":{\"started\":true}}",
                "{\"success\":false,\"code\":\"agent_restarted\"}",
                "{\"success\":false,\"code\":\"cancelled\"}",
                "{\"success\":true,\"code\":\"PRINT_START_UNCONFIRMED\"}",
                "{\"success\":false,\"error\":\"timeout\"}"
            })
            {
                var legacy = Fixture();
                using (var database = Open(legacy))
                using (var command = database.CreateCommand())
                {
                    command.CommandText = "INSERT INTO processed_commands VALUES('old-start','start_print','completed',$result,'before','before');";
                    command.Parameters.AddWithValue("$result", result);
                    command.ExecuteNonQuery();
                }
                Reject(legacy, "inicio legado sem identidade recusado: " + result);
            }
            Reject(Fixture("INSERT INTO processed_commands VALUES('old-start',' START_PRINT ','completed','{}','before','before');"),
                "variacao de caixa e espacos nao contorna inicio legado");
            Reject(Fixture("INSERT INTO processed_commands VALUES('unknown','future_command','completed','{\"success\":true}','before','before');"),
                "tipo de comando desconhecido recusado");
            foreach (var result in new[] { "not-json", "[]", "{}", "{\"success\":\"true\"}", "{\"success\":true,\"Success\":false}" })
            {
                var ambiguous = Fixture();
                using (var database = Open(ambiguous))
                using (var command = database.CreateCommand())
                {
                    command.CommandText = "INSERT INTO processed_commands VALUES('status','printer_status','completed',$result,'before','before');";
                    command.Parameters.AddWithValue("$result", result);
                    command.ExecuteNonQuery();
                }
                Reject(ambiguous, "resultado ambiguo recusado: " + result);
            }
            Reject(Fixture("INSERT INTO command_completions(command_id,result_json,created_at) VALUES('missing-start','{}','before');"),
                "conclusao orfa nao oculta inicio legado ausente");
            Reject(Fixture("INSERT INTO processed_commands VALUES('status','printer_status','completed','{\"success\":true}','before','before'); INSERT INTO command_completions(command_id,result_json,created_at) VALUES('status','{\"success\":false}','before');"),
                "resultado divergente na outbox recusado");
            foreach (var schema in new[] { 0, 7, 9, 11, 99 })
                Reject(Fixture($"PRAGMA user_version={schema};"), "schema desconhecido recusado: " + schema);
            Reject(Fixture("DROP TABLE production_job_monitors;"), "schema8 incompleto recusado");
            Reject(Fixture("ALTER TABLE processed_commands ADD COLUMN future_identity TEXT;"), "schema8 com coluna inesperada recusado");
            Reject(Fixture("ALTER TABLE processed_commands ADD COLUMN future_generated TEXT GENERATED ALWAYS AS (result_json) VIRTUAL;"),
                "coluna gerada nao fica oculta ao reconhecimento do schema");
            Reject(Fixture("CREATE TABLE future_state(id TEXT);"), "schema8 com tabela inesperada recusado");
            Reject(Fixture("CREATE TABLE sqliteX_hidden(id TEXT);"), "prefixo parecido com tabela interna nao oculta estrutura desconhecida");
            Reject(Fixture("CREATE VIEW ambiguous_state AS SELECT * FROM processed_commands;"), "view desconhecida recusada");
            foreach (var suffix in new[] { "-wal", "-shm", "-journal" })
            {
                var sidecar = Fixture();
                File.WriteAllText(sidecar + suffix, "do-not-delete");
                Reject(sidecar, "sidecar existente recusado sem ignorar WAL: " + suffix);
                Check(File.ReadAllText(sidecar + suffix) == "do-not-delete", "sidecar preservado: " + suffix);
            }
            var writerPath = Fixture();
            using (var writer = new FileStream(writerPath, FileMode.Open, FileAccess.ReadWrite, FileShare.ReadWrite))
                Reject(writerPath, "handle writer ativo impede inspecao presumidamente imutavel");
            var corrupt = Path.Combine(root, "corrupt.sqlite");
            File.WriteAllText(corrupt, "not a sqlite database");
            Reject(corrupt, "arquivo corrompido recusado");
            var missing = Path.Combine(root, "does-not-exist.sqlite");
            Reject(missing, "arquivo ausente recusado");
            Check(!File.Exists(missing), "arquivo ausente nao e criado pela pre-verificacao");
            Console.WriteLine($"{checks} verificacoes de banco legado passaram.");
        }
        finally
        {
            if (!string.Equals(Path.GetDirectoryName(root), Path.TrimEndingDirectorySeparator(Path.GetFullPath(Path.GetTempPath())), StringComparison.OrdinalIgnoreCase) ||
                !Path.GetFileName(root).StartsWith("fila-legacy-preflight-contract-", StringComparison.Ordinal))
                throw new InvalidOperationException("Raiz temporaria desconhecida; limpeza interrompida.");
            Directory.Delete(root, recursive: true);
        }
    }

    private static SqliteConnection Open(string path)
    {
        var database = new SqliteConnection(new SqliteConnectionStringBuilder { DataSource = path, Pooling = false }.ToString());
        database.Open();
        return database;
    }

    private static void Execute(SqliteConnection database, string sql)
    {
        using var command = database.CreateCommand();
        command.CommandText = sql;
        command.ExecuteNonQuery();
    }

    // Independently recreates the six persisted tables of release agent-v0.1.37.
    internal const string Schema8 = """
        CREATE TABLE processed_commands(command_id TEXT PRIMARY KEY,command_type TEXT NOT NULL,state TEXT NOT NULL CHECK(state IN ('processing','completed')),result_json TEXT,created_at TEXT NOT NULL,completed_at TEXT);
        CREATE TABLE command_completions(command_id TEXT PRIMARY KEY,result_json TEXT NOT NULL,created_at TEXT NOT NULL,attempts INTEGER NOT NULL DEFAULT 0,next_retry_at TEXT,last_error TEXT);
        CREATE TABLE agent_events(id INTEGER PRIMARY KEY AUTOINCREMENT,event_type TEXT NOT NULL,payload_json TEXT NOT NULL,created_at TEXT NOT NULL,attempts INTEGER NOT NULL DEFAULT 0,status TEXT NOT NULL DEFAULT 'pending',next_retry_at TEXT,last_error TEXT,updated_at TEXT);
        CREATE TABLE local_states(entity_type TEXT NOT NULL,entity_id TEXT NOT NULL,state_json TEXT NOT NULL,updated_at TEXT NOT NULL,PRIMARY KEY(entity_type,entity_id));
        CREATE TABLE production_metrics(id INTEGER PRIMARY KEY AUTOINCREMENT,print_job_id TEXT NOT NULL,idempotency_key TEXT NOT NULL UNIQUE,payload_json TEXT NOT NULL,created_at TEXT NOT NULL,attempts INTEGER NOT NULL DEFAULT 0,next_retry_at TEXT,last_error TEXT,status TEXT NOT NULL DEFAULT 'pending');
        CREATE TABLE production_job_monitors(print_job_id TEXT PRIMARY KEY,command_id TEXT NOT NULL,printer_json TEXT NOT NULL,started_at TEXT NOT NULL,created_at TEXT NOT NULL);
        PRAGMA user_version=8;
        """;
}
