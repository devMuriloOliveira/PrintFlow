using System.IO.Compression;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.Json.Serialization;

namespace FilaAgent.Setup;

// Experimental staging only. Payloads retain an inert prefix even after a crash;
// no raw PE, original relative path or operational installation is restored here.
// Keep partial directories and the source ZIP for assisted recovery.
internal sealed class AgentLegacyRecoveryStage : IDisposable
{
    private const string LockName = "stage.lock";
    private const string CompleteName = "complete.json";
    internal const string DirectoryPrefix = "FilaAgentLegacyRecovery-";
    private static readonly byte[] Header = Encoding.ASCII.GetBytes("FILA_LEGACY_RECOVERY_V1\0");
    private static readonly JsonSerializerOptions Json = new() { UnmappedMemberHandling = JsonUnmappedMemberHandling.Disallow };
    private readonly AgentLegacyHandleRename.DestinationLease _destination;
    private readonly FileStream _lease;
    private bool _captureAttempted;
    private bool _disposed;
    public string Root { get; }
    private sealed record Completion(int Format, AgentLegacyExecutableBackupEntry[] Entries);

    private AgentLegacyRecoveryStage(string root, AgentLegacyHandleRename.DestinationLease destination, FileStream lease)
    { Root = root; _destination = destination; _lease = lease; }

    public static AgentLegacyRecoveryStage Create(string root)
    {
        root = ValidateRoot(root);
        var destination = AgentLegacyHandleRename.AcquireDestination(Path.GetDirectoryName(root)!);
        try
        {
            // FILE_CREATE plus the returned directory handle makes creation
            // exclusive without reopening the new name through an absolute path.
            destination.CreateChildDirectory(Path.GetFileName(root));
            return new(root, destination, destination.OpenFile(LockName, createNew: true));
        }
        catch { destination.Dispose(); throw; }
    }

    public static AgentLegacyRecoveryStage Open(string root)
    {
        root = ValidateRoot(root);
        var destination = AgentLegacyHandleRename.AcquireDestination(root);
        try { return new(root, destination, destination.OpenFile(LockName, createNew: false, exclusive: true)) { _captureAttempted = true }; }
        catch { destination.Dispose(); throw; }
    }

    public void Capture(string installationRoot, string archivePath, AgentLegacyTransitionJournal journal)
    {
        ObjectDisposedException.ThrowIf(_disposed, this);
        if (_captureAttempted) throw new InvalidOperationException("Tentativa de staging ja iniciada; preserve os arquivos existentes.");
        journal.RequirePreActivationRestoreFor(installationRoot);
        using var archive = new FileStream(archivePath, FileMode.Open, FileAccess.Read, FileShare.Read);
        var entries = AgentLegacyExecutableBackup.VerifyHeld(installationRoot, archive);
        _captureAttempted = true;
        archive.Position = 0;
        using (var zip = new ZipArchive(archive, ZipArchiveMode.Read, leaveOpen: true))
        {
            for (var index = 0; index < entries.Count; index++)
            {
                journal.RequirePreActivationRestoreFor(installationRoot);
                var expected = entries[index];
                using var input = zip.GetEntry(expected.Payload)!.Open();
                using var output = _destination.OpenFile(PayloadName(index), createNew: true);
                output.Write(Header);
                if (CopyAndHash(input, output, expected.Length) != expected.Sha256)
                    throw new InvalidDataException("Payload divergiu durante staging; preserve o parcial.");
                output.Flush(flushToDisk: true);
            }
        }
        journal.RequirePreActivationRestoreFor(installationRoot);
        using (var completed = _destination.OpenFile(CompleteName, createNew: true))
        {
            JsonSerializer.Serialize(completed, new Completion(1, entries.ToArray()), Json);
            completed.Flush(flushToDisk: true);
        }
        Verify(installationRoot, archivePath, journal);
    }

