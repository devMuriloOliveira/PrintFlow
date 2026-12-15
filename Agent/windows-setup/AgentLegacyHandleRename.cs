using System.ComponentModel;
using System.Runtime.InteropServices;
using System.Text;
using Microsoft.Win32.SafeHandles;

namespace FilaAgent.Setup;

// Experimental Windows rename of the captured file object. No replacement,
// copying or cross-volume fallback. This is not an update/recovery coordinator.
internal static class AgentLegacyHandleRename
{
    public static void Rename(SafeFileHandle source, string destinationDirectory, string destinationName)
    {
        using var target = AcquireDestination(destinationDirectory);
        target.Rename(source, destinationName);
    }

    // Walk one component at a time relative to the preceding directory object.
    // Retaining the handles excludes directory renames. A concurrent reparse
    // mutation cannot redirect a later operation through an absolute pathname.
    internal static DestinationLease AcquireDestination(string destinationDirectory)
    {
        if (!OperatingSystem.IsWindows()) throw new PlatformNotSupportedException();
        var directory = Path.TrimEndingDirectorySeparator(Path.GetFullPath(destinationDirectory));
        var ancestors = new Stack<string>();
        for (var current = directory; current is not null; current = Path.GetDirectoryName(current))
            ancestors.Push(current);
        var handles = new List<SafeFileHandle>();
        try
        {
            while (ancestors.TryPop(out var path))
            {
                var handle = handles.Count == 0
                    ? OpenDirectory(path, 0xA0, 3, IntPtr.Zero, 3, 0x02200000, IntPtr.Zero)
                    : OpenChildDirectory(handles[^1], Path.GetFileName(path));
                handles.Add(handle);
                if (handle.IsInvalid) throw new Win32Exception(Marshal.GetLastWin32Error(), "Ancestral de destino indisponivel: " + path);
                if (!GetAttributes(handle, 9, out var attributes, 8))
                    throw new Win32Exception(Marshal.GetLastWin32Error());
                if ((attributes.Attributes & 0x410) != 0x10)
                    throw new InvalidOperationException("Destino e ancestrais devem ser diretorios sem reparse point.");
            }
            return new DestinationLease(handles);
        }
        catch
        {
            for (var index = handles.Count - 1; index >= 0; index--) handles[index].Dispose();
            throw;
        }
    }

    internal sealed class DestinationLease(List<SafeFileHandle> handles) : IDisposable
    {
        private readonly object _sync = new();
        private bool _disposed;

        internal void CreateChildDirectory(string name)
        {
            lock (_sync)
            {
                ObjectDisposedException.ThrowIf(_disposed, this);
                ValidateSimpleName(name);
                handles.Add(OpenChildDirectory(handles[^1], name, createNew: true));
            }
        }

        internal FileStream OpenFile(string name, bool createNew, bool exclusive = false, bool renameable = false)
        {
            lock (_sync)
            {
                ObjectDisposedException.ThrowIf(_disposed, this);
                ValidateSimpleName(name);
                var text = Marshal.StringToHGlobalUni(name);
                var unicode = Marshal.AllocHGlobal(Marshal.SizeOf<UnicodeString>());
                try
                {
                    var length = checked((ushort)(name.Length * 2));
                    Marshal.StructureToPtr(new UnicodeString { Length = length, MaximumLength = checked((ushort)(length + 2)), Buffer = text }, unicode, false);
                    var attributes = new ObjectAttributes { Length = Marshal.SizeOf<ObjectAttributes>(), RootDirectory = handles[^1].DangerousGetHandle(), ObjectName = unicode, Attributes = 0x40 };
                    var access = createNew ? 0xC0100000u : 0x80100000u;
                    if (renameable) access |= 0x10000; // DELETE on the exact object later published by handle.
                    var status = CreateDirectory(out var handle, access, ref attributes,
                        out _, IntPtr.Zero, 0, createNew || exclusive ? 0u : 1u, createNew ? 2u : 1u, 0x00200062, IntPtr.Zero, 0);
                    if (status < 0)
                    {
                        handle?.Dispose();
                        throw NativeError(status, "Arquivo relativo de recuperacao indisponivel: " + name);
                    }
                    try
                    {
                        if (!GetAttributes(handle, 9, out var fileAttributes, 8) || (fileAttributes.Attributes & 0x410) != 0)
                            throw new InvalidDataException("Recuperacao exige arquivo regular sem reparse point.");
                        return new FileStream(handle, createNew ? FileAccess.ReadWrite : FileAccess.Read);
                    }
                    catch { handle.Dispose(); throw; }
                }
                finally { Marshal.FreeHGlobal(unicode); Marshal.FreeHGlobal(text); }
            }
        }
        public void Rename(SafeFileHandle source, string destinationName)
        {
            lock (_sync)
            {
                ObjectDisposedException.ThrowIf(_disposed, this);
                RenamePinned(source, handles[^1], destinationName);
            }
        }

        public void Dispose()
        {
            lock (_sync)
            {
                if (_disposed) return;
                _disposed = true;
                for (var index = handles.Count - 1; index >= 0; index--) handles[index].Dispose();
            }
        }
    }

