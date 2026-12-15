using System.IO.Compression;
using System.Security.Cryptography;
using System.Text.Json;
using System.Text.Json.Serialization;

namespace FilaAgent.Setup;

internal sealed record AgentLegacyExecutableBackupEntry(string RelativePath, string Payload, long Length, string Sha256);

// Inert recovery material only: never removes or extracts original executables.
// A ZIP container cannot be started as a PE even after its process-owned locks
// disappear. Capture/Verify alone do not establish a safe legacy transition.
internal static class AgentLegacyExecutableBackup
{
    private const string ManifestName = "executables.json";
    private const int MaximumFiles = 65536;
    private const long MaximumFileBytes = 2L * 1024 * 1024 * 1024;
    private const long MaximumTotalBytes = 8L * 1024 * 1024 * 1024;
    private static readonly JsonSerializerOptions Json = new() { UnmappedMemberHandling = JsonUnmappedMemberHandling.Disallow };
    private sealed record Manifest(int Format, string InstallationRoot, AgentLegacyExecutableBackupEntry[] Executables,
        AgentLegacyExecutableBackupEntry[]? SupportFiles = null, string[]? Directories = null);

    public static void Capture(string installationRoot, string archivePath)
    {
        var (installation, archive) = ValidatePaths(installationRoot, archivePath);
        var inventory = Inventory(installation).OrderBy(path => !Path.GetExtension(path).Equals(".exe", StringComparison.OrdinalIgnoreCase))
            .ThenBy(path => path, StringComparer.OrdinalIgnoreCase).ToArray();
        var directories = InventoryDirectories(installation).OrderBy(path => path, StringComparer.OrdinalIgnoreCase)
            .Select(path => Path.GetRelativePath(installation, path).Replace('\\', '/')).ToArray();
        if (inventory.Length is < 1 or > MaximumFiles)
            throw new InvalidDataException("Quantidade de executaveis legados nao suportada.");
        var opened = new List<FileStream>();
        try
        {
            using (var file = new FileStream(archive, FileMode.CreateNew, FileAccess.ReadWrite,
                       FileShare.None, 81920, FileOptions.WriteThrough))
            {
                using (var zip = new ZipArchive(file, ZipArchiveMode.Create, leaveOpen: true))
                {
                    var entries = new List<AgentLegacyExecutableBackupEntry>();
                    long total = 0;
                    foreach (var source in inventory)
                    {
                        // Retain readers until the entire archive is committed.
                        // A concurrent writer or deletion refuses capture.
                        var input = new FileStream(source, FileMode.Open, FileAccess.Read, FileShare.Read);
                        opened.Add(input);
                        if (input.Length is < 0 or > MaximumFileBytes || input.Length > MaximumTotalBytes - total)
                            throw new InvalidDataException("Tamanho de executavel legado nao suportado.");
                        total += input.Length;
                        var relative = Path.GetRelativePath(installation, source).Replace('\\', '/');
                        ValidateRelative(relative, executable: false);
                        var payload = $"payload/{entries.Count:D6}.bin";
                        using var output = zip.CreateEntry(payload, CompressionLevel.Optimal).Open();
                        var hash = CopyAndHash(input, output, input.Length);
                        entries.Add(new AgentLegacyExecutableBackupEntry(relative, payload, input.Length, hash));
                    }
                    if (!inventory.ToHashSet(StringComparer.OrdinalIgnoreCase).SetEquals(Inventory(installation)))
                        throw new InvalidDataException("Inventario de executaveis mudou durante o backup.");
                    using var manifest = zip.CreateEntry(ManifestName, CompressionLevel.Optimal).Open();
                    JsonSerializer.Serialize(manifest, new Manifest(2, installation,
                        entries.Where(entry => IsExecutable(entry.RelativePath)).ToArray(),
                        entries.Where(entry => !IsExecutable(entry.RelativePath)).ToArray(), directories), Json);
                }
                file.Flush(flushToDisk: true);
            }
            _ = Verify(installation, archive);
        }
        finally { foreach (var source in opened) source.Dispose(); }
    }

    public static IReadOnlyList<AgentLegacyExecutableBackupEntry> Verify(string installationRoot, string archivePath)
    {
        var (installation, archive) = ValidatePaths(installationRoot, archivePath);
        using var file = new FileStream(archive, FileMode.Open, FileAccess.Read, FileShare.Read);
        return VerifyContents(installation, file);
    }

    // The caller retains this exact archive object while performing a later
    // irreversible operation. Never reopen by name after obtaining that lease.
    internal static IReadOnlyList<AgentLegacyExecutableBackupEntry> VerifyHeld(string installationRoot, FileStream file)
    {
        var (installation, _) = ValidatePaths(installationRoot, file.Name);
        return VerifyContents(installation, file);
    }

