using System.Diagnostics;
using System.ComponentModel;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using Microsoft.Win32.SafeHandles;

namespace FilaAgent.Setup;

// A legacy runtime does not honor the maintenance lease. Keep every executable
// unreadable until its installation is restored or the candidate is activated.
// This barrier alone does not prove printers are idle or authorize an upgrade.
internal sealed class AgentLegacyStartupBarrier : IDisposable
{
    private readonly List<FileStream> _files = [];
    private readonly Dictionary<FileStream, string> _originalPaths = [];
    private readonly string _root;
    private bool _disposed;
    private bool _retirementStarted;

    private AgentLegacyStartupBarrier(string root) => _root = root;

    public static AgentLegacyStartupBarrier Acquire(string installationRoot)
    {
        if (!OperatingSystem.IsWindows())
            throw new PlatformNotSupportedException("A barreira legada exige Windows.");
        var root = Path.TrimEndingDirectorySeparator(Path.GetFullPath(installationRoot));
        var barrier = new AgentLegacyStartupBarrier(root);
        try
        {
            var executables = EnumerateExecutables(root).OrderBy(path => path, StringComparer.OrdinalIgnoreCase).ToArray();
            if (executables.Length == 0)
                throw new InvalidOperationException("Instalacao legada sem executaveis verificaveis.");
            foreach (var executable in executables)
            {
                // DELETE access belongs to the same handle that blocks data reads.
                // A later rename must not reopen the executable by its old name.
                var handle = OpenMetadata(executable, 0x80010000, 4, IntPtr.Zero, 3, 0x00200000, IntPtr.Zero);
                if (handle.IsInvalid)
                {
                    var error = Marshal.GetLastWin32Error();
                    handle.Dispose();
                    throw new Win32Exception(error, "Nao foi possivel bloquear executavel legado.");
                }
                try
                {
                    // A mapped image may be running through a hardlink with a
                    // different name, outside the process-name inventory below.
                    // Such aliases are already unsupported by retirement; refuse
                    // them before presenting the startup barrier as acquired.
                    if (!GetStandard(handle, 1, out var standard, (uint)Marshal.SizeOf<FileStandardInformation>()))
                        throw new Win32Exception(Marshal.GetLastWin32Error(), "Nao foi possivel verificar links do executavel.");
                    if (standard.Links != 1 || standard.DeletePending != 0 || standard.Directory != 0)
                        throw new InvalidDataException("Executavel com links adicionais ou disposicao inesperada exige recuperacao assistida.");
                    var stream = new FileStream(handle, FileAccess.Read);
                    barrier._files.Add(stream);
                    barrier._originalPaths.Add(stream, executable);
                }
                catch { handle.Dispose(); throw; }
            }

            // An executable image may remain mapped after the loader closed its
            // read handle. Check processes after taking all file handles. Refuse
            // matching names even when their path/session cannot be inspected.
            // Only this installer, running from a distinct external file object,
            // is exempt. Another installation of that name remains refused.
            foreach (var name in executables.Select(Path.GetFileNameWithoutExtension).Distinct(StringComparer.OrdinalIgnoreCase))
            {
                var processes = Process.GetProcessesByName(name);
                try
                {
                    foreach (var process in processes)
                        if (!process.HasExited && !barrier.IsExternalCurrentProcess(process))
                            throw new InvalidOperationException("Encerre os processos do executavel antes da transicao legada: " + name);
                }
                finally { foreach (var process in processes) process.Dispose(); }
            }
            return barrier;
        }
        catch
        {
            barrier.Dispose();
            throw;
        }
    }

    private bool IsExternalCurrentProcess(Process process)
    {
        if (process.Id != Environment.ProcessId) return false;
        // PID alone is insufficient: running Setup from the tree it is about to
        // retire must still fail. Missing process/path/identity evidence fails
        // closed through the caller's normal acquisition cleanup.
        var path = process.MainModule?.FileName;
        if (string.IsNullOrWhiteSpace(path))
            throw new InvalidOperationException("Nao foi possivel identificar o executavel do instalador atual.");
        var currentPath = Path.GetFullPath(path);
        if (currentPath.Equals(_root, StringComparison.OrdinalIgnoreCase) ||
            currentPath.StartsWith(_root + Path.DirectorySeparatorChar, StringComparison.OrdinalIgnoreCase)) return false;
        using var current = OpenMetadata(currentPath, 0, 7, IntPtr.Zero, 3, 0x00200000, IntPtr.Zero);
        if (current.IsInvalid || !GetIdentity(current, 18, out var currentIdentity, (uint)Marshal.SizeOf<FileIdentity>()))
            throw new Win32Exception(Marshal.GetLastWin32Error(), "Identidade do instalador externo nao confirmada.");
        foreach (var held in _files)
        {
            if (!GetIdentity(held.SafeFileHandle, 18, out var heldIdentity, (uint)Marshal.SizeOf<FileIdentity>()))
                throw new Win32Exception(Marshal.GetLastWin32Error(), "Identidade do executavel legado nao confirmada.");
            if (currentIdentity.Equals(heldIdentity)) return false;
        }
        return true;
    }

