using System.Security.Cryptography;
using System.Text;
using System.ComponentModel;
using System.Runtime.InteropServices;
using Microsoft.Win32.SafeHandles;

namespace FilaAgent.Runtime;

/// <summary>Serializes command admission and maintenance across processes sharing local operations.</summary>
public sealed class AgentMaintenanceGate
{
    public const int ProtocolVersion = 1;
    private readonly string _lockPath;

    public AgentMaintenanceGate(string dataDirectory)
    {
        var root = Path.TrimEndingDirectorySeparator(Path.GetFullPath(dataDirectory));
        Directory.CreateDirectory(root);
        _lockPath = Path.Combine(root, "agent-maintenance.lock");
        Scope = Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(root.ToUpperInvariant())));
    }

    public string Scope { get; }

    public static AgentMaintenanceGate CreateForInstallation(string installRoot, string dataDirectory)
    {
        var installation = ResolvePhysicalDirectory(installRoot);
        var data = ResolvePhysicalDirectory(dataDirectory);
        var installationPrefix = Path.EndsInDirectorySeparator(installation) ? installation : installation + Path.DirectorySeparatorChar;
        if (string.Equals(data, installation, StringComparison.OrdinalIgnoreCase) ||
            data.StartsWith(installationPrefix, StringComparison.OrdinalIgnoreCase))
            throw new InvalidOperationException("O diretorio de dados deve ficar fora da pasta instalada para preservar a trava de manutencao durante a troca de arquivos.");
        return new AgentMaintenanceGate(dataDirectory);
    }

    // A full path is only lexical: junctions, symlinks and short names may still refer
    // to a directory inside the installation. Resolve the existing ancestor through
    // a directory handle, and append only components that do not exist yet.
    private static string ResolvePhysicalDirectory(string path)
    {
        if (!OperatingSystem.IsWindows()) throw new PlatformNotSupportedException("A manutencao exige resolucao de caminhos Windows.");
        var existing = Path.TrimEndingDirectorySeparator(Path.GetFullPath(path));
        var missing = new Stack<string>();
        while (true)
        {
            try
            {
                if ((File.GetAttributes(existing) & FileAttributes.Directory) == 0)
                    throw new InvalidOperationException("O caminho de manutencao nao representa um diretorio.");
                break;
            }
            catch (FileNotFoundException) { }
            catch (DirectoryNotFoundException) { }
            missing.Push(Path.GetFileName(existing));
            existing = Path.GetDirectoryName(existing) ?? throw new InvalidOperationException("Nao foi possivel resolver o caminho de manutencao.");
        }

        using var handle = OpenDirectory(existing, 0, 7, IntPtr.Zero, 3, 0x02000000, IntPtr.Zero);
        if (handle.IsInvalid) throw new Win32Exception(Marshal.GetLastWin32Error(), "Nao foi possivel confirmar a identidade do diretorio de manutencao.");
        var buffer = new StringBuilder(1024);
        var length = FinalPath(handle, buffer, (uint)buffer.Capacity, 2); // normalized name, NT volume identity
        if (length == 0) throw new Win32Exception(Marshal.GetLastWin32Error(), "Nao foi possivel resolver o diretorio de manutencao.");
        if (length >= buffer.Capacity)
        {
            buffer = new StringBuilder(checked((int)length + 1));
            length = FinalPath(handle, buffer, (uint)buffer.Capacity, 2);
            if (length == 0 || length >= buffer.Capacity)
                throw new InvalidOperationException("Nao foi possivel resolver o caminho completo de manutencao.");
        }
        var resolved = buffer.ToString();
        while (missing.TryPop(out var segment)) resolved = Path.Join(resolved, segment);
        return Path.TrimEndingDirectorySeparator(resolved);
    }

    [DllImport("kernel32.dll", EntryPoint = "CreateFileW", CharSet = CharSet.Unicode, ExactSpelling = true, SetLastError = true)]
    private static extern SafeFileHandle OpenDirectory(string path, uint access, uint share, IntPtr security,
        uint disposition, uint flags, IntPtr template);

    [DllImport("kernel32.dll", EntryPoint = "GetFinalPathNameByHandleW", CharSet = CharSet.Unicode, ExactSpelling = true, SetLastError = true)]
    private static extern uint FinalPath(SafeFileHandle handle, StringBuilder path, uint size, uint flags);

    public bool MatchesRuntime(int protocol, string? scope, int processId, IEnumerable<int> installedProcessIds) =>
        protocol == ProtocolVersion && string.Equals(scope, Scope, StringComparison.Ordinal) &&
        processId > 0 && installedProcessIds.Contains(processId);

    // Keep the handle open for the complete protected operation. Do not delete the lock file:
    // deleting/recreating it could allow different processes to lock different file identities.
    public FileStream? TryAcquire()
    {
        try
        {
            return new FileStream(_lockPath, FileMode.OpenOrCreate, FileAccess.ReadWrite, FileShare.None);
        }
        catch (IOException) { return null; }
        catch (UnauthorizedAccessException) { return null; }
    }
}
