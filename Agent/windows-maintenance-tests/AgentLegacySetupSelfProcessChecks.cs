using System.ComponentModel;
using System.Diagnostics;
using System.Runtime.InteropServices;
using FilaAgent.Setup;

internal static class AgentLegacySetupSelfProcessChecks
{
    public static void Run()
    {
        var root = Directory.CreateTempSubdirectory("fila-legacy-self-process-contract-").FullName;
        var checks = 0;
        void Check(bool value, string name)
        {
            if (!value) throw new InvalidOperationException(name);
            Console.WriteLine("PASS " + name);
            checks++;
        }
        void Refuses(string installation, string name)
        {
            var refused = false;
            try { using var barrier = AgentLegacyStartupBarrier.Acquire(installation); }
            catch (Exception error) when (error is InvalidOperationException or IOException or InvalidDataException or Win32Exception) { refused = true; }
            Check(refused, name);
        }
        try
        {
            var installation = Directory.CreateDirectory(Path.Combine(root, "installation")).FullName;
            var executableName = Path.GetFileName(Environment.ProcessPath!);
            var executable = Path.Combine(installation, executableName);
            File.Copy(Path.Combine(Environment.SystemDirectory, "cmd.exe"), executable);
            using (AgentLegacyStartupBarrier.Acquire(installation))
            {
                Check(true, "Setup externo com nome identico ao antigo nao bloqueia a si proprio");
                var refused = false;
                try
                {
                    using var unexpected = Start(executable, hold: false);
                    unexpected.WaitForExit(5000);
                }
                catch (Win32Exception error) when (error.NativeErrorCode == 32) { refused = true; }
                Check(refused, "excecao do proprio instalador conserva bloqueio real do executavel legado");
            }
            using (var running = Start(executable, hold: true))
            {
                try
                {
                    Check(running.StandardOutput.ReadLineAsync().WaitAsync(TimeSpan.FromSeconds(10)).GetAwaiter().GetResult() == "READY",
                        "executavel com mesmo nome permanece ativo dentro da instalacao");
                    Refuses(installation, "processo homonimo dentro da arvore continua impedindo transicao");
                }
                finally { Stop(running); }
            }
            var outside = Path.Combine(Directory.CreateDirectory(Path.Combine(root, "other-installation")).FullName, executableName);
            File.Copy(Path.Combine(Environment.SystemDirectory, "cmd.exe"), outside);
            using (var running = Start(outside, hold: true))
            {
                try
                {
                    Check(running.StandardOutput.ReadLineAsync().WaitAsync(TimeSpan.FromSeconds(10)).GetAwaiter().GetResult() == "READY",
                        "outro processo homonimo permanece ativo fora da instalacao");
                    Refuses(installation, "somente PID do proprio Setup e dispensado; outro processo externo e recusado");
                }
                finally { Stop(running); }
            }
            using (AgentLegacyStartupBarrier.Acquire(installation))
                Check(true, "barreira pode ser readquirida apos saida de processos concorrentes");

            // A distinct path is insufficient to exempt the installer: it can
            // be another hardlink to an executable in the captured tree.
            var aliasInstallation = Directory.CreateDirectory(Path.Combine(root, "hardlinked-installation")).FullName;
            var currentExecutable = Environment.ProcessPath ?? throw new InvalidOperationException("Executavel atual desconhecido.");
            var hardlink = Path.Combine(aliasInstallation, executableName);
            if (!CreateHardLink(hardlink, currentExecutable, IntPtr.Zero))
                throw new Win32Exception(Marshal.GetLastWin32Error(), "Fixture nao criou hardlink do processo atual.");
            Refuses(aliasInstallation, "Setup externo ligado ao mesmo objeto da instalacao nao e dispensado");
            File.Delete(hardlink);
            var differentlyNamedHardlink = Path.Combine(aliasInstallation, "legacy-alias-" + Guid.NewGuid().ToString("N") + ".exe");
            if (!CreateHardLink(differentlyNamedHardlink, currentExecutable, IntPtr.Zero))
                throw new Win32Exception(Marshal.GetLastWin32Error(), "Fixture nao criou alias de nome diferente.");
            Refuses(aliasInstallation, "imagem ativa ligada por outro nome nao pode escapar da barreira");
            Console.WriteLine($"{checks} verificacoes de identidade do instalador passaram.");
        }
        finally
        {
            if (!Path.GetFileName(root).StartsWith("fila-legacy-self-process-contract-", StringComparison.Ordinal) ||
                !string.Equals(Path.GetDirectoryName(root), Path.TrimEndingDirectorySeparator(Path.GetFullPath(Path.GetTempPath())), StringComparison.OrdinalIgnoreCase))
                throw new InvalidOperationException("Diretorio temporario inesperado; preserve a fixture.");
            Directory.Delete(root, recursive: true);
        }
    }

    private static Process Start(string path, bool hold)
    {
        var start = new ProcessStartInfo(path)
        {
            UseShellExecute = false, CreateNoWindow = true, WindowStyle = ProcessWindowStyle.Hidden,
            RedirectStandardInput = true, RedirectStandardOutput = true
        };
        foreach (var argument in new[] { "/d", "/q", "/c", hold ? "echo READY&set /p fixture=" : "exit 0" })
            start.ArgumentList.Add(argument);
        return Process.Start(start) ?? throw new InvalidOperationException("Fixture nao iniciou.");
    }

    private static void Stop(Process process)
    {
        process.StandardInput.WriteLine("release");
        if (!process.WaitForExit(5000)) { process.Kill(); process.WaitForExit(5000); }
    }

    [DllImport("kernel32.dll", EntryPoint = "CreateHardLinkW", CharSet = CharSet.Unicode, ExactSpelling = true, SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool CreateHardLink(string fileName, string existingFileName, IntPtr securityAttributes);
}