    private static IReadOnlyList<AgentLegacyExecutableBackupEntry> VerifyContents(string installation, FileStream file)
    {
        file.Position = 0;
        Span<byte> magic = stackalloc byte[4];
        if (file.Read(magic) != 4 || !magic.SequenceEqual(new byte[] { 0x50, 0x4b, 0x03, 0x04 }))
            throw new InvalidDataException("Backup nao e container ZIP inerte sem prefixo executavel.");
        file.Position = 0;
        using var zip = new ZipArchive(file, ZipArchiveMode.Read, leaveOpen: true);
        if (zip.Entries.Count is < 2 or > MaximumFiles + 1 ||
            zip.Entries.Select(entry => entry.FullName).Distinct(StringComparer.Ordinal).Count() != zip.Entries.Count)
            throw new InvalidDataException("Inventario do backup invalido ou duplicado.");
        var manifestEntry = zip.GetEntry(ManifestName) ?? throw new InvalidDataException("Backup incompleto sem manifesto.");
        if (manifestEntry.Length is < 1 or > 32 * 1024 * 1024)
            throw new InvalidDataException("Manifesto de backup excede limite.");
        Manifest manifest;
        using (var stream = manifestEntry.Open())
            manifest = JsonSerializer.Deserialize<Manifest>(stream, Json) ?? throw new InvalidDataException("Manifesto de backup vazio.");
        var all = (manifest.Executables ?? []).Concat(manifest.SupportFiles ?? []).ToArray();
        if (manifest.Format is not (1 or 2) || manifest.Format == 1 && (manifest.SupportFiles is not null || manifest.Directories is not null) ||
            manifest.Format == 2 && (manifest.SupportFiles is null || manifest.Directories is null) ||
            manifest.InstallationRoot != installation || manifest.Executables is null || manifest.Executables.Length == 0 ||
            all.Length != zip.Entries.Count - 1 ||
            all.Select(entry => entry?.RelativePath).Distinct(StringComparer.OrdinalIgnoreCase).Count() != all.Length)
            throw new InvalidDataException("Manifesto de backup divergente.");
        foreach (var directory in manifest.Directories ?? []) ValidateRelative(directory, executable: false);
        if ((manifest.Directories ?? []).Distinct(StringComparer.OrdinalIgnoreCase).Count() != (manifest.Directories ?? []).Length ||
            (manifest.Directories ?? []).Any(directory => all.Any(entry => entry.RelativePath.Equals(directory, StringComparison.OrdinalIgnoreCase))))
            throw new InvalidDataException("Diretorios do manifesto divergentes.");
        long total = 0;
        for (var index = 0; index < all.Length; index++)
        {
            var entry = all[index];
            if (entry is null) throw new InvalidDataException("Entrada de backup ausente.");
            ValidateRelative(entry.RelativePath, executable: index < manifest.Executables.Length);
            if (index >= manifest.Executables.Length && IsExecutable(entry.RelativePath)) throw new InvalidDataException("Suporte nao pode esconder executavel.");
            var expectedPayload = $"payload/{index:D6}.bin";
            if (entry.Payload != expectedPayload || entry.Length is < 0 or > MaximumFileBytes ||
                entry.Length > MaximumTotalBytes - total || entry.Sha256 is null ||
                entry.Sha256.Length != 64 || !entry.Sha256.All(Uri.IsHexDigit))
                throw new InvalidDataException("Identidade ou limites do executavel divergentes.");
            total += entry.Length;
            var payload = zip.GetEntry(expectedPayload) ?? throw new InvalidDataException("Payload de backup ausente.");
            if (payload.Length != entry.Length) throw new InvalidDataException("Tamanho do payload divergente.");
            using var input = payload.Open();
            if (CopyAndHash(input, Stream.Null, entry.Length) != entry.Sha256)
                throw new InvalidDataException("SHA-256 do executavel nao corresponde ao backup.");
        }
        return Array.AsReadOnly(manifest.Executables);
    }

    internal static (IReadOnlyList<AgentLegacyExecutableBackupEntry> Files, IReadOnlyList<string> Directories) ReadCompleteHeld(string installationRoot, FileStream file)
    {
        _ = VerifyHeld(installationRoot, file);
        file.Position = 0;
        using var zip = new ZipArchive(file, ZipArchiveMode.Read, leaveOpen: true);
        using var input = zip.GetEntry(ManifestName)!.Open();
        var manifest = JsonSerializer.Deserialize<Manifest>(input, Json)!;
        if (manifest.Format != 2) throw new InvalidDataException("Recuperacao integral exige backup de suporte e diretorios.");
        return (manifest.SupportFiles!, manifest.Directories!);
    }

