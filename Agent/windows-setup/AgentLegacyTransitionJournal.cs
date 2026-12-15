using System.Text.Json;
using System.Text.Json.Serialization;

namespace FilaAgent.Setup;

internal enum AgentLegacyTransitionPhase
{
    Prepared = 0,
    EvacuationStarted = 1,
    Evacuated = 2,
    CandidateValidated = 3,
    ActivationAuthorized = 4,
    Completed = 5
}

// Recovery evidence only. This helper does not stop runtimes, move executables,
// restore databases, or authorize bypassing the legacy installation guard.
// Keep the directory and all records after interruption, including partial files.
internal sealed class AgentLegacyTransitionJournal : IDisposable
{
    private const string ManifestName = "transition.json";
    private const string LeaseName = "transition.lock";
    private const string RecoveryName = "recovery.json";
    private const string DatabaseRestoredName = "recovery-database-restored.json";
    private const string RecoveryCompletedName = "recovery-completed.json";
    private static readonly JsonSerializerOptions Json = new()
    {
        UnmappedMemberHandling = JsonUnmappedMemberHandling.Disallow
    };
    private readonly string _root;
    private readonly FileStream _lease;
    private readonly Manifest _manifest;
    private bool _disposed;

    private sealed record Manifest(int Format, Guid OperationId, string InstallationRoot, string EvacuationRoot,
        string BackupRoot, string DataRoot);
    private sealed record PhaseRecord(Guid OperationId, AgentLegacyTransitionPhase Phase);
    private sealed record RecoveryRecord(Guid OperationId, string ArchiveSha256, string SnapshotSha256);

    private AgentLegacyTransitionJournal(string root, FileStream lease, Manifest manifest)
    {
        _root = root;
        _lease = lease;
        _manifest = manifest;
    }

    public static AgentLegacyTransitionJournal Create(string journalRoot, string installationRoot,
        string evacuationRoot, string backupRoot, string dataRoot)
    {
        var paths = ValidatePaths(journalRoot, installationRoot, evacuationRoot, backupRoot, dataRoot);
        Directory.CreateDirectory(paths[0]);
        var lease = Acquire(paths[0]);
        try
        {
            if (Directory.EnumerateFileSystemEntries(paths[0]).Any(path => Path.GetFileName(path) != LeaseName))
                throw new InvalidDataException("Journal existente exige recuperacao; nao pode ser reinicializado.");
            var manifest = new Manifest(1, Guid.NewGuid(), paths[1], paths[2], paths[3], paths[4]);
            WriteNew(Path.Combine(paths[0], ManifestName), manifest);
            WriteNew(PhasePath(paths[0], AgentLegacyTransitionPhase.Prepared),
                new PhaseRecord(manifest.OperationId, AgentLegacyTransitionPhase.Prepared));
            var journal = new AgentLegacyTransitionJournal(paths[0], lease, manifest);
            _ = journal.Phase;
            return journal;
        }
        catch { lease.Dispose(); throw; }
    }

    public static AgentLegacyTransitionJournal Open(string journalRoot, string installationRoot,
        string evacuationRoot, string backupRoot, string dataRoot)
    {
        var paths = ValidatePaths(journalRoot, installationRoot, evacuationRoot, backupRoot, dataRoot);
        if (!Directory.Exists(paths[0])) throw new DirectoryNotFoundException("Journal de transicao ausente.");
        var lease = Acquire(paths[0]);
        try
        {
            var manifest = Read<Manifest>(Path.Combine(paths[0], ManifestName));
            var expected = new Manifest(1, manifest.OperationId, paths[1], paths[2], paths[3], paths[4]);
            if (manifest.OperationId == Guid.Empty || manifest != expected)
                throw new InvalidDataException("Identidade ou caminhos do journal divergentes.");
            var journal = new AgentLegacyTransitionJournal(paths[0], lease, manifest);
            _ = journal.Phase;
            return journal;
        }
        catch { lease.Dispose(); throw; }
    }

    public AgentLegacyTransitionPhase Phase
    {
        get
        {
            ObjectDisposedException.ThrowIf(_disposed, this);
            _ = ValidatePaths(_root, _manifest.InstallationRoot, _manifest.EvacuationRoot,
                _manifest.BackupRoot, _manifest.DataRoot);
            if (Read<Manifest>(Path.Combine(_root, ManifestName)) != _manifest)
                throw new InvalidDataException("Manifesto de transicao alterado.");
            var records = Directory.EnumerateFileSystemEntries(_root)
                .Where(path => !IsPendingRecord(path) && Path.GetFileName(path) is not (ManifestName or LeaseName or RecoveryName or DatabaseRestoredName or RecoveryCompletedName)).ToArray();
            if (records.Length == 0)
            {
                if (new[] { RecoveryName, DatabaseRestoredName, RecoveryCompletedName }.Any(name => Path.Exists(Path.Combine(_root, name))))
                    throw new InvalidDataException("Evidencia de recuperacao sem fase inicial.");
                // Manifest was committed but Setup died before phase zero. No
                // destructive step can precede the durable Prepared record.
                WriteNew(PhasePath(_root, AgentLegacyTransitionPhase.Prepared), new PhaseRecord(_manifest.OperationId, AgentLegacyTransitionPhase.Prepared));
                records = [PhasePath(_root, AgentLegacyTransitionPhase.Prepared)];
            }
            if (records.Length is < 1 or > 6) throw new InvalidDataException("Fases de transicao invalidas.");
            for (var index = 0; index < records.Length; index++)
            {
                var phase = (AgentLegacyTransitionPhase)index;
                var expectedPath = PhasePath(_root, phase);
                if (!records.Contains(expectedPath, StringComparer.OrdinalIgnoreCase) ||
                    Read<PhaseRecord>(expectedPath) != new PhaseRecord(_manifest.OperationId, phase))
                    throw new InvalidDataException("Journal parcial ou com fase divergente; recuperacao assistida necessaria.");
            }
            return (AgentLegacyTransitionPhase)(records.Length - 1);
        }
    }