    public void Verify(string installationRoot, string archivePath, AgentLegacyTransitionJournal journal)
    {
        ObjectDisposedException.ThrowIf(_disposed, this);
        journal.RequirePreActivationRestoreFor(installationRoot);
        using var archive = new FileStream(archivePath, FileMode.Open, FileAccess.Read, FileShare.Read);
        var entries = AgentLegacyExecutableBackup.VerifyHeld(installationRoot, archive);
        using (var completed = _destination.OpenFile(CompleteName, createNew: false))
        {
            if (completed.Length is < 1 or > 2 * 1024 * 1024) throw new InvalidDataException("Registro de staging excede limite.");
            var manifest = JsonSerializer.Deserialize<Completion>(completed, Json);
            if (manifest is null || manifest.Format != 1 || manifest.Entries is null || !manifest.Entries.SequenceEqual(entries))
                throw new InvalidDataException("Registro de staging incompleto ou divergente do backup.");
        }
        var expectedNames = Enumerable.Range(0, entries.Count).Select(PayloadName).Append(LockName).Append(CompleteName).ToHashSet(StringComparer.OrdinalIgnoreCase);
        if (!Directory.EnumerateFileSystemEntries(Root).Select(Path.GetFileName).ToHashSet(StringComparer.OrdinalIgnoreCase).SetEquals(expectedNames))
            throw new InvalidDataException("Staging contem arquivos ausentes ou inesperados.");
        for (var index = 0; index < entries.Count; index++)
        {
            using var payload = _destination.OpenFile(PayloadName(index), createNew: false);
            var header = new byte[Header.Length];
            payload.ReadExactly(header);
            if (!header.SequenceEqual(Header) || payload.Length != Header.Length + entries[index].Length ||
                CopyAndHash(payload, Stream.Null, entries[index].Length) != entries[index].Sha256)
                throw new InvalidDataException("Container de recuperacao adulterado ou truncado.");
        }
        journal.RequirePreActivationRestoreFor(installationRoot);
    }

    private static string PayloadName(int index) => $"{index:D6}.recovery";

    private static string CopyAndHash(Stream input, Stream output, long expected)
    {
        using var hash = IncrementalHash.CreateHash(HashAlgorithmName.SHA256);
        var buffer = new byte[81920];
        long count = 0;
        int read;
        while ((read = input.Read(buffer)) != 0)
        {
            if (read > expected - count) throw new InvalidDataException("Payload excede limite do manifesto.");
            output.Write(buffer, 0, read);
            hash.AppendData(buffer, 0, read);
            count += read;
        }
        if (count != expected) throw new InvalidDataException("Payload truncado.");
        return Convert.ToHexString(hash.GetHashAndReset());
    }

    private static string ValidateRoot(string root)
    {
        if (!OperatingSystem.IsWindows() || string.IsNullOrWhiteSpace(root) || !Path.IsPathFullyQualified(root) ||
            root.StartsWith("\\\\", StringComparison.Ordinal) || root.Contains('~') || root.Skip(2).Contains(':'))
            throw new InvalidOperationException("Staging exige diretorio temporario Windows explicito.");
        root = Path.TrimEndingDirectorySeparator(Path.GetFullPath(root));
        if (!Path.GetFileName(root).StartsWith(DirectoryPrefix, StringComparison.Ordinal) ||
            Path.GetFileName(root).EndsWith('.') || Path.GetFileName(root).EndsWith(' ') ||
            !string.Equals(Path.GetDirectoryName(root), Path.TrimEndingDirectorySeparator(Path.GetFullPath(Path.GetTempPath())), StringComparison.OrdinalIgnoreCase))
            throw new InvalidOperationException("Staging exige subdiretorio direto e exclusivo da pasta temporaria.");
        return root;
    }

    public void Dispose()
    {
        if (_disposed) return;
        _disposed = true;
        _lease.Dispose();
        _destination.Dispose();
    }

}
