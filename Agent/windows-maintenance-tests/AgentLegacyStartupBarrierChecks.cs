using System.ComponentModel;
using System.Diagnostics;
using FilaAgent.Setup;

internal static class AgentLegacyStartupBarrierChecks
{
    public static void Run()
    {
        var root = Directory.CreateTempSubdirectory("fila-legacy-startup-contract-").FullName;
        var checks = 0;
        void Check(bool condition, string name)
        {
            if (!condition) throw new InvalidOperationException(name);
            Console.WriteLine("PASS " + name);
            checks++;
        }
        bool Launch(string path)
        {
            try
            {
                var start = new ProcessStartInfo(path) { UseShellExecute = false, CreateNoWindow = true };
                foreach (var argument in new[] { "/d", "/c", "exit", "0" }) start.ArgumentList.Add(argument);
                using var child = Process.Start(start) ?? throw new InvalidOperationException("Fixture nao iniciou.");
                if (!child.WaitForExit(10_000)) { child.Kill(); throw new InvalidOperationException("Fixture excedeu prazo."); }
                return child.ExitCode == 0;
            }
            catch (Win32Exception error) when (error.NativeErrorCode == 32) { return false; }
        }
        try
        {
            var installation = Directory.CreateDirectory(Path.Combine(root, "installation")).FullName;
            var executable = Path.Combine(installation, "legacy.exe");
            File.Copy(Path.Combine(Environment.SystemDirectory, "cmd.exe"), executable);
            Check(Launch(executable), "fixture PE Windows inicia antes da barreira");
            using (var file = new FileStream(executable, FileMode.Open, FileAccess.Read, FileShare.Delete))
            {
                Check(!Launch(executable), "handle sem compartilhamento de leitura impede CreateProcess");
                var moved = executable + ".held";
                File.Move(executable, moved);
                Check(!Launch(moved), "barreira acompanha identidade depois de renomear executavel");
                File.Move(moved, executable);
                Check(!Launch(executable), "barreira mantida ao restaurar nome");
            }
            Check(Launch(executable), "liberacao do handle permite iniciar PE novamente");

            var suffix = Guid.NewGuid().ToString("N")[..12];
            var host = Path.Combine(Directory.CreateDirectory(Path.Combine(installation, "host")).FullName, "fila-host-" + suffix + ".exe");
            var node = Path.Combine(Directory.CreateDirectory(Path.Combine(installation, "runtime")).FullName, "fila-node-" + suffix + ".EXE");
            var setup = Path.Combine(installation, "fila-setup-" + suffix + ".exe");
            foreach (var fixture in new[] { host, node, setup }) File.Copy(executable, fixture);
            using (AgentLegacyStartupBarrier.Acquire(installation))
            {
                foreach (var fixture in new[] { executable, host, node, setup })
                    Check(!Launch(fixture), "barreira bloqueia cada PE inclusive subdiretorio: " + Path.GetFileName(fixture));
                var backup = Path.Combine(root, "backup");
                var wholeDirectoryMoveRejected = false;
                try { Directory.Move(installation, backup); }
                catch (IOException) { wholeDirectoryMoveRejected = true; }
                Check(wholeDirectoryMoveRejected, "Windows recusa mover raiz com handles: instalador atual nao pode usar esta barreira");
                MoveFixtureFiles(installation, backup);
                foreach (var fixture in new[] { executable, host, node, setup })
                    Check(!Launch(Path.Combine(backup, Path.GetRelativePath(installation, fixture))), "barreira acompanha instalacao movida: " + Path.GetFileName(fixture));
                MoveFixtureFiles(backup, installation);
                Check(!Launch(host), "restauracao do diretorio conserva barreira");
            }
            Check(Launch(host) && Launch(node) && Launch(setup), "dispose libera todos executaveis de instalacao temporaria");

            var start = new ProcessStartInfo(host) { UseShellExecute = false, CreateNoWindow = true, RedirectStandardInput = true, RedirectStandardOutput = true };
            foreach (var argument in new[] { "/d", "/q", "/c", "echo READY&set /p fixture=" }) start.ArgumentList.Add(argument);
            using (var running = Process.Start(start) ?? throw new InvalidOperationException("Fixture ativa nao iniciou."))
            {
                try
                {
                    Check(running.StandardOutput.ReadLineAsync().WaitAsync(TimeSpan.FromSeconds(10)).GetAwaiter().GetResult() == "READY", "fixture PE permanece ativa durante tentativa");
                    var rejected = false;
                    try { using var unexpected = AgentLegacyStartupBarrier.Acquire(installation); }
                    catch (Exception error) when (error is InvalidOperationException or IOException) { rejected = true; }
                    Check(rejected, "processo ja mapeado impede barreira mesmo sem novo CreateProcess");
                }
                finally
                {
                    running.StandardInput.WriteLine("release");
                    if (!running.WaitForExit(10_000)) { running.Kill(); running.WaitForExit(10_000); }
                }
            }
            Check(Launch(host), "recusa libera handles parciais e preserva executavel");
            using (AgentLegacyStartupBarrier.Acquire(installation))
            {
                Check(!Launch(node), "barreira readquirida depois da saida do processo");
                var heldHost = host + ".held";
                File.Move(host, heldHost);
                File.Copy(Path.Combine(Environment.SystemDirectory, "cmd.exe"), host);
                Check(Launch(host), "substituto no caminho nao fica protegido: barreira isolada nao autoriza troca");
                File.Delete(host);
                File.Move(heldHost, host);
                Check(!Launch(host), "handle continua bloqueando somente identidade original restaurada");
            }
            Console.WriteLine($"{checks} verificacoes passaram.");
        }
        finally
        {
            if (!string.Equals(Path.GetDirectoryName(root), Path.TrimEndingDirectorySeparator(Path.GetFullPath(Path.GetTempPath())), StringComparison.OrdinalIgnoreCase) ||
                !Path.GetFileName(root).StartsWith("fila-legacy-startup-contract-", StringComparison.Ordinal))
                throw new InvalidOperationException("Raiz temporaria desconhecida.");
            Directory.Delete(root, recursive: true);
        }
    }

    // Research fixture only. Production replacement/rollback still uses
    // Directory.Move and must not adopt this without a separate recovery design.
    private static void MoveFixtureFiles(string source, string destination)
    {
        Directory.CreateDirectory(destination);
        foreach (var entry in Directory.EnumerateFileSystemEntries(source))
        {
            var target = Path.Combine(destination, Path.GetFileName(entry));
            if (Directory.Exists(entry)) MoveFixtureFiles(entry, target);
            else File.Move(entry, target);
        }
        Directory.Delete(source, recursive: false);
    }
}