    public void Advance(AgentLegacyTransitionPhase next)
    {
        var current = Phase;
        if (Path.Exists(Path.Combine(_root, RecoveryName)) || Path.Exists(Path.Combine(_root, DatabaseRestoredName)))
            throw new InvalidOperationException("Recuperacao iniciada; a transicao nao pode autorizar o candidato.");
        if (!Enum.IsDefined(next) || (int)next != (int)current + 1)
            throw new InvalidOperationException("Fases devem avancar uma unica etapa, sem repetir ou retroceder.");
        // A crash while writing leaves a partial record. Open then fails closed,
        // including when the interrupted record would authorize activation.
        WriteNew(PhasePath(_root, next), new PhaseRecord(_manifest.OperationId, next));
        if (Phase != next) throw new InvalidDataException("Persistencia da fase nao confirmada.");
    }

    public void RequirePreActivationRestore()
    {
        if (Phase >= AgentLegacyTransitionPhase.ActivationAuthorized)
            throw new InvalidOperationException("Ativacao autorizada; restaure somente por recuperacao assistida sem substituir dados novos.");
    }

    internal void RequirePreActivationRestoreFor(string installationRoot)
    {
        if (!string.Equals(Path.TrimEndingDirectorySeparator(Path.GetFullPath(installationRoot)),
                _manifest.InstallationRoot, StringComparison.OrdinalIgnoreCase))
            throw new InvalidDataException("Journal pertence a outra instalacao.");
        RequirePreActivationRestore();
    }

    internal void RequireRecoveryDatabasePaths(string databasePath, string snapshotPath)
    {
        RequirePreActivationRestore();
        if (!Path.GetFullPath(databasePath).Equals(Path.Combine(_manifest.DataRoot, "agent-operations.sqlite"), StringComparison.OrdinalIgnoreCase) ||
            !Within(Path.GetFullPath(snapshotPath), _manifest.BackupRoot) ||
            Path.GetFullPath(snapshotPath).Equals(_manifest.BackupRoot, StringComparison.OrdinalIgnoreCase))
            throw new InvalidDataException("Banco ou snapshot nao pertencem aos caminhos do journal.");
    }

    internal bool PrepareRecovery(string archiveSha256, string snapshotSha256)
    {
        RequirePreActivationRestore();
        var expected = new RecoveryRecord(_manifest.OperationId, archiveSha256, snapshotSha256);
        var intent = Path.Combine(_root, RecoveryName);
        var restored = Path.Combine(_root, DatabaseRestoredName);
        if (!Path.Exists(intent))
        {
            if (Path.Exists(restored)) throw new InvalidDataException("Conclusao de recuperacao sem intencao persistente.");
            WriteNew(intent, expected);
        }
        if (Read<RecoveryRecord>(intent) != expected) throw new InvalidDataException("Recuperacao pertence a outro backup ou snapshot.");
        if (!Path.Exists(restored)) return false;
        if (Read<RecoveryRecord>(restored) != expected) throw new InvalidDataException("Conclusao do banco divergente.");
        return true;
    }

    internal void RecordRecoveryDatabaseRestored(string archiveSha256, string snapshotSha256)
    {
        if (PrepareRecovery(archiveSha256, snapshotSha256)) return;
        WriteNew(Path.Combine(_root, DatabaseRestoredName), new RecoveryRecord(_manifest.OperationId, archiveSha256, snapshotSha256));
        if (!PrepareRecovery(archiveSha256, snapshotSha256)) throw new InvalidDataException("Persistencia da restauracao nao confirmada.");
    }

    internal bool RecoveryCompleted
    {
        get
        {
            RequirePreActivationRestore();
            var completed = Path.Combine(_root, RecoveryCompletedName);
            if (!Path.Exists(completed)) return false;
            var intent = Read<RecoveryRecord>(Path.Combine(_root, RecoveryName));
            if (intent.OperationId != _manifest.OperationId || Read<RecoveryRecord>(Path.Combine(_root, DatabaseRestoredName)) != intent ||
                Read<RecoveryRecord>(completed) != intent) throw new InvalidDataException("Conclusao de recuperacao divergente.");
            return true;
        }
    }

