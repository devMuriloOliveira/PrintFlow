using System.IO.Compression;
using System.Security.Cryptography;
using Microsoft.Data.Sqlite;

namespace FilaAgent.Setup;

// The caller must exclude the candidate and retire all legacy EXEs before
// recovery. Restores the complete support tree before DB and EXE publication.
// This does not stop tasks, remove a candidate tree, or
// authorize the legacy upgrade guard. Never launches a recovered executable.
internal static class AgentLegacyPreActivationRecovery
{
    internal static void Restore(string installationRoot, string archivePath, string databasePath,
        string snapshotPath, AgentLegacyTransitionJournal journal, Action<string>? checkpoint = null)
    {
        journal.RequirePreActivationRestoreFor(installationRoot);
        journal.RequireRecoveryDatabasePaths(databasePath, snapshotPath);
        using var installation = AgentLegacyHandleRename.AcquireDestination(installationRoot);
        using var dataDirectory = AgentLegacyHandleRename.AcquireDestination(Path.GetDirectoryName(databasePath)!);
        using var snapshotDirectory = AgentLegacyHandleRename.AcquireDestination(Path.GetDirectoryName(snapshotPath)!);
        using var archive = new FileStream(archivePath, FileMode.Open, FileAccess.Read, FileShare.Read);
        var entries = AgentLegacyExecutableBackup.VerifyHeld(installationRoot, archive);
        using var snapshotFile = snapshotDirectory.OpenFile(Path.GetFileName(snapshotPath), createNew: false);
        foreach (var suffix in new[] { "-wal", "-shm", "-journal" })
            if (File.Exists(snapshotPath + suffix) || Directory.Exists(snapshotPath + suffix))
                throw new InvalidDataException("Snapshot deve ser arquivo SQLite consolidado sem sidecars.");
        var archiveHash = Hash(archive);
        var snapshotHash = Hash(snapshotFile);
        var restored = journal.PrepareRecovery(archiveHash, snapshotHash);
        var expected = entries.ToDictionary(entry => Path.GetFullPath(Path.Combine(installationRoot, entry.RelativePath)), StringComparer.OrdinalIgnoreCase);
        foreach (var path in EnumerateExecutables(installationRoot))
        {
            if (!restored || !expected.TryGetValue(path, out var entry) || !Matches(path, entry))
                throw new InvalidDataException("Executavel preexistente nao e uma publicacao confirmada desta recuperacao.");
        }
        // Once DB restoration is durable, a published legacy EXE may already
        // have changed logs/configuration. Never replay old support over it.
        if (!restored) RestoreSupport(installationRoot, archive, checkpoint);
        if (!restored)
        {
            // Keep the DB name pinned while SQLite uses its regular API. The
            // installation must have no executable at this boundary. Backup is
            // transactional; a crash before its durable record permits retry.
            using var databaseName = new FileStream(databasePath, FileMode.Open, FileAccess.Read, FileShare.ReadWrite);
            if ((File.GetAttributes(databasePath) & FileAttributes.ReparsePoint) != 0)
                throw new InvalidDataException("Banco de recuperacao nao pode ser reparse point.");
            using var source = OpenDatabase(snapshotPath, SqliteOpenMode.ReadOnly);
            Verify(source);
            using (var version = source.CreateCommand())
            {
                version.CommandText = "PRAGMA user_version;";
                if (Convert.ToInt32(version.ExecuteScalar()) != 8) throw new InvalidDataException("Snapshot legado deve preservar schema 8.");
            }
            using var target = OpenDatabase(databasePath, SqliteOpenMode.ReadWrite);
            source.BackupDatabase(target);
            Verify(target);
            journal.RecordRecoveryDatabaseRestored(archiveHash, snapshotHash);
        }
        checkpoint?.Invoke("database-restored");
        // Once an EXE is published, an old scheduled task might start it. The
        // durable DB record therefore prevents EVERY resumed run from applying
        // the old snapshot again and erasing subsequent runtime records.
        archive.Position = 0;
        using var zip = new ZipArchive(archive, ZipArchiveMode.Read, leaveOpen: true);
        foreach (var entry in entries)
        {
            journal.RequirePreActivationRestoreFor(installationRoot);
            var path = Path.GetFullPath(Path.Combine(installationRoot, entry.RelativePath));
            using var destination = AgentLegacyHandleRename.AcquireDestination(Path.GetDirectoryName(path)!);
            if (File.Exists(path))
            {
                if (!Matches(path, entry)) throw new InvalidDataException("Colisao de executavel; nenhum arquivo e substituido.");
                continue;
            }
            // A killed writer may leave this unique partial file. Its name is
            // never an operational executable path; retain it as evidence.
            var pending = $".fila-recovery-{Guid.NewGuid():N}.pending";
            using (var output = destination.OpenFile(pending, createNew: true, renameable: true))
            {
                using var input = zip.GetEntry(entry.Payload)!.Open();
                input.CopyTo(output);
                output.Flush(flushToDisk: true);
                if (output.Length != entry.Length || Hash(output) != entry.Sha256)
                    throw new InvalidDataException("Executavel recuperado divergiu do backup.");
                destination.Rename(output.SafeFileHandle, Path.GetFileName(path));
            }
            checkpoint?.Invoke("executable-published:" + entry.RelativePath);
        }
        journal.RecordRecoveryCompleted(archiveHash, snapshotHash);
        checkpoint?.Invoke("recovery-complete");
    }

