using System.Globalization;
using System.Text.Json;
using Microsoft.Data.Sqlite;

namespace FilaAgent.Setup;

internal sealed record AgentLegacyUpdatePreflightReport(int SchemaVersion, long CompletedCommands,
    long PendingCompletions, long PendingEvents, long PendingMetrics);

// This inspection does not authorize an update. The caller must separately prevent
// host restarts and command admission, and confirm the physical printers are stopped.
internal static class AgentLegacyUpdatePreflight
{
    private static readonly IReadOnlyDictionary<string, string[]> Columns = new Dictionary<string, string[]>
    {
        ["processed_commands"] = ["command_id", "command_type", "state", "result_json", "created_at", "completed_at"],
        ["command_completions"] = ["command_id", "result_json", "created_at", "attempts", "next_retry_at", "last_error"],
        ["agent_events"] = ["id", "event_type", "payload_json", "created_at", "attempts", "status", "next_retry_at", "last_error", "updated_at"],
        ["local_states"] = ["entity_type", "entity_id", "state_json", "updated_at"],
        ["production_metrics"] = ["id", "print_job_id", "idempotency_key", "payload_json", "created_at", "attempts", "next_retry_at", "last_error", "status"],
        ["production_job_monitors"] = ["print_job_id", "command_id", "printer_json", "started_at", "created_at"]
    };
    private static readonly HashSet<string> KnownCommands = new(StringComparer.Ordinal)
    {
        "connect_printer", "disconnect_printer", "discover_printers", "printer_status",
        "printer_pause", "printer_resume", "printer_cancel", "slice_print_job"
    };