    internal void RecordRecoveryCompleted(string archiveSha256, string snapshotSha256)
    {
        if (!PrepareRecovery(archiveSha256, snapshotSha256)) throw new InvalidOperationException("Banco ainda nao restaurado.");
        if (RecoveryCompleted) return;
        WriteNew(Path.Combine(_root, RecoveryCompletedName), new RecoveryRecord(_manifest.OperationId, archiveSha256, snapshotSha256));
        if (!RecoveryCompleted) throw new InvalidDataException("Conclusao da recuperacao nao confirmada.");
    }

    private static FileStream Acquire(string root)
    {
        var path = Path.Combine(root, LeaseName);
        try
        {
            if ((File.GetAttributes(path) & (FileAttributes.ReparsePoint | FileAttributes.Directory)) != 0)
                throw new InvalidDataException("Lease de transicao nao e arquivo regular.");
        }
        catch (FileNotFoundException) { }
        return new FileStream(path, FileMode.OpenOrCreate, FileAccess.ReadWrite, FileShare.None);
    }

    private static string PhasePath(string root, AgentLegacyTransitionPhase phase) =>
        Path.Combine(root, $"phase-{(int)phase:D2}.json");

    private static T Read<T>(string path)
    {
        if ((File.GetAttributes(path) & (FileAttributes.ReparsePoint | FileAttributes.Directory)) != 0)
            throw new InvalidDataException("Registro de transicao nao e arquivo regular.");
        using var file = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.Read);
        if (file.Length > 32768) throw new InvalidDataException("Registro de transicao excede limite.");
        return JsonSerializer.Deserialize<T>(file, Json) ?? throw new InvalidDataException("Registro vazio.");
    }

    private static void WriteNew<T>(string path, T value)
    {
        var pending = Path.Combine(Path.GetDirectoryName(path)!, $".fila-transition-{Guid.NewGuid():N}.pending");
        using (var file = new FileStream(pending, FileMode.CreateNew, FileAccess.Write, FileShare.None,
                   bufferSize: 4096, FileOptions.WriteThrough))
        {
            JsonSerializer.Serialize(file, value, Json);
            file.Flush(flushToDisk: true);
        }
        // Same-directory, no-overwrite rename publishes either no record or one
        // complete flushed record. Interrupted staging remains inert evidence.
        File.Move(pending, path, overwrite: false);
    }

    private static bool IsPendingRecord(string path)
    {
        var name = Path.GetFileName(path);
        if (!name.StartsWith(".fila-transition-", StringComparison.Ordinal) || !name.EndsWith(".pending", StringComparison.Ordinal) ||
            !Guid.TryParseExact(name[17..^8], "N", out _)) return false;
        if ((File.GetAttributes(path) & (FileAttributes.Directory | FileAttributes.ReparsePoint)) != 0)
            throw new InvalidDataException("Registro temporario de transicao deve ser arquivo regular.");
        return true;
    }

    private static string[] ValidatePaths(params string[] supplied)
    {
        if (!OperatingSystem.IsWindows()) throw new PlatformNotSupportedException("Journal exige caminhos Windows.");
        var paths = supplied.Select(path =>
        {
            // Reject aliases rather than guessing their identity. No UNC, device,
            // alternate-stream, short-name, trailing-dot, or junction paths.
            if (string.IsNullOrWhiteSpace(path) || !Path.IsPathFullyQualified(path) ||
                path.StartsWith("\\\\", StringComparison.Ordinal) || path.Contains('~') ||
                path.Skip(2).Contains(':') || path.Split('\\', '/').Skip(1).Any(part =>
                    part.EndsWith(' ') || (part.EndsWith('.') && part is not "." and not "..")))
                throw new InvalidOperationException("Caminho de transicao exige diretorio local explicito sem aliases.");
            var full = Path.TrimEndingDirectorySeparator(Path.GetFullPath(path));
            if (full.Length <= 3) throw new InvalidOperationException("Raiz de volume nao pode ser alvo da transicao.");
            for (var current = full; current is not null; current = Path.GetDirectoryName(current))
            {
                try
                {
                    var attributes = File.GetAttributes(current);
                    if ((attributes & FileAttributes.ReparsePoint) != 0 || (attributes & FileAttributes.Directory) == 0)
                        throw new InvalidOperationException("Caminho de transicao contem arquivo ou reparse point.");
                }
                catch (FileNotFoundException) { }
                catch (DirectoryNotFoundException) { }
            }
            return full;
        }).ToArray();
        for (var left = 0; left < paths.Length; left++)
            for (var right = left + 1; right < paths.Length; right++)
                if (Within(paths[left], paths[right]) || Within(paths[right], paths[left]))
                    throw new InvalidOperationException("Diretorios da transicao devem ser separados e nao sobrepostos.");
        return paths;
    }

    private static bool Within(string path, string parent) => path.Equals(parent, StringComparison.OrdinalIgnoreCase) ||
        path.StartsWith(parent + Path.DirectorySeparatorChar, StringComparison.OrdinalIgnoreCase);

    public void Dispose()
    {
        if (_disposed) return;
        _disposed = true;
        _lease.Dispose();
    }
}