    private static bool IsExecutable(string path) => Path.GetExtension(path).Equals(".exe", StringComparison.OrdinalIgnoreCase);

    private static string CopyAndHash(Stream input, Stream output, long expectedLength)
    {
        using var hash = IncrementalHash.CreateHash(HashAlgorithmName.SHA256);
        var buffer = new byte[81920];
        long copied = 0;
        int count;
        while ((count = input.Read(buffer)) != 0)
        {
            if (count > expectedLength - copied) throw new InvalidDataException("Payload excede tamanho declarado.");
            hash.AppendData(buffer, 0, count);
            output.Write(buffer, 0, count);
            copied += count;
        }
        if (copied != expectedLength) throw new InvalidDataException("Payload foi truncado.");
        return Convert.ToHexString(hash.GetHashAndReset());
    }

    private static IEnumerable<string> Inventory(string directory)
    {
        RequireDirectory(directory);
        foreach (var path in Directory.EnumerateFileSystemEntries(directory))
        {
            var attributes = File.GetAttributes(path);
            if ((attributes & FileAttributes.ReparsePoint) != 0)
                throw new InvalidOperationException("Instalacao com reparse point exige verificacao assistida.");
            if ((attributes & FileAttributes.Directory) != 0)
                foreach (var executable in Inventory(path)) yield return executable;
            else yield return path;
        }
    }

    private static IEnumerable<string> InventoryDirectories(string directory)
    {
        RequireDirectory(directory);
        foreach (var path in Directory.EnumerateDirectories(directory))
        {
            RequireDirectory(path);
            yield return path;
            foreach (var child in InventoryDirectories(path)) yield return child;
        }
    }

    private static (string Installation, string Archive) ValidatePaths(string installationRoot, string archivePath)
    {
        if (!OperatingSystem.IsWindows()) throw new PlatformNotSupportedException("Backup legado exige caminhos Windows.");
        var installation = Normalize(installationRoot);
        var archive = Normalize(archivePath);
        if (!Path.GetExtension(archive).Equals(".zip", StringComparison.OrdinalIgnoreCase) ||
            archive.Equals(installation, StringComparison.OrdinalIgnoreCase) ||
            archive.StartsWith(installation + Path.DirectorySeparatorChar, StringComparison.OrdinalIgnoreCase))
            throw new InvalidOperationException("Backup ZIP deve ficar fora da instalacao.");
        RequireDirectory(Path.GetDirectoryName(archive)!);
        RequireDirectory(installation, allowMissing: true);
        if (File.Exists(archive) && (File.GetAttributes(archive) & FileAttributes.ReparsePoint) != 0)
            throw new InvalidOperationException("Backup nao pode ser alias de arquivo.");
        return (installation, archive);
    }

    private static string Normalize(string path)
    {
        if (string.IsNullOrWhiteSpace(path) || !Path.IsPathFullyQualified(path) ||
            path.StartsWith("\\\\", StringComparison.Ordinal) || path.Contains('~') || path.Skip(2).Contains(':') ||
            path.Split('\\', '/').Skip(1).Any(part => part.EndsWith(' ') ||
                (part.EndsWith('.') && part is not "." and not "..")))
            throw new InvalidOperationException("Caminho de backup exige diretorio local explicito sem aliases.");
        var full = Path.TrimEndingDirectorySeparator(Path.GetFullPath(path));
        if (full.Length <= 3) throw new InvalidOperationException("Raiz de volume nao pode ser alvo do backup.");
        return full;
    }

    private static void RequireDirectory(string path, bool allowMissing = false)
    {
        for (var current = path; current is not null; current = Path.GetDirectoryName(current))
        {
            try
            {
                var attributes = File.GetAttributes(current);
                if ((attributes & FileAttributes.ReparsePoint) != 0 || (attributes & FileAttributes.Directory) == 0)
                    throw new InvalidOperationException("Caminho do backup contem arquivo ou reparse point.");
            }
            catch (FileNotFoundException) when (allowMissing) { }
            catch (DirectoryNotFoundException) when (allowMissing) { }
        }
    }

    private static void ValidateRelative(string path, bool executable = true)
    {
        if (string.IsNullOrWhiteSpace(path) || path.Contains('\\') || path.Contains(':') || path.Contains('~') ||
            Path.IsPathRooted(path) || executable && !IsExecutable(path) ||
            path.Split('/').Any(part => part is "" or "." or ".." || part.EndsWith(' ') || part.EndsWith('.')))
            throw new InvalidDataException("Caminho relativo de executavel invalido.");
    }
}
