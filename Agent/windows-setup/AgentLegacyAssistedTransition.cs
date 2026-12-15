using System.Text.Json;
using System.Security.Cryptography;
using System.Diagnostics;
using FilaAgent.Runtime;
using Microsoft.Data.Sqlite;

namespace FilaAgent.Setup;

// Only for an explicitly assisted, stopped 0.1.37 installation. Ordinary updates
// retain their maintenance-protocol requirement. Recovery never launches a host.
internal sealed class AgentLegacyAssistedTransition : IDisposable
{
    private readonly string _installation;
    private readonly string _data;
    private readonly string _operation;
    private readonly AgentLegacyTransitionJournal _journal;
    private string Backup => Path.Combine(_operation, "backup");
    private string Archive => Path.Combine(Backup, "installation.zip");
    private string Snapshot => Path.Combine(Backup, "before.sqlite");
    private string Database => AgentLocalPaths.FromDataDirectory(_data).Database;
    private string Evacuation => Path.Combine(_operation, "evacuation");
    private string Pending => Path.Combine(_installation, AgentUpdateValidation.PendingFileName);
    private sealed record Candidate(string Version, string HostSha256, string PackageSha256);
    public bool ActivationAuthorized => _journal.Phase >= AgentLegacyTransitionPhase.ActivationAuthorized;

    private AgentLegacyAssistedTransition(string installation, string data, string operation, AgentLegacyTransitionJournal journal)
    { _installation = installation; _data = data; _operation = operation; _journal = journal; }

    // File sharing is enforced across Windows sessions, unlike Local\\ mutexes.
    // Every cooperating Setup uses the same path, including ordinary updates.
    public static FileStream AcquireInstallationLease(string installation)
    {
        installation = Path.TrimEndingDirectorySeparator(Path.GetFullPath(installation));
        using var parent = AgentLegacyHandleRename.AcquireDestination(Path.GetDirectoryName(installation)!);
        var path = installation + ".setup.lock";
        if (Path.Exists(path) && (File.GetAttributes(path) & (FileAttributes.Directory | FileAttributes.ReparsePoint)) != 0)
            throw new InvalidDataException("Lease do instalador deve ser arquivo regular.");
        return new FileStream(path, FileMode.OpenOrCreate, FileAccess.ReadWrite, FileShare.None);
    }

    public static AgentLegacyAssistedTransition Prepare(string installation, string data, Action<string>? checkpoint = null)
    {
        installation = Path.TrimEndingDirectorySeparator(Path.GetFullPath(installation));
        data = Path.TrimEndingDirectorySeparator(Path.GetFullPath(data));
        var operation = installation + ".legacy-update";
        using (var package = JsonDocument.Parse(File.ReadAllText(Path.Combine(installation, "package.json"))))
            if (package.RootElement.GetProperty("version").GetString() != "0.1.37")
                throw new InvalidOperationException("Atualizacao assistida reconhece apenas a versao 0.1.37.");
        if (Path.Exists(operation))
        {
            if (File.Exists(Path.Combine(operation, "journal", "transition.json"))) RequireNoInterruptedTransition(installation, data);
            else RequireUntouchedPreparation(installation, data, operation);
            Directory.Move(operation, operation + ".history-" + Guid.NewGuid().ToString("N"));
        }
        Directory.CreateDirectory(Path.Combine(operation, "backup"));
        var archive = Path.Combine(operation, "backup", "installation.zip");
        AgentLegacyExecutableBackup.Capture(installation, archive);
        using var barrier = AgentLegacyStartupBarrier.Acquire(installation);
        barrier.VerifyBackup(archive);
        var databasePath = AgentLocalPaths.FromDataDirectory(data).Database;
        // Finish the snapshot before committing the first journal record. Until
        // that manifest exists no destructive operation is permitted.
        // A forcibly stopped WAL runtime can leave committed pages in sidecars.
        // With host startup excluded, let SQLite back up all committed pages and
        // close its non-pooled connection before the strict immutable preflight.
        // Never discard a WAL/SHM file manually; a busy database still refuses.
        var snapshot = new AgentUpdateDatabaseSnapshot(databasePath, Path.Combine(operation, "backup", "before.sqlite"));
        snapshot.Capture();
        if (!snapshot.Created) throw new InvalidDataException("Snapshot do banco legado ausente.");
        _ = AgentLegacyUpdatePreflight.RequireQuiescentDatabase(databasePath);
        _ = AgentLegacyUpdatePreflight.RequireQuiescentDatabase(Path.Combine(operation, "backup", "before.sqlite"));
        var journal = AgentLegacyTransitionJournal.Create(Path.Combine(operation, "journal"), installation,
            Path.Combine(operation, "evacuation"), Path.Combine(operation, "backup"), data);
        var transition = new AgentLegacyAssistedTransition(installation, data, operation, journal);
        try
        {
            journal.Advance(AgentLegacyTransitionPhase.EvacuationStarted);
            checkpoint?.Invoke("before-retirement");
            barrier.RetireHeldExecutables(archive);
            barrier.Dispose();
            checkpoint?.Invoke("executables-retired");
            journal.Advance(AgentLegacyTransitionPhase.Evacuated);
            Directory.Move(installation, transition.Evacuation);
            // Persist the guard BEFORE copying the first candidate executable.
            Directory.CreateDirectory(installation);
            using (var pending = new FileStream(transition.Pending, FileMode.CreateNew, FileAccess.Write, FileShare.Read, 4096, FileOptions.WriteThrough))
            {
                JsonSerializer.Serialize(pending, new { operation, backup = transition.Backup });
                pending.Flush(flushToDisk: true);
            }
            checkpoint?.Invoke("candidate-guard-persisted");
            return transition;
        }
        catch { transition.Dispose(); throw; }
    }

