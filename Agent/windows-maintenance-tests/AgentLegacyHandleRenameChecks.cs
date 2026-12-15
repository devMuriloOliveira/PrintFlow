using System.ComponentModel;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Text;
using Microsoft.Win32.SafeHandles;
using FilaAgent.Setup;

internal static class AgentLegacyHandleRenameChecks
{
    public static void Run(bool ancestorProbe = false)
    {
        var root = Directory.CreateTempSubdirectory("fila-legacy-handle-rename-contract-").FullName;
        var checks = 0;
        void Check(bool passed, string name)
        {
            if (!passed) throw new InvalidOperationException(name);
            checks++;
            Console.WriteLine("PASS " + name);
        }
        void Refuses(Action action, string name)
        {
            var rejected = false;
            try { action(); }
            catch (Exception error) when (error is Win32Exception or IOException or InvalidOperationException or ArgumentException)
            { rejected = true; }
            Check(rejected, name);
        }
        string ReadShared(string path)
        {
            using var stream = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete);
            using var reader = new StreamReader(stream);
            return reader.ReadToEnd();
        }
        bool Launch(string executable)
        {
            try
            {
                var start = new ProcessStartInfo(executable) { UseShellExecute = false, CreateNoWindow = true, WindowStyle = ProcessWindowStyle.Hidden };
                foreach (var argument in new[] { "/d", "/c", "exit", "0" }) start.ArgumentList.Add(argument);
                using var process = Process.Start(start) ?? throw new InvalidOperationException("Fixture nao iniciou.");
                if (!process.WaitForExit(10_000)) { process.Kill(); process.WaitForExit(5000); throw new InvalidOperationException("Fixture excedeu prazo."); }
                return process.ExitCode == 0;
            }
            catch (Win32Exception error) when (error.NativeErrorCode == 32) { return false; }
        }
        try
        {
            var installation = Directory.CreateDirectory(Path.Combine(root, "installation")).FullName;
            var destination = Directory.CreateDirectory(Path.Combine(root, "evacuated")).FullName;
            var source = Path.Combine(installation, "host-" + Guid.NewGuid().ToString("N")[..12] + ".exe");
            File.Copy(Path.Combine(Environment.SystemDirectory, "cmd.exe"), source);
            Check(Launch(source), "PE temporario inicia antes de adquirir handle");
            var archive = Path.Combine(root, "backup.zip");
            AgentLegacyExecutableBackup.Capture(installation, archive);
            var parked = source + ".parked";
            var moved = Path.Combine(destination, "locked.exe");
            using (var barrier = AgentLegacyStartupBarrier.Acquire(installation))
            {
                barrier.VerifyBackup(archive);
                Check(!Launch(source), "DELETE access preserva bloqueio de CreateProcess");
                File.Move(source, parked);
                File.Copy(Path.Combine(Environment.SystemDirectory, "cmd.exe"), source);
                Check(Launch(source) && !Launch(parked), "troca de nome deixa substituto executavel e original bloqueado");
                barrier.RenameHeldExecutable(source, destination, "locked.exe");
                Check(File.Exists(source) && !File.Exists(parked) && File.Exists(moved), "rename pelo handle move original apesar de substituto no nome antigo");
                Check(Launch(source) && !Launch(moved), "substituto preservado e objeto evacuado permanece bloqueado");
                Refuses(() => { using var reader = File.OpenRead(moved); }, "objeto evacuado continua sem acesso externo de leitura");

                var collision = Path.Combine(destination, "existing.bin");
                File.WriteAllText(collision, "preserve-target");
                Refuses(() => barrier.RenameHeldExecutable(source, destination, "existing.bin"), "colisao recusa substituir destino existente");
                Check(File.ReadAllText(collision) == "preserve-target" && File.Exists(moved) && !Launch(moved), "falha por colisao preserva destino e handle original");
                Refuses(() => barrier.RenameHeldExecutable(source, Path.Combine(root, "absent"), "failed.exe"), "diretorio ausente recusa sem fallback por copia");
                Check(File.Exists(moved) && !Launch(moved), "falha de destino nao libera bloqueio");
                Refuses(() => barrier.RenameHeldExecutable(source, destination, "../escape.exe"), "destino relativo com travessia e recusado");
                Refuses(() => barrier.RenameHeldExecutable(source + ".unknown", destination, "unknown.exe"), "origem fora do inventario e recusada");

                var junction = Path.Combine(root, "destination-alias");
                var linkStart = new ProcessStartInfo("cmd.exe") { UseShellExecute = false, CreateNoWindow = true,
                    WindowStyle = ProcessWindowStyle.Hidden, RedirectStandardOutput = true, RedirectStandardError = true };
                foreach (var argument in new[] { "/d", "/c", "mklink", "/J", junction, destination }) linkStart.ArgumentList.Add(argument);
                using (var link = Process.Start(linkStart) ?? throw new InvalidOperationException("Fixture junction nao iniciou."))
                {
                    if (!link.WaitForExit(10_000)) { link.Kill(); link.WaitForExit(5000); throw new InvalidOperationException("Junction excedeu prazo."); }
                    Check(link.ExitCode == 0 && (File.GetAttributes(junction) & FileAttributes.ReparsePoint) != 0, "fixture cria junction real de destino");
                }
                try
                {
                    Refuses(() => barrier.RenameHeldExecutable(source, junction, "aliased.exe"), "handle de destino rejeita junction sem mover origem");
                    Check(!File.Exists(Path.Combine(destination, "aliased.exe")) && File.Exists(moved) && !Launch(moved), "recusa de alias preserva objeto bloqueado");
                    Directory.CreateDirectory(Path.Combine(destination, "child"));
                    Refuses(() => barrier.RenameHeldExecutable(source, Path.Combine(junction, "child"), "ancestor-alias.exe"), "junction em ancestral tambem e recusada");
                    Check(!File.Exists(Path.Combine(destination, "child", "ancestor-alias.exe")), "nenhum arquivo e redirecionado por junction ancestral");
                }
                finally
                {
                    var alias = new DirectoryInfo(junction);
                    if ((alias.Attributes & FileAttributes.ReparsePoint) == 0 ||
                        !string.Equals(alias.ResolveLinkTarget(true)?.FullName, destination, StringComparison.OrdinalIgnoreCase))
                        throw new InvalidOperationException("Alias temporario nao reconhecido.");
                    Directory.Delete(junction, recursive: false);
                }

                // A writable directory handle is not evidence of redirection.
                // Exercise an actual junction mutation after acquiring the lease.
                if (ancestorProbe)
                {
                    var parent = Directory.CreateDirectory(Path.Combine(root, "pinned-parent")).FullName;
                    var nestedDestination = Directory.CreateDirectory(Path.Combine(parent, "target")).FullName;
                    using (var writable = OpenForWrite(parent, 2, 7, IntPtr.Zero, 3, 0x02200000, IntPtr.Zero))
                        Check(!writable.IsInvalid, "fixture permite FILE_WRITE_DATA de diretorio antes do lease");
                    using (AgentLegacyHandleRename.AcquireDestination(nestedDestination))
                    {
                        var concurrent = Task.Run(() =>
                        {
                            try { Directory.Move(parent, parent + "-replaced"); return false; }
                            catch (IOException) { return true; }
                        });
                        Check(concurrent.GetAwaiter().GetResult() && Directory.Exists(parent), "renomeacao concorrente de ancestral e recusada enquanto lease esta ativo");
                        using var writer = OpenForWrite(parent, 2, 7, IntPtr.Zero, 3, 0x02200000, IntPtr.Zero);
                        Check(!writer.IsInvalid, "fixture preserva possibilidade de escrita concorrente no ancestral");
                    }
                    Directory.Move(parent, parent + "-replaced");
                    Check(Directory.Exists(parent + "-replaced"), "dispose libera ancestrais da fixture sem manter travas");

                    var anchored = Directory.CreateDirectory(Path.Combine(root, "anchored")).FullName;
                    var redirected = Directory.CreateDirectory(Path.Combine(root, "redirected")).FullName;
                    var mutationSource = Path.Combine(root, "mutation-source.bin");
                    File.WriteAllText(mutationSource, "captured-object");
                    using var captured = OpenForWrite(mutationSource, 0x10000, 7, IntPtr.Zero, 3, 0x00200000, IntPtr.Zero);
                    Check(!captured.IsInvalid, "fixture abre origem com DELETE para rename relativo");
                    using (var lease = AgentLegacyHandleRename.AcquireDestination(anchored))
                    using (var mutator = OpenForWrite(anchored, 0x40000000, 7, IntPtr.Zero, 3, 0x02200000, IntPtr.Zero))
                    {
                        Check(!mutator.IsInvalid, "fixture abre destino capturado para mutacao real");
                        SetJunction(mutator, redirected);
                        try
                        {
                            Check((File.GetAttributes(anchored) & FileAttributes.ReparsePoint) != 0 &&
                                string.Equals(new DirectoryInfo(anchored).ResolveLinkTarget(true)?.FullName, redirected, StringComparison.OrdinalIgnoreCase),
                                "fixture altera destino para junction depois de adquirir lease");
                            var refusedReparse = false;
                            try { lease.Rename(captured, "captured.bin"); }
                            catch (Win32Exception error) when (error.NativeErrorCode == 1921) { refusedReparse = true; }
                            Check(!File.Exists(Path.Combine(redirected, "captured.bin")), "rename ancorado nao segue junction introduzida depois do lease");
                            Check(refusedReparse && ReadShared(mutationSource) == "captured-object",
                                "reparse concorrente recusa operacao e preserva origem sem fallback por caminho");
                            Refuses(() => { using var output = lease.OpenFile("created.recovery", createNew: true); },
                                "criacao relativa recusa destino convertido para reparse apos lease");
                            Check(!File.Exists(Path.Combine(redirected, "created.recovery")), "criacao relativa nao escreve no alvo da junction concorrente");
                            Refuses(() => lease.CreateChildDirectory("created-child"), "criacao de subdiretorio relativo recusa root convertido para reparse");
                            Check(!Directory.Exists(Path.Combine(redirected, "created-child")), "criacao de diretorio nao segue junction concorrente");
                        }
                        finally { DeleteJunction(mutator); }
                        lease.Rename(captured, "captured.bin");
                        Check(ReadShared(Path.Combine(anchored, "captured.bin")) == "captured-object" && !File.Exists(mutationSource),
                            "rename usa objeto de diretorio capturado mesmo apos mutacao de reparse");
                    }
                }

                barrier.RenameHeldExecutable(source, destination, "renamed-again.exe");
                moved = Path.Combine(destination, "renamed-again.exe");
                Check(!File.Exists(Path.Combine(destination, "locked.exe")) && File.Exists(moved) && !Launch(moved), "mesmo handle renomeia novamente sem reabrir caminho de origem");
            }
            Check(Launch(moved), "dispose libera execucao do PE evacuado demonstrando limite de crash recovery");
            Console.WriteLine($"{checks} verificacoes de renomeacao por handle passaram.");
        }
        finally
        {
            if (!Path.GetFileName(root).StartsWith("fila-legacy-handle-rename-contract-", StringComparison.Ordinal) ||
                !string.Equals(Path.GetDirectoryName(root), Path.TrimEndingDirectorySeparator(Path.GetFullPath(Path.GetTempPath())), StringComparison.OrdinalIgnoreCase))
                throw new InvalidOperationException("Raiz temporaria desconhecida; limpeza interrompida.");
            Directory.Delete(root, recursive: true);
        }
    }

    [DllImport("kernel32.dll", EntryPoint = "CreateFileW", CharSet = CharSet.Unicode, ExactSpelling = true, SetLastError = true)]
    private static extern SafeFileHandle OpenForWrite(string path, uint access, uint share, IntPtr security, uint disposition, uint flags, IntPtr template);

    private static void SetJunction(SafeFileHandle directory, string target)
    {
        var substitute = Encoding.Unicode.GetBytes(@"\??\" + target);
        var printable = Encoding.Unicode.GetBytes(target);
        var buffer = new byte[16 + substitute.Length + 2 + printable.Length + 2];
        BitConverter.GetBytes(0xA0000003u).CopyTo(buffer, 0);
        BitConverter.GetBytes(checked((ushort)(buffer.Length - 8))).CopyTo(buffer, 4);
        BitConverter.GetBytes(checked((ushort)substitute.Length)).CopyTo(buffer, 10);
        BitConverter.GetBytes(checked((ushort)(substitute.Length + 2))).CopyTo(buffer, 12);
        BitConverter.GetBytes(checked((ushort)printable.Length)).CopyTo(buffer, 14);
        substitute.CopyTo(buffer, 16);
        printable.CopyTo(buffer, 18 + substitute.Length);
        if (!Control(directory, 0x900A4, buffer, buffer.Length, IntPtr.Zero, 0, out _, IntPtr.Zero))
            throw new Win32Exception(Marshal.GetLastWin32Error(), "Fixture nao conseguiu criar reparse no handle capturado.");
    }

    private static void DeleteJunction(SafeFileHandle directory)
    {
        var buffer = new byte[8];
        BitConverter.GetBytes(0xA0000003u).CopyTo(buffer, 0);
        if (!Control(directory, 0x900AC, buffer, buffer.Length, IntPtr.Zero, 0, out _, IntPtr.Zero))
            throw new Win32Exception(Marshal.GetLastWin32Error(), "Fixture nao conseguiu remover seu reparse.");
    }

    [DllImport("kernel32.dll", EntryPoint = "DeviceIoControl", ExactSpelling = true, SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool Control(SafeFileHandle file, uint code, byte[] input, int inputSize,
        IntPtr output, int outputSize, out uint returned, IntPtr overlapped);
}