    public static AgentLegacyUpdatePreflightReport RequireQuiescentDatabase(string databasePath)
    {
        var path = Path.GetFullPath(databasePath);
        try
        {
            // Refuse writers and replacement during inspection. Never truncate sidecars:
            // even residual SHM requires separate recovery before this strict preflight.
            using var file = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.Read);
            RequireNoSidecars(path);
            using var database = new SqliteConnection(new SqliteConnectionStringBuilder
            {
                DataSource = new Uri(path).AbsoluteUri + "?immutable=1",
                Mode = SqliteOpenMode.ReadOnly,
                Cache = SqliteCacheMode.Private,
                Pooling = false,
                DefaultTimeout = 1
            }.ToString());
            database.Open();
            using (var queryOnly = database.CreateCommand())
            {
                queryOnly.CommandText = "PRAGMA query_only=ON;";
                queryOnly.ExecuteNonQuery();
            }
            if (!string.Equals(Scalar(database, "PRAGMA integrity_check;")?.ToString(), "ok", StringComparison.Ordinal))
                throw new InvalidDataException("Integridade do banco legado nao confirmada.");
            var schema = Count(database, "PRAGMA user_version;");
            if (schema != 8) throw new InvalidDataException("Somente o schema legado 8 foi reconhecido nesta pre-verificacao.");
            RequireKnownSchema(database);
            if (Count(database, "SELECT count(*) FROM production_job_monitors;") != 0)
                throw new InvalidDataException("Existem monitores legados; confirme e reconcilie as impressoes antes da transicao.");
            if (Count(database, "SELECT count(*) FROM command_completions c LEFT JOIN processed_commands p ON p.command_id=c.command_id WHERE p.command_id IS NULL OR c.result_json IS NOT p.result_json;") != 0)
                throw new InvalidDataException("Conclusao legada sem comando correspondente ou com resultado divergente.");
            long completed = 0;
            using (var command = database.CreateCommand())
            {
                command.CommandText = "SELECT command_id,command_type,state,result_json FROM processed_commands;";
                using var reader = command.ExecuteReader();
                while (reader.Read())
                {
                    if (reader.IsDBNull(0) || string.IsNullOrWhiteSpace(reader.GetString(0)) ||
                        reader.IsDBNull(1) || reader.IsDBNull(2) || reader.GetString(2) != "completed")
                        throw new InvalidDataException("Comando legado pendente ou ambiguo impede a transicao.");
                    var type = reader.GetString(1);
                    // Success without a monitor may mean the monitor was lost. Failure
                    // may have occurred after a physical send. Schema 8 cannot bind a
                    // declaration of stopped to that start; do not invent an identity.
                    if (type.Trim().Equals("start_print", StringComparison.OrdinalIgnoreCase))
                        throw new InvalidDataException("Inicio legado sem identidade verificavel exige reconciliacao assistida.");
                    if (!KnownCommands.Contains(type) || reader.IsDBNull(3))
                        throw new InvalidDataException("Tipo ou resultado de comando legado nao reconhecido.");
                    using var result = JsonDocument.Parse(reader.GetString(3));
                    if (result.RootElement.ValueKind != JsonValueKind.Object ||
                        !result.RootElement.TryGetProperty("success", out var success) ||
                        success.ValueKind is not (JsonValueKind.True or JsonValueKind.False))
                        throw new InvalidDataException("Resultado legado ambiguo impede a transicao.");
                    if (result.RootElement.EnumerateObject().GroupBy(property => property.Name, StringComparer.OrdinalIgnoreCase)
                        .Any(group => group.Count() != 1) ||
                        result.RootElement.TryGetProperty("code", out var code) &&
                        code.ValueKind == JsonValueKind.String && code.GetString() == "PRINT_START_UNCONFIRMED")
                        throw new InvalidDataException("Resultado legado conflitante ou inicio nao confirmado.");
                    completed++;
                }
            }
            RequireNoSidecars(path);
            return new AgentLegacyUpdatePreflightReport(8, completed,
                Count(database, "SELECT count(*) FROM command_completions;"),
                Count(database, "SELECT count(*) FROM agent_events;"),
                Count(database, "SELECT count(*) FROM production_metrics;"));
        }
        catch (Exception error) when (error is SqliteException or JsonException or IOException or UnauthorizedAccessException)
        {
            throw new InvalidDataException("Banco legado indisponivel, desconhecido ou ambiguo; transicao nao autorizada.", error);
        }
    }

    private static void RequireNoSidecars(string path)
    {
        foreach (var suffix in new[] { "-wal", "-shm", "-journal" })
            if (File.Exists(path + suffix))
                throw new InvalidDataException("Sidecar SQLite existente exige recuperacao assistida antes da pre-verificacao: " + suffix);
    }

    private static void RequireKnownSchema(SqliteConnection database)
    {
        var tables = new HashSet<string>(StringComparer.Ordinal);
        using (var command = database.CreateCommand())
        {
            command.CommandText = "SELECT type,name FROM sqlite_master WHERE name NOT GLOB 'sqlite_*';";
            using var reader = command.ExecuteReader();
            while (reader.Read())
            {
                var type = reader.GetString(0);
                if (type == "index") continue;
                if (type != "table" || !Columns.ContainsKey(reader.GetString(1)))
                    throw new InvalidDataException("Estrutura SQLite legada desconhecida.");
                tables.Add(reader.GetString(1));
            }
        }
        if (!tables.SetEquals(Columns.Keys)) throw new InvalidDataException("Estrutura SQLite legada incompleta.");
        foreach (var (table, expected) in Columns)
        {
            var actual = new HashSet<string>(StringComparer.Ordinal);
            using var command = database.CreateCommand();
            command.CommandText = $"PRAGMA table_xinfo({table});";
            using var reader = command.ExecuteReader();
            while (reader.Read()) actual.Add(reader.GetString(1));
            if (!actual.SetEquals(expected)) throw new InvalidDataException("Colunas legadas desconhecidas: " + table);
        }
    }

    private static object? Scalar(SqliteConnection database, string sql)
    {
        using var command = database.CreateCommand();
        command.CommandText = sql;
        return command.ExecuteScalar();
    }

    private static long Count(SqliteConnection database, string sql) =>
        Convert.ToInt64(Scalar(database, sql), CultureInfo.InvariantCulture);
}
