using System.ComponentModel;
using System.Diagnostics;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using FilaAgent.Setup;

// Temporary files only. This does not implement recovery or permit a legacy
// installation to bypass the existing maintenance-protocol guard.
internal static class AgentLegacyRetirementChecks
{
    public static void Run()
    {
        var root = Directory.CreateTempSubdirectory("fila-legacy-retirement-contract-").FullName;
        var checks = 0;
        void Check(bool passed, string name)
        {
            if (!passed) throw new InvalidOperationException(name);
            Console.WriteLine("PASS " + name);
            checks++;
        }
        void Refuses(Action action, string name)
        {
            var refused = false;
            try { action(); }
            catch (Exception error) when (error is IOException or InvalidDataException or InvalidOperationException or Win32Exception)
            { refused = true; }
            Check(refused, name);
        }
        try
        {
            var installation = Directory.CreateDirectory(Path.Combine(root, "installation")).FullName;
            var data = Directory.CreateDirectory(Path.Combine(root, "data")).FullName;
            var archive = Path.Combine(root, "executables.zip");
            var suffix = Guid.NewGuid().ToString("N");
            var sources = new[] { Path.Combine(installation, "a-" + suffix + ".exe"), Path.Combine(installation, "b-" + suffix + ".exe") };
            foreach (var source in sources) File.Copy(Path.Combine(Environment.SystemDirectory, "cmd.exe"), source);
            File.WriteAllText(Path.Combine(root, "fixture-only"), "retirement-temporary-fixture");
            var sentinel = Path.Combine(data, "database-sentinel");
            File.WriteAllBytes(sentinel, [7, 3, 1, 37]);
            var sentinelHash = SHA256.HashData(File.ReadAllBytes(sentinel));
            AgentLegacyExecutableBackup.Capture(installation, archive);
            var archiveBytes = File.ReadAllBytes(archive);
            var archiveHash = SHA256.HashData(archiveBytes);
            Check(sources.All(Launch), "PEs temporarios iniciam antes da aposentadoria");

            // Replacing the archive name must not change which object the held
            // verification reads. Delete-sharing is enabled only in this probe.
            var relocatedArchive = Path.Combine(root, "relocated.zip");
            using (var held = new FileStream(archive, FileMode.Open, FileAccess.Read, FileShare.Read | FileShare.Delete))
            {
                File.Move(archive, relocatedArchive);
                File.WriteAllBytes(archive, [0, 1, 2, 3]);
                Check(AgentLegacyExecutableBackup.VerifyHeld(installation, held).Count == 2,
                    "verificacao usa objeto ZIP retido mesmo com nome substituido por arquivo invalido");
                Refuses(() => AgentLegacyExecutableBackup.Verify(installation, archive), "verificacao por caminho observa substituto invalido da fixture");
                File.Delete(archive);
            }
            File.Move(relocatedArchive, archive);
            Check(SHA256.HashData(File.ReadAllBytes(archive)).SequenceEqual(archiveHash), "probe de substituicao conserva ZIP original");

            // A corrupt backup must fail before any disposition is changed.
            File.WriteAllBytes(archive, [0, 1, 2, 3]);
            using (var barrier = AgentLegacyStartupBarrier.Acquire(installation))
                Refuses(() => barrier.RetireHeldExecutables(archive), "backup adulterado recusa aposentadoria antes de marcar objetos");
            Check(sources.All(Launch), "recusa de backup conserva executaveis originais");
            File.WriteAllBytes(archive, archiveBytes);

            using (var writer = new FileStream(archive, FileMode.Open, FileAccess.ReadWrite, FileShare.Read))
            using (var barrier = AgentLegacyStartupBarrier.Acquire(installation))
                Refuses(() => barrier.RetireHeldExecutables(archive), "writer concorrente do backup impede qualquer aposentadoria");
            Check(sources.All(Launch), "falha antes de aposentar preserva todos os PE");

            var alternate = Path.Combine(root, "alternate.bin");
            if (!CreateHardLink(alternate, sources[1], IntPtr.Zero))
                throw new Win32Exception(Marshal.GetLastWin32Error(), "Fixture de hardlink nao foi criada.");
            Check(Launch(alternate), "hardlink alternativo executa mesmo sem extensao exe");
            Refuses(() => { using var unexpected = AgentLegacyStartupBarrier.Acquire(installation); },
                "link adicional recusa aquisicao da barreira antes de qualquer aposentadoria");
            File.Delete(alternate);
            using (var barrier = AgentLegacyStartupBarrier.Acquire(installation))
            {
                if (!CreateHardLink(alternate, sources[1], IntPtr.Zero))
                    throw new Win32Exception(Marshal.GetLastWin32Error(), "Fixture nao criou hardlink apos aquisicao.");
                Refuses(() => barrier.RetireHeldExecutables(archive), "link adicional recusa aposentadoria antes de marcar primeiro PE");
            }
            Check(sources.All(Launch) && Launch(alternate), "recusa por hardlink conserva todos os objetos da fixture");
            File.Delete(alternate);

            // Marking the second read-only file fails after the first succeeds.
            // Nothing may imply all files survived or authorize activation.
            File.SetAttributes(sources[1], FileAttributes.ReadOnly);
            using (var barrier = AgentLegacyStartupBarrier.Acquire(installation))
            {
                Refuses(() => barrier.RetireHeldExecutables(archive), "arquivo read-only causa falha parcial real na aposentadoria");
                Refuses(() => barrier.VerifyBackup(archive), "falha parcial nao permite reusar handles marcados");
                Refuses(() => barrier.RetireHeldExecutables(archive), "falha parcial exige recuperacao em vez de repetir aposentadoria");
            }
            Check(!File.Exists(sources[0]) && File.Exists(sources[1]), "fechamento remove apenas objeto marcado antes da falha");
            Check(Launch(sources[1]), "objeto nao aposentado ainda inicia e exige manter banco intacto");
            Check(AgentLegacyExecutableBackup.Verify(installation, archive).Count == 2, "backup inerte integral sobrevive falha parcial");
            Check(SHA256.HashData(File.ReadAllBytes(sentinel)).SequenceEqual(sentinelHash), "falha parcial preserva bytes dos dados");
            File.SetAttributes(sources[1], FileAttributes.Normal);
            File.Copy(Path.Combine(Environment.SystemDirectory, "cmd.exe"), sources[0]);

            using (var child = StartHolder(root))
            {
                try
                {
                    Check(child.StandardOutput.ReadLineAsync().WaitAsync(TimeSpan.FromSeconds(15)).GetAwaiter().GetResult() == "RETIRED",
                        "subprocesso confirma backup e marca todos os objetos antes da queda");
                    Check(sources.All(source => !Launch(source)), "CreateProcess recusa PE marcados antes da queda");
                    child.Kill(entireProcessTree: false);
                    Check(child.WaitForExit(10_000), "encerramento abrupto libera handles do subprocesso");
                }
                finally
                {
                    if (!child.HasExited) { child.Kill(entireProcessTree: false); child.WaitForExit(10_000); }
                }
            }
            Check(sources.All(source => !File.Exists(source) && !Launch(source)), "queda nao deixa PE aposentado executavel no disco");
            Check(Directory.GetFiles(root, "*.exe", SearchOption.AllDirectories).Length == 0, "fixture nao deixa copia PE em vault apos a queda");
            Check(SHA256.HashData(File.ReadAllBytes(archive)).SequenceEqual(archiveHash) &&
                AgentLegacyExecutableBackup.Verify(installation, archive).Count == 2, "backup integral verificado conserva hash depois da queda");
            using (var journal = AgentLegacyTransitionJournal.Open(Path.Combine(root, "journal"), installation,
                Path.Combine(root, "evacuation"), Path.Combine(root, "backup"), data))
            {
                Check(journal.Phase == AgentLegacyTransitionPhase.EvacuationStarted, "journal persistente nao declara evacuacao concluida apos queda");
                journal.RequirePreActivationRestore();
                Check(true, "fase interrompida permite somente recuperacao anterior a ativacao");
            }
            Check(SHA256.HashData(File.ReadAllBytes(sentinel)).SequenceEqual(sentinelHash), "queda preserva dados sem ativar candidato");
            Console.WriteLine($"{checks} verificacoes de aposentadoria persistente passaram.");
        }
        finally
        {
            RequireFixtureRoot(root);
            foreach (var file in Directory.EnumerateFiles(root, "*", SearchOption.AllDirectories))
                File.SetAttributes(file, FileAttributes.Normal);
            Directory.Delete(root, recursive: true);
        }
    }