    public void CandidateValidated()
    {
        using var package = JsonDocument.Parse(File.ReadAllText(Path.Combine(_installation, "package.json")));
        var candidate = new Candidate(package.RootElement.GetProperty("version").GetString()!,
            FileHash(Path.Combine(_installation, "host", "FilaAgent.exe")), FileHash(Path.Combine(_installation, "package.json")));
        var pending = Path.Combine(_operation, ".candidate-" + Guid.NewGuid().ToString("N") + ".pending");
        using (var output = new FileStream(pending, FileMode.CreateNew, FileAccess.Write, FileShare.None, 4096, FileOptions.WriteThrough))
        { JsonSerializer.Serialize(output, candidate); output.Flush(flushToDisk: true); }
        File.Move(pending, Path.Combine(_operation, "candidate.json"), overwrite: false);
        _journal.Advance(AgentLegacyTransitionPhase.CandidateValidated);
    }

    public void AuthorizeActivation(Action<string>? checkpoint = null)
    {
        if (!File.Exists(Pending)) throw new InvalidDataException("Marcador de pre-ativacao ausente.");
        VerifyCandidate(_installation, _operation);
        _journal.Advance(AgentLegacyTransitionPhase.ActivationAuthorized);
        checkpoint?.Invoke("activation-authorized");
        // A crash after the journal write conservatively forbids old snapshots,
        // even if the host has not started yet.
        File.Delete(Pending);
    }

    public void Complete() => _journal.Advance(AgentLegacyTransitionPhase.Completed);