    // Experimental object operation, disconnected from Setup. The original path
    // identifies a held handle only; it is never used to reopen/move the source.
    public void RenameHeldExecutable(string originalPath, string destinationDirectory, string destinationName)
    {
        ObjectDisposedException.ThrowIf(_disposed, this);
        if (_retirementStarted) throw new InvalidOperationException("Aposentadoria iniciada; os handles so podem ser fechados.");
        var source = Path.GetFullPath(originalPath);
        var held = _files.SingleOrDefault(file => string.Equals(_originalPaths[file], source, StringComparison.OrdinalIgnoreCase))
            ?? throw new InvalidOperationException("Executavel nao pertence a barreira.");
        AgentLegacyHandleRename.Rename(held.SafeFileHandle, destinationDirectory, destinationName);
    }

    // Compare the verified ZIP with the objects already held unreadable by this
    // barrier. Never reopen those objects for reading by their path. The name-to-
    // object check is an observation, not authorization for a later path-based
    // move: FileShare.Delete intentionally permits names to change afterwards.
    public void VerifyBackup(string archivePath)
    {
        ObjectDisposedException.ThrowIf(_disposed, this);
        if (_retirementStarted) throw new InvalidOperationException("Aposentadoria iniciada; os handles so podem ser fechados.");
        using var backup = new FileStream(archivePath, FileMode.Open, FileAccess.Read, FileShare.Read);
        VerifyBackup(backup);
    }

    private void VerifyBackup(FileStream backup, bool allowRetiredSubset = false)
    {
        var expected = AgentLegacyExecutableBackup.VerifyHeld(_root, backup)
            .ToDictionary(entry => entry.RelativePath, StringComparer.OrdinalIgnoreCase);
        var inventory = EnumerateExecutables(_root).OrderBy(path => path, StringComparer.OrdinalIgnoreCase).ToArray();
        if ((!allowRetiredSubset && expected.Count != _files.Count || expected.Count < _files.Count) || !inventory.SequenceEqual(
                _files.Select(file => _originalPaths[file]).OrderBy(path => path, StringComparer.OrdinalIgnoreCase), StringComparer.OrdinalIgnoreCase))
            throw new InvalidDataException("Inventario bloqueado nao corresponde ao backup ou a instalacao atual.");
        foreach (var file in _files)
        {
            var relative = Path.GetRelativePath(_root, _originalPaths[file]).Replace('\\', '/');
            if (!expected.TryGetValue(relative, out var entry) || entry.Length != file.Length)
                throw new InvalidDataException("Executavel bloqueado nao corresponde ao backup.");
            RequireSameObject(file, _originalPaths[file]);
            var position = file.Position;
            try
            {
                file.Position = 0;
                if (Convert.ToHexString(SHA256.HashData(file)) != entry.Sha256)
                    throw new InvalidDataException("SHA-256 do objeto bloqueado diverge do backup.");
            }
            finally { file.Position = position; }
            RequireSameObject(file, _originalPaths[file]);
        }
    }