    private static void RestoreSupport(string root, FileStream archive, Action<string>? checkpoint)
    {
        var support = AgentLegacyExecutableBackup.ReadCompleteHeld(root, archive);
        // Check all collisions before creating support files or replacing SQLite.
        foreach (var entry in support.Files)
        {
            var path = Path.Combine(root, entry.RelativePath);
            if (Path.Exists(path) && (!File.Exists(path) || !Matches(path, entry)))
                throw new InvalidDataException("Arquivo de suporte existente diverge do backup integral.");
        }
        foreach (var relative in support.Directories.OrderBy(path => path.Count(character => character == '/')))
        {
            var path = Path.Combine(root, relative);
            if (Directory.Exists(path))
            {
                using var existing = AgentLegacyHandleRename.AcquireDestination(path);
            }
            else
            {
                using var parent = AgentLegacyHandleRename.AcquireDestination(Path.GetDirectoryName(path)!);
                parent.CreateChildDirectory(Path.GetFileName(path));
            }
        }
        archive.Position = 0;
        using var zip = new ZipArchive(archive, ZipArchiveMode.Read, leaveOpen: true);
        foreach (var entry in support.Files)
        {
            var path = Path.Combine(root, entry.RelativePath);
            using var destination = AgentLegacyHandleRename.AcquireDestination(Path.GetDirectoryName(path)!);
            if (File.Exists(path))
            {
                if (!Matches(path, entry)) throw new InvalidDataException("Suporte mudou durante recuperacao.");
                continue;
            }
            using var output = destination.OpenFile($".fila-recovery-{Guid.NewGuid():N}.pending", createNew: true, renameable: true);
            using var input = zip.GetEntry(entry.Payload)!.Open();
            input.CopyTo(output);
            output.Flush(flushToDisk: true);
            if (output.Length != entry.Length || Hash(output) != entry.Sha256) throw new InvalidDataException("Suporte restaurado diverge do backup.");
            destination.Rename(output.SafeFileHandle, Path.GetFileName(path));
        }
        checkpoint?.Invoke("support-restored");
    }

    private static IEnumerable<string> EnumerateExecutables(string root)
    {
        foreach (var path in Directory.EnumerateFileSystemEntries(root))
        {
            var attributes = File.GetAttributes(path);
            if ((attributes & FileAttributes.ReparsePoint) != 0) throw new InvalidDataException("Arvore de recuperacao contem reparse point.");
            if ((attributes & FileAttributes.Directory) != 0)
            {
                foreach (var child in EnumerateExecutables(path)) yield return child;
            }
            else if (Path.GetExtension(path).Equals(".exe", StringComparison.OrdinalIgnoreCase)) yield return path;
        }
    }

    private static bool Matches(string path, AgentLegacyExecutableBackupEntry entry)
    {
        using var file = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.Read);
        return file.Length == entry.Length && Hash(file) == entry.Sha256;
    }

    private static string Hash(FileStream file)
    {
        file.Position = 0;
        return Convert.ToHexString(SHA256.HashData(file));
    }

    private static SqliteConnection OpenDatabase(string path, SqliteOpenMode mode)
    {
        var connection = new SqliteConnection(new SqliteConnectionStringBuilder
        {
            // Snapshot bytes are pinned and sidecars were rejected above. Read
            // them without creating WAL/SHM files or changing the recovery input.
            DataSource = mode == SqliteOpenMode.ReadOnly ? new Uri(Path.GetFullPath(path)).AbsoluteUri + "?immutable=1" : path,
            Mode = mode, Cache = SqliteCacheMode.Private, Pooling = false, DefaultTimeout = 1
        }.ToString());
        try { connection.Open(); return connection; }
        catch { connection.Dispose(); throw; }
    }

    private static void Verify(SqliteConnection connection)
    {
        using var command = connection.CreateCommand();
        command.CommandText = "PRAGMA integrity_check;";
        if (command.ExecuteScalar()?.ToString() != "ok") throw new InvalidDataException("Banco de recuperacao falhou integridade.");
    }
}
