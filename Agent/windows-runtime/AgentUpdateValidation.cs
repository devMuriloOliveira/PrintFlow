using System.Text.Json;
using Microsoft.Data.Sqlite;

namespace FilaAgent.Runtime;

/// <summary>A one-shot database check. Never constructs the operational runtime.</summary>
public static class AgentUpdateValidation
{
    public const string PendingFileName = "agent-update-pending.json";

    public static bool TryHandle(string[] args, string version)
    {
        if (!args.Contains("--validate-update", StringComparer.OrdinalIgnoreCase)) return false;
        try
        {
            string Required(string name)
            {
                var index = Array.FindIndex(args, value => value.Equals(name, StringComparison.OrdinalIgnoreCase));
                return index >= 0 && index + 1 < args.Length && !string.IsNullOrWhiteSpace(args[index + 1])
                    ? args[index + 1] : throw new ArgumentException($"Argumento obrigatorio: {name}.");
            }
            var directory = Required("--data-dir");
            if (!Path.IsPathFullyQualified(directory)) throw new ArgumentException("Diretorio de validacao deve ser absoluto.");
            var nonce = Required("--validation-nonce");
            if (!Guid.TryParseExact(nonce, "N", out _)) throw new ArgumentException("Identidade de validacao invalida.");
            var path = AgentLocalPaths.FromDataDirectory(directory).Database;
            using (var operations = new AgentLocalOperationsStore(path)) { }
            // This command is deliberately separate from RecoverInterruptedCommands and all cloud services.
            using var database = new SqliteConnection(new SqliteConnectionStringBuilder
                { DataSource = path, Mode = SqliteOpenMode.ReadOnly, Pooling = false }.ToString());
            database.Open();
            using var integrity = database.CreateCommand();
            integrity.CommandText = "PRAGMA integrity_check;";
            if (!string.Equals(integrity.ExecuteScalar()?.ToString(), "ok", StringComparison.Ordinal))
                throw new InvalidDataException("Integridade do banco local nao confirmada.");
            Console.Out.Write(JsonSerializer.Serialize(new { protocol = 1, nonce, version,
                processId = Environment.ProcessId, schemaVersion = AgentLocalOperationsStore.CurrentSchemaVersion }));
        }
        catch (Exception error)
        {
            Console.Error.Write(error.GetType().Name + ": " + error.Message);
            Environment.ExitCode = 1;
        }
        return true;
    }

    public static bool IsPendingInstallation(string hostDirectory) =>
        File.Exists(Path.GetFullPath(Path.Combine(hostDirectory, "..", PendingFileName)));
}