    // Experimental, never called by Setup. After the inert backup has been
    // checked against every held object, mark those objects for deletion when
    // this process closes (including termination). No PE is left in a vault to
    // become executable again after a crash. Failure can retire a strict subset:
    // retain the entire backup and journal; do not activate or touch the database.
    public void RetireHeldExecutables(string archivePath, bool allowRetiredSubset = false)
    {
        ObjectDisposedException.ThrowIf(_disposed, this);
        if (_retirementStarted) throw new InvalidOperationException("Aposentadoria ja iniciada; recuperacao assistida necessaria.");
        // Prevent replacement or modification of the verified archive while the
        // irreversible disposition operations are being performed.
        using var backup = new FileStream(archivePath, FileMode.Open, FileAccess.Read, FileShare.Read);
        VerifyBackup(backup, allowRetiredSubset);
        foreach (var file in _files)
        {
            if (!GetStandard(file.SafeFileHandle, 1, out var standard, (uint)Marshal.SizeOf<FileStandardInformation>()))
                throw new Win32Exception(Marshal.GetLastWin32Error(), "Nao foi possivel verificar links do executavel.");
            if (standard.Links != 1 || standard.DeletePending != 0 || standard.Directory != 0)
                throw new InvalidDataException("Executavel com links adicionais ou disposicao inesperada exige recuperacao assistida.");
        }
        _retirementStarted = true;
        foreach (var file in _files)
        {
            byte deleteFile = 1;
            if (!SetDisposition(file.SafeFileHandle, 4, ref deleteFile, 1))
                throw new Win32Exception(Marshal.GetLastWin32Error(), "Aposentadoria parcial; preserve o backup e nao ative o candidato.");
        }
    }

    private static void RequireSameObject(FileStream locked, string originalPath)
    {
        // Metadata access needs no new data-read sharing, while comparing the
        // volume and 128-bit file ID catches replacement at the original name.
        using var named = OpenMetadata(originalPath, 0, 7, IntPtr.Zero, 3, 0x00200000, IntPtr.Zero);
        if (named.IsInvalid) throw new Win32Exception(Marshal.GetLastWin32Error(), "Nao foi possivel confirmar identidade do executavel bloqueado.");
        if (!GetIdentity(locked.SafeFileHandle, 18, out var held, (uint)Marshal.SizeOf<FileIdentity>()) ||
            !GetIdentity(named, 18, out var current, (uint)Marshal.SizeOf<FileIdentity>()))
            throw new Win32Exception(Marshal.GetLastWin32Error(), "Identidade persistente do arquivo nao disponivel.");
        if (!held.Equals(current)) throw new InvalidDataException("Nome do executavel aponta para objeto diferente do bloqueado.");
    }

    [StructLayout(LayoutKind.Sequential)]
    private readonly record struct FileIdentity(ulong Volume, ulong Low, ulong High);

    [StructLayout(LayoutKind.Sequential)]
    private struct FileStandardInformation
    {
        public long AllocationSize;
        public long EndOfFile;
        public uint Links;
        public byte DeletePending;
        public byte Directory;
    }

    [DllImport("kernel32.dll", EntryPoint = "CreateFileW", CharSet = CharSet.Unicode, ExactSpelling = true, SetLastError = true)]
    private static extern SafeFileHandle OpenMetadata(string path, uint access, uint share, IntPtr security,
        uint disposition, uint flags, IntPtr template);

    [DllImport("kernel32.dll", EntryPoint = "GetFileInformationByHandleEx", ExactSpelling = true, SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool GetIdentity(SafeFileHandle handle, int infoClass, out FileIdentity identity, uint size);

    [DllImport("kernel32.dll", EntryPoint = "GetFileInformationByHandleEx", ExactSpelling = true, SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool GetStandard(SafeFileHandle handle, int infoClass, out FileStandardInformation information, uint size);

    [DllImport("kernel32.dll", EntryPoint = "SetFileInformationByHandle", ExactSpelling = true, SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool SetDisposition(SafeFileHandle handle, int infoClass, ref byte deleteFile, uint size);

    private static IEnumerable<string> EnumerateExecutables(string directory)
    {
        if ((File.GetAttributes(directory) & FileAttributes.ReparsePoint) != 0)
            throw new InvalidOperationException("Instalacao legada com alias de diretorio exige verificacao assistida.");
        foreach (var entry in Directory.EnumerateFileSystemEntries(directory))
        {
            var attributes = File.GetAttributes(entry);
            if ((attributes & FileAttributes.ReparsePoint) != 0)
                throw new InvalidOperationException("Instalacao legada com alias de arquivo exige verificacao assistida.");
            if ((attributes & FileAttributes.Directory) != 0)
            {
                foreach (var executable in EnumerateExecutables(entry)) yield return executable;
            }
            else if (Path.GetExtension(entry).Equals(".exe", StringComparison.OrdinalIgnoreCase)) yield return entry;
        }
    }

    public void Dispose()
    {
        if (_disposed) return;
        _disposed = true;
        for (var index = _files.Count - 1; index >= 0; index--) _files[index].Dispose();
        _files.Clear();
        _originalPaths.Clear();
    }
}