    public static bool Recover(string installation, string data, Action<string>? checkpoint = null)
    {
        installation = Path.TrimEndingDirectorySeparator(Path.GetFullPath(installation));
        data = Path.TrimEndingDirectorySeparator(Path.GetFullPath(data));
        var operation = installation + ".legacy-update";
        if (!File.Exists(Path.Combine(operation, "journal", "transition.json")))
        {
            RequireUntouchedPreparation(installation, data, operation);
            Directory.Move(operation, operation + ".history-" + Guid.NewGuid().ToString("N"));
            return false;
        }
        using var journal = AgentLegacyTransitionJournal.Open(Path.Combine(operation, "journal"), installation,
            Path.Combine(operation, "evacuation"), Path.Combine(operation, "backup"), data);
        if (journal.Phase >= AgentLegacyTransitionPhase.ActivationAuthorized)
        {
            // Forward only. The authorized runtime may already have produced
            // business effects; never even open the old SQLite snapshot here.
            VerifyCandidate(installation, operation);
            var pending = Path.Combine(installation, AgentUpdateValidation.PendingFileName);
            if (File.Exists(pending)) File.Delete(pending);
            checkpoint?.Invoke("activation-resumed");
            return true;
        }
        journal.RequirePreActivationRestoreFor(installation);
        var archive = Path.Combine(operation, "backup", "installation.zip");
        // Validate the COMPLETE archive before moving any candidate directory.
        using var source = new FileStream(archive, FileMode.Open, FileAccess.Read, FileShare.Read);
        _ = AgentLegacyExecutableBackup.ReadCompleteHeld(installation, source);
        var snapshotPath = Path.Combine(operation, "backup", "before.sqlite");
        using var snapshot = new FileStream(snapshotPath, FileMode.Open, FileAccess.Read, FileShare.Read);
        if ((File.GetAttributes(snapshotPath) & (FileAttributes.Directory | FileAttributes.ReparsePoint)) != 0)
            throw new InvalidDataException("Snapshot deve ser arquivo regular sem reparse point.");
        foreach (var suffix in new[] { "-wal", "-shm", "-journal" })
            if (Path.Exists(snapshotPath + suffix)) throw new InvalidDataException("Snapshot de recuperacao contem sidecar.");
        using (var database = new SqliteConnection(new SqliteConnectionStringBuilder
               {
                   // The pinned snapshot is consolidated and immutable. A normal
                   // read-only WAL connection creates sidecars during inspection.
                   DataSource = new Uri(Path.GetFullPath(snapshotPath)).AbsoluteUri + "?immutable=1",
                   Mode = SqliteOpenMode.ReadOnly, Cache = SqliteCacheMode.Private, Pooling = false
               }.ToString()))
        {
            database.Open();
            using var query = database.CreateCommand();
            query.CommandText = "PRAGMA integrity_check;";
            if (query.ExecuteScalar()?.ToString() != "ok") throw new InvalidDataException("Snapshot de recuperacao sem integridade.");
            query.CommandText = "PRAGMA user_version;";
            if (Convert.ToInt32(query.ExecuteScalar()) != 8) throw new InvalidDataException("Snapshot de recuperacao nao e schema 8.");
        }
        source.Position = 0;
        snapshot.Position = 0;
        _ = journal.PrepareRecovery(Convert.ToHexString(SHA256.HashData(source)), Convert.ToHexString(SHA256.HashData(snapshot)));
        if (Directory.Exists(installation) && File.Exists(Path.Combine(installation, AgentUpdateValidation.PendingFileName)))
        {
            // Process inventory in Acquire refuses a still-running validation
            // process, including one surviving its parent's abrupt termination.
            if (Directory.EnumerateFiles(installation, "*.exe", SearchOption.AllDirectories).Any())
            {
                var candidateArchive = Path.Combine(operation, "candidate-retired.zip");
                if (!Path.Exists(candidateArchive)) AgentLegacyExecutableBackup.Capture(installation, candidateArchive);
                using var candidateBarrier = AgentLegacyStartupBarrier.Acquire(installation);
                // Windows can refuse a directory move while a child image is
                // held open, even with delete sharing. Retire exact verified
                // candidate objects first; the ZIP preserves their evidence.
                candidateBarrier.RetireHeldExecutables(candidateArchive, allowRetiredSubset: true);
            }
            var failedCandidate = Path.Combine(operation, "failed-candidate");
            if (Path.Exists(failedCandidate)) throw new InvalidOperationException("Candidato preservado ja existe; recuperacao assistida necessaria.");
            Directory.Move(installation, failedCandidate);
        }
        Directory.CreateDirectory(installation);
        // Recovery after partial retirement: validate and retire only the
        // remaining original objects. No old EXE may coexist with migrated DB.
        if (!File.Exists(Path.Combine(operation, "journal", "recovery-database-restored.json")) &&
            Directory.EnumerateFiles(installation, "*.exe", SearchOption.AllDirectories).Any())
        {
            using var remaining = AgentLegacyStartupBarrier.Acquire(installation);
            remaining.RetireHeldExecutables(archive, allowRetiredSubset: true);
        }
        AgentLegacyPreActivationRecovery.Restore(installation, archive,
            AgentLocalPaths.FromDataDirectory(data).Database, Path.Combine(operation, "backup", "before.sqlite"), journal, checkpoint);
        checkpoint?.Invoke("installation-recovered");
        return false;
    }

    public static void CompleteRecoveredActivation(string installation, string data)
    {
        var operation = Path.TrimEndingDirectorySeparator(Path.GetFullPath(installation)) + ".legacy-update";
        using var journal = AgentLegacyTransitionJournal.Open(Path.Combine(operation, "journal"), installation,
            Path.Combine(operation, "evacuation"), Path.Combine(operation, "backup"), data);
        VerifyCandidate(installation, operation);
        if (journal.Phase == AgentLegacyTransitionPhase.ActivationAuthorized) journal.Advance(AgentLegacyTransitionPhase.Completed);
        else if (journal.Phase != AgentLegacyTransitionPhase.Completed) throw new InvalidOperationException("Candidato nao foi autorizado.");
    }

    private static void VerifyCandidate(string installation, string operation)
    {
        using var input = new FileStream(Path.Combine(operation, "candidate.json"), FileMode.Open, FileAccess.Read, FileShare.Read);
        var candidate = JsonSerializer.Deserialize<Candidate>(input) ?? throw new InvalidDataException("Identidade do candidato ausente.");
        using var package = JsonDocument.Parse(File.ReadAllText(Path.Combine(installation, "package.json")));
        if (!Version.TryParse(candidate.Version, out var version) || version <= new Version(0, 1, 37) ||
            package.RootElement.GetProperty("version").GetString() != candidate.Version ||
            FileHash(Path.Combine(installation, "host", "FilaAgent.exe")) != candidate.HostSha256 ||
            FileHash(Path.Combine(installation, "package.json")) != candidate.PackageSha256)
            throw new InvalidDataException("Identidade do candidato autorizado diverge; dados atuais preservados.");
    }

