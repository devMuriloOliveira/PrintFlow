using System.ComponentModel;
using System.Diagnostics;
using FilaAgent.Setup;

internal static class AgentLegacyBackupBarrierChecks
{
    public static void Run()
    {
        var root = Directory.CreateTempSubdirectory("fila-legacy-backup-barrier-contract-").FullName;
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
            catch (Exception error) when (error is IOException or InvalidDataException or InvalidOperationException or Win32Exception)
            { rejected = true; }
            Check(rejected, name);
        }
        bool Launch(string executable)
        {
            try
            {
                var start = new ProcessStartInfo(executable) { UseShellExecute = false, CreateNoWindow = true,
                    WindowStyle = ProcessWindowStyle.Hidden };
                foreach (var argument in new[] { "/d", "/c", "exit", "0" }) start.ArgumentList.Add(argument);
                using var process = Process.Start(start) ?? throw new InvalidOperationException("Fixture PE nao iniciou.");
                if (!process.WaitForExit(10_000)) { process.Kill(); process.WaitForExit(5000); throw new InvalidOperationException("Fixture excedeu prazo."); }
                return process.ExitCode == 0;
            }
            catch (Win32Exception error) when (error.NativeErrorCode == 32) { return false; }
        }
        try
        {
            var installation = Directory.CreateDirectory(Path.Combine(root, "installation")).FullName;
            var suffix = Guid.NewGuid().ToString("N")[..12];
            var executable = Path.Combine(installation, "host-" + suffix + ".exe");
            var runtime = Path.Combine(Directory.CreateDirectory(Path.Combine(installation, "runtime")).FullName,
                "node-" + suffix + ".exe");
            foreach (var source in new[] { executable, runtime }) File.Copy(Path.Combine(Environment.SystemDirectory, "cmd.exe"), source);
            var archive = Path.Combine(root, "backup.zip");
            AgentLegacyExecutableBackup.Capture(installation, archive);
            Check(Launch(executable) && Launch(runtime), "PEs da fixture iniciam antes da barreira");
            using (var barrier = AgentLegacyStartupBarrier.Acquire(installation))
            {
                Check(!Launch(executable) && !Launch(runtime), "barreira bloqueia CreateProcess dos dois objetos");
                Refuses(() => { using var reader = File.OpenRead(executable); }, "leitura por segundo handle e recusada");
                barrier.VerifyBackup(archive);
                Check(true, "SHA do mesmo handle bloqueado confirma backup valido");
                barrier.VerifyBackup(archive);
                Check(true, "verificacao repetida preserva posicao e identidade dos handles");
                Check(!Launch(executable), "verificar hash nao libera protecao contra CreateProcess");

                var held = executable + ".held";
                File.Move(executable, held);
                File.Copy(Path.Combine(Environment.SystemDirectory, "cmd.exe"), executable);
                Check(Launch(executable), "substituto com mesmos bytes inicia fora da identidade bloqueada");
                Refuses(() => barrier.VerifyBackup(archive), "FILE_ID detecta substituto no mesmo caminho mesmo com SHA identico");
                Check(!Launch(held), "objeto original continua bloqueado depois da troca de caminho");
                File.Delete(executable);
                File.Move(held, executable);
                barrier.VerifyBackup(archive);
                Check(!Launch(executable), "restaurar identidade permite nova verificacao mantendo bloqueio");
            }
            Check(Launch(executable) && Launch(runtime), "dispose libera somente os handles da fixture");

            using (var writer = new FileStream(executable, FileMode.Open, FileAccess.ReadWrite, FileShare.None))
            {
                writer.Position = writer.Length - 1;
                var original = writer.ReadByte();
                writer.Position--;
                writer.WriteByte((byte)(original ^ 1));
            }
            using (var changed = AgentLegacyStartupBarrier.Acquire(installation))
                Refuses(() => changed.VerifyBackup(archive), "backup anterior diverge de SHA do objeto adquirido depois da alteracao");

            var disposed = AgentLegacyStartupBarrier.Acquire(installation);
            disposed.Dispose();
            Refuses(() => disposed.VerifyBackup(archive), "barreira liberada nao pode confirmar backup");
            Console.WriteLine($"{checks} verificacoes de consistencia backup/barreira passaram.");
        }
        finally
        {
            if (!Path.GetFileName(root).StartsWith("fila-legacy-backup-barrier-contract-", StringComparison.Ordinal) ||
                !string.Equals(Path.GetDirectoryName(root), Path.TrimEndingDirectorySeparator(Path.GetFullPath(Path.GetTempPath())), StringComparison.OrdinalIgnoreCase))
                throw new InvalidOperationException("Raiz temporaria desconhecida; limpeza interrompida.");
            Directory.Delete(root, recursive: true);
        }
    }
}