    public static void Hold(string root)
    {
        RequireFixtureRoot(root);
        if (File.ReadAllText(Path.Combine(root, "fixture-only")) != "retirement-temporary-fixture")
            throw new InvalidOperationException("Fixture temporaria nao identificada.");
        var installation = Path.Combine(root, "installation");
        using var journal = AgentLegacyTransitionJournal.Create(Path.Combine(root, "journal"), installation,
            Path.Combine(root, "evacuation"), Path.Combine(root, "backup"), Path.Combine(root, "data"));
        using var barrier = AgentLegacyStartupBarrier.Acquire(installation);
        journal.Advance(AgentLegacyTransitionPhase.EvacuationStarted);
        barrier.RetireHeldExecutables(Path.Combine(root, "executables.zip"));
        Console.WriteLine("RETIRED");
        Console.In.ReadLine();
    }

    private static bool Launch(string executable)
    {
        try
        {
            var start = new ProcessStartInfo(executable) { UseShellExecute = false, CreateNoWindow = true, WindowStyle = ProcessWindowStyle.Hidden };
            foreach (var argument in new[] { "/d", "/c", "exit", "0" }) start.ArgumentList.Add(argument);
            using var process = Process.Start(start) ?? throw new InvalidOperationException("PE temporario nao iniciou.");
            if (!process.WaitForExit(10_000)) { process.Kill(); process.WaitForExit(5000); throw new InvalidOperationException("PE temporario excedeu prazo."); }
            return process.ExitCode == 0;
        }
        catch (Win32Exception error) when (error.NativeErrorCode is 2 or 3 or 5 or 32 or 303) { return false; }
    }