    private static string FileHash(string path)
    {
        if ((File.GetAttributes(path) & (FileAttributes.Directory | FileAttributes.ReparsePoint)) != 0)
            throw new InvalidDataException("Identidade exige arquivo regular.");
        using var file = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.Read);
        return Convert.ToHexString(SHA256.HashData(file));
    }

    internal static (int ProcessId, long StartTicks)? FindInstalledListener(string installation, string port)
    {
        if (!int.TryParse(port, out var numericPort) || numericPort is < 1 or > 65535) return null;
        var info = new ProcessStartInfo(Path.Combine(Environment.SystemDirectory, "netstat.exe"))
        {
            UseShellExecute = false, CreateNoWindow = true, WindowStyle = ProcessWindowStyle.Hidden,
            RedirectStandardOutput = true, RedirectStandardError = true
        };
        foreach (var argument in new[] { "-ano", "-p", "tcp" }) info.ArgumentList.Add(argument);
        using var inventory = Process.Start(info) ?? throw new InvalidOperationException("Inventario TCP nao iniciou.");
        var output = inventory.StandardOutput.ReadToEndAsync();
        var errors = inventory.StandardError.ReadToEndAsync();
        if (!inventory.WaitForExit(5000)) { inventory.Kill(); inventory.WaitForExit(5000); return null; }
        if (inventory.ExitCode != 0) return null;
        var owner = output.GetAwaiter().GetResult().Split('\n').Select(line => line.Split((char[]?)null, StringSplitOptions.RemoveEmptyEntries))
            .Where(fields => fields.Length == 5 && fields[0].Equals("TCP", StringComparison.OrdinalIgnoreCase) &&
                fields[1] == "127.0.0.1:" + numericPort && fields[2].EndsWith(":0", StringComparison.Ordinal))
            .Select(fields => int.TryParse(fields[4], out var pid) ? pid : 0).Distinct().ToArray();
        _ = errors.GetAwaiter().GetResult();
        if (owner.Length != 1 || owner[0] <= 0) return null;
        try
        {
            using var process = Process.GetProcessById(owner[0]);
            var expected = Path.GetFullPath(Path.Combine(installation, "host", "FilaAgent.exe"));
            if (!File.Exists(expected)) expected = Path.GetFullPath(Path.Combine(installation, "host", "PrintFlowAgentHost.exe"));
            if (process.HasExited || !string.Equals(process.MainModule?.FileName, expected, StringComparison.OrdinalIgnoreCase)) return null;
            return (process.Id, process.StartTime.ToUniversalTime().Ticks);
        }
        catch (Exception error) when (error is ArgumentException or InvalidOperationException or System.ComponentModel.Win32Exception) { return null; }
    }

    private static void RequireUntouchedPreparation(string installation, string data, string operation)
    {
        if ((File.GetAttributes(operation) & (FileAttributes.Directory | FileAttributes.ReparsePoint)) != FileAttributes.Directory)
            throw new InvalidDataException("Diretorio de preparacao inesperado.");
        using var barrier = AgentLegacyStartupBarrier.Acquire(installation);
        _ = AgentLegacyUpdatePreflight.RequireQuiescentDatabase(AgentLocalPaths.FromDataDirectory(data).Database);
        using var package = JsonDocument.Parse(File.ReadAllText(Path.Combine(installation, "package.json")));
        if (package.RootElement.GetProperty("version").GetString() != "0.1.37") throw new InvalidDataException("Preparacao interrompida nao preserva a versao legada.");
    }

    public static void RequireNoInterruptedTransition(string installation, string data)
    {
        var operation = Path.TrimEndingDirectorySeparator(Path.GetFullPath(installation)) + ".legacy-update";
        if (!Directory.Exists(operation)) return;
        using var journal = AgentLegacyTransitionJournal.Open(Path.Combine(operation, "journal"), installation,
            Path.Combine(operation, "evacuation"), Path.Combine(operation, "backup"), data);
        if (journal.Phase != AgentLegacyTransitionPhase.Completed && !journal.RecoveryCompleted)
            throw new InvalidOperationException("Transicao legada incompleta; preserve os backups e execute --recover-legacy-update. Apos ativacao, nao restaure snapshot antigo.");
    }

    public void Dispose() => _journal.Dispose();
}