    private static void RenamePinned(SafeFileHandle source, SafeFileHandle directory, string destinationName)
    {
        ValidateSimpleName(destinationName);
        // NtSetInformationFile documents RootDirectory plus a simple relative
        // name, unlike the Win32 FILE_RENAME_INFO wrapper's reserved member.
        var bytes = Encoding.Unicode.GetBytes(destinationName);
        var rootOffset = IntPtr.Size == 8 ? 8 : 4;
        var lengthOffset = rootOffset + IntPtr.Size;
        var nameOffset = lengthOffset + 4;
        var size = checked(Math.Max(Marshal.SizeOf<RenameInformation>(), nameOffset) + bytes.Length);
        var buffer = Marshal.AllocHGlobal(size);
        var completion = Marshal.AllocHGlobal(Marshal.SizeOf<IoStatus>());
        var retainedSource = false;
        try
        {
            source.DangerousAddRef(ref retainedSource);
            var sourceHandle = source.DangerousGetHandle();
            Marshal.Copy(new byte[size], 0, buffer, size);
            // ReplaceIfExists remains FALSE, preserving any existing target.
            Marshal.WriteIntPtr(buffer, rootOffset, directory.DangerousGetHandle());
            Marshal.WriteInt32(buffer, lengthOffset, bytes.Length);
            Marshal.Copy(bytes, 0, buffer + nameOffset, bytes.Length);
            Marshal.StructureToPtr(new IoStatus(), completion, false);
            var status = SetInformation(sourceHandle, completion, buffer, (uint)size, 10);
            if (status == 0x103)
            {
                // Keep the buffer and both handles alive until completion.
                if (WaitForFile(sourceHandle, uint.MaxValue) != 0)
                    throw new Win32Exception(Marshal.GetLastWin32Error(), "Espera de renomeacao recusada.");
                status = unchecked((int)Marshal.ReadIntPtr(completion).ToInt64());
            }
            if (status < 0) throw NativeError(status, "Renomeacao do objeto bloqueado recusada.");
        }
        finally
        {
            Marshal.FreeHGlobal(completion);
            Marshal.FreeHGlobal(buffer);
            if (retainedSource) source.DangerousRelease();
        }
    }

    private static void ValidateSimpleName(string name)
    {
        if (string.IsNullOrWhiteSpace(name) || name is "." or ".." ||
            name.IndexOfAny(Path.GetInvalidFileNameChars()) >= 0 || name.EndsWith('.') || name.EndsWith(' '))
            throw new ArgumentException("Destino exige nome simples de arquivo.", nameof(name));
    }

    private static SafeFileHandle OpenChildDirectory(SafeFileHandle parent, string name, bool createNew = false)
    {
        var text = Marshal.StringToHGlobalUni(name);
        var unicode = Marshal.AllocHGlobal(Marshal.SizeOf<UnicodeString>());
        try
        {
            var length = checked((ushort)(name.Length * 2));
            Marshal.StructureToPtr(new UnicodeString { Length = length, MaximumLength = checked((ushort)(length + 2)), Buffer = text }, unicode, false);
            var attributes = new ObjectAttributes { Length = Marshal.SizeOf<ObjectAttributes>(), RootDirectory = parent.DangerousGetHandle(), ObjectName = unicode, Attributes = 0x40 };
            var status = CreateDirectory(out var handle, 0x1000A0, ref attributes, out _, IntPtr.Zero, 0, 3, createNew ? 2u : 1u, 0x00200021, IntPtr.Zero, 0);
            if (status < 0)
            {
                handle?.Dispose();
                throw NativeError(status, "Componente de destino indisponivel: " + name);
            }
            return handle;
        }
        finally { Marshal.FreeHGlobal(unicode); Marshal.FreeHGlobal(text); }
    }

    private static Win32Exception NativeError(int status, string message) => new(unchecked((int)DosError(status)), message);

    [StructLayout(LayoutKind.Sequential)]
    private struct UnicodeString { public ushort Length; public ushort MaximumLength; public IntPtr Buffer; }
    [StructLayout(LayoutKind.Sequential)]
    private struct ObjectAttributes { public int Length; public IntPtr RootDirectory; public IntPtr ObjectName; public uint Attributes; public IntPtr SecurityDescriptor; public IntPtr SecurityQualityOfService; }
    [StructLayout(LayoutKind.Sequential)]
    private struct IoStatus { public IntPtr Status; public UIntPtr Information; }
    [StructLayout(LayoutKind.Sequential)]
    private struct RenameInformation { public uint Flags; public IntPtr RootDirectory; public uint FileNameLength; public ushort FileName; }

    [StructLayout(LayoutKind.Sequential)]
    private struct AttributeTag { public uint Attributes; public uint ReparseTag; }

    [DllImport("kernel32.dll", EntryPoint = "CreateFileW", CharSet = CharSet.Unicode, ExactSpelling = true, SetLastError = true)]
    private static extern SafeFileHandle OpenDirectory(string path, uint access, uint share, IntPtr security, uint disposition, uint flags, IntPtr template);
    [DllImport("kernel32.dll", EntryPoint = "GetFileInformationByHandleEx", ExactSpelling = true, SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool GetAttributes(SafeFileHandle handle, int infoClass, out AttributeTag attributes, uint size);
    [DllImport("ntdll.dll", EntryPoint = "NtSetInformationFile", ExactSpelling = true)]
    private static extern int SetInformation(IntPtr file, IntPtr status, IntPtr buffer, uint size, int infoClass);
    [DllImport("ntdll.dll", EntryPoint = "NtCreateFile", ExactSpelling = true)]
    private static extern int CreateDirectory(out SafeFileHandle handle, uint access, ref ObjectAttributes attributes, out IoStatus status,
        IntPtr allocationSize, uint fileAttributes, uint share, uint disposition, uint options, IntPtr eaBuffer, uint eaLength);
    [DllImport("ntdll.dll", EntryPoint = "RtlNtStatusToDosError", ExactSpelling = true)]
    private static extern uint DosError(int status);
    [DllImport("kernel32.dll", EntryPoint = "WaitForSingleObject", ExactSpelling = true, SetLastError = true)]
    private static extern uint WaitForFile(IntPtr file, uint milliseconds);
}