    private static Process StartHolder(string root)
    {
        var executable = Environment.ProcessPath ?? throw new InvalidOperationException("Apphost desconhecido.");
        var start = new ProcessStartInfo(executable) { UseShellExecute = false, CreateNoWindow = true, RedirectStandardInput = true, RedirectStandardOutput = true };
        if (Path.GetFileNameWithoutExtension(executable).Equals("dotnet", StringComparison.OrdinalIgnoreCase))
            start.ArgumentList.Add(Assembly.GetExecutingAssembly().Location);
        start.ArgumentList.Add("--hold-legacy-retirement");
        start.ArgumentList.Add(root);
        return Process.Start(start) ?? throw new InvalidOperationException("Subprocesso temporario nao iniciou.");
    }

    private static void RequireFixtureRoot(string root)
    {
        if (!Path.GetFileName(root).StartsWith("fila-legacy-retirement-contract-", StringComparison.Ordinal) ||
            !string.Equals(Path.GetDirectoryName(root), Path.TrimEndingDirectorySeparator(Path.GetFullPath(Path.GetTempPath())), StringComparison.OrdinalIgnoreCase))
            throw new InvalidOperationException("Raiz temporaria desconhecida.");
    }

    [DllImport("kernel32.dll", EntryPoint = "CreateHardLinkW", CharSet = CharSet.Unicode, ExactSpelling = true, SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool CreateHardLink(string link, string existing, IntPtr security);
}
