using Microsoft.Data.Sqlite;

namespace FilaAgent.Setup;

// Call only while both command admission and host startup are held by the installer.
internal sealed class AgentUpdateDatabaseSnapshot(string databasePath, string snapshotPath)
{
    public bool Created { get; private set; }
    public bool ActivationStarted { get; private set; }

    public void Capture()
    {
        if (Created || ActivationStarted) throw new InvalidOperationException("Snapshot de atualizacao ja iniciado.");
        if (!File.Exists(databasePath)) return; // No previous business or runtime records to restore on a fresh install.
        using var source = Open(databasePath, SqliteOpenMode.ReadWrite);
        // A busy writer means our process barriers did not establish quiescence: fail before replacing files.
        using (var idle = source.BeginTransaction(deferred: false)) idle.Rollback();
        using var snapshot = Open(snapshotPath, SqliteOpenMode.ReadWriteCreate);
        source.BackupDatabase(snapshot); // Includes committed WAL pages; never copy the main file alone.
        Verify(snapshot);
        Created = true;
    }

    public void BeginActivation() => ActivationStarted = true;

    public void Restore()
    {
        if (ActivationStarted) throw new InvalidOperationException("A ativacao ja foi autorizada; o snapshot antigo nao pode substituir dados novos.");
        if (!Created) return;
        using var snapshot = Open(snapshotPath, SqliteOpenMode.ReadOnly);
        Verify(snapshot);
        using var destination = Open(databasePath, SqliteOpenMode.ReadWrite);
        snapshot.BackupDatabase(destination);
        Verify(destination);
    }

    private static SqliteConnection Open(string path, SqliteOpenMode mode)
    {
        var connection = new SqliteConnection(new SqliteConnectionStringBuilder
            { DataSource = path, Mode = mode, Pooling = false, DefaultTimeout = 1 }.ToString());
        try { connection.Open(); return connection; }
        catch { connection.Dispose(); throw; }
    }

    private static void Verify(SqliteConnection database)
    {
        using var query = database.CreateCommand();
        query.CommandText = "PRAGMA integrity_check;";
        if (!string.Equals(query.ExecuteScalar()?.ToString(), "ok", StringComparison.Ordinal))
            throw new InvalidDataException("Integridade do snapshot SQLite nao confirmada.");
    }
}
