using System.ComponentModel;
using System.Diagnostics;
using System.Net;
using System.Net.Sockets;
using System.Reflection;
using System.Security.Cryptography;
using FilaAgent.Runtime;
using FilaAgent.Setup;

// Research only: this does not implement the installation transaction or crash
// recovery and must not authorize a legacy maintenance-protocol bypass.
internal static class AgentLegacyEvacuationChecks
{
    public static void Run(string candidateHost)
    {
        candidateHost = Path.GetFullPath(candidateHost);
        if (!File.Exists(candidateHost)) throw new FileNotFoundException("Compile o candidato antes do experimento.", candidateHost);
        // The host returns normally when this object already exists, even if
        // unowned. Such an exit would not prove the pending marker was honored.
        RequireStartupMutexAbsent();
        var root = Directory.CreateTempSubdirectory("fila-legacy-evacuation-contract-").FullName;
        var checks = 0;
        void Check(bool condition, string name)
        {
            if (!condition) throw new InvalidOperationException(name);
            Console.WriteLine("PASS " + name);
            checks++;
        }
        try
        {
            var fixtureMutexName = @"Local\FilaAgentEvacuationMutex-" + Guid.NewGuid().ToString("N");
            using (var existingMutex = new Mutex(initiallyOwned: false, name: fixtureMutexName))
            {
                var refused = false;
                try { RequireStartupMutexAbsent(fixtureMutexName); }
                catch (InvalidOperationException) { refused = true; }
                Check(refused, "fixture recusa mutex existente mesmo sem dono para evitar falso positivo do marcador");
            }
            var installation = Directory.CreateDirectory(Path.Combine(root, "installation")).FullName;
            var vault = Directory.CreateDirectory(Path.Combine(root, "vault")).FullName;
            var backup = Path.Combine(root, "backup");
            var suffix = Guid.NewGuid().ToString("N")[..10];
            var paths = new[] { "host/old-host-" + suffix + ".exe", "runtime/old-node-" + suffix + ".exe", "old-setup-" + suffix + ".exe" };
            string Source(string relative) => Path.Combine(installation, relative);
            string Held(string relative) => Path.Combine(vault, relative);
            foreach (var relative in paths)
            {
                Directory.CreateDirectory(Path.GetDirectoryName(Source(relative))!);
                Directory.CreateDirectory(Path.GetDirectoryName(Held(relative))!);
                File.Copy(Path.Combine(Environment.SystemDirectory, "cmd.exe"), Source(relative));
            }
            File.WriteAllText(Path.Combine(installation, "package.json"), "{\"version\":\"0.1.37\"}");
            var hashes = paths.ToDictionary(path => path, path => SHA256.HashData(File.ReadAllBytes(Source(path))));
            using (AgentLegacyStartupBarrier.Acquire(installation))
            {
                File.Move(Source(paths[0]), Held(paths[0]));
                Directory.CreateDirectory(Held(paths[1]));
                var partialFailure = false;
                try { File.Move(Source(paths[1]), Held(paths[1])); }
                catch (IOException) { partialFailure = true; }
                Check(partialFailure, "obstrucao real causa falha na segunda evacuacao");
                Check(!File.Exists(Source(paths[0])) && !Launch(Held(paths[0])), "primeiro PE evacuado ausente na origem e bloqueado no vault");
                Check(File.Exists(Source(paths[1])) && !Launch(Source(paths[1])), "PE nao evacuado permanece bloqueado durante falha parcial");
                File.Move(Held(paths[0]), Source(paths[0]));
                Directory.Delete(Held(paths[1]), recursive: false);
                Check(paths.All(path => File.Exists(Source(path)) && !Launch(Source(path))), "restauracao parcial devolve todos PE ainda bloqueados");

                foreach (var relative in paths) File.Move(Source(relative), Held(relative));
                Check(paths.All(path => !File.Exists(Source(path)) && !Launch(Held(path))), "evacuacao completa deixa caminhos legados ausentes");
                Directory.Move(installation, backup);
                Check(Directory.Exists(backup) && !Directory.Exists(installation), "Windows move raiz depois de evacuar todos PE com handles mantidos");

                Directory.CreateDirectory(installation);
                File.WriteAllText(Path.Combine(installation, AgentUpdateValidation.PendingFileName), "{}");
                File.WriteAllText(Path.Combine(installation, "package.json"), "{\"version\":\"0.1.38\"}");
                var candidateDirectory = Path.Combine(installation, "host");
                CopyDirectory(Path.GetDirectoryName(candidateHost)!, candidateDirectory);
                var candidate = Path.Combine(candidateDirectory, Path.GetFileName(candidateHost));
                var data = Directory.CreateDirectory(Path.Combine(root, "candidate-data")).FullName;
                var sentinel = Path.Combine(data, "preserved.txt");
                File.WriteAllText(sentinel, "unchanged");
                using var trap = new TcpListener(IPAddress.Loopback, 0);
                trap.Start();
                var api = "http://127.0.0.1:" + ((IPEndPoint)trap.LocalEndpoint).Port;
                RequireStartupMutexAbsent();
                var candidateResult = Run(candidate, ["--data-dir", data, "--api-url", api, "--test-mode"], api);
                RequireStartupMutexAbsent();
                Check(true, "mutex real do host ausente antes e depois da execucao com marcador");
                Check(candidateResult == 0 && !trap.Pending(), "host candidato real encerra com marcador sem conectar API local");
                Check(!File.Exists(AgentLocalPaths.FromDataDirectory(data).Database) && File.ReadAllText(sentinel) == "unchanged", "marcador impede candidato real de criar banco ou alterar sentinela");
                Check(paths.All(path => !Launch(Held(path))), "candidato nao libera identidades legadas no vault");

                Directory.Delete(installation, recursive: true);
                Directory.Move(backup, installation);
                foreach (var relative in paths) File.Move(Held(relative), Source(relative));
                Check(paths.All(path => File.Exists(Source(path)) && !Launch(Source(path))), "restauracao completa preserva bloqueio antes de liberar handles");
                Check(File.ReadAllText(Path.Combine(installation, "package.json")) == "{\"version\":\"0.1.37\"}", "restauracao conserva manifesto legado");
            }
            Check(paths.All(path => Launch(Source(path)) && SHA256.HashData(File.ReadAllBytes(Source(path))).SequenceEqual(hashes[path])), "liberacao final permite executar PE originais com hash preservado");

            // Observe loss of the process-owned lock, not a complete crash recovery.
            using (var coordinator = StartBarrierHolder(installation))
            {
                try
                {
                    Check(coordinator.StandardOutput.ReadLineAsync().WaitAsync(TimeSpan.FromSeconds(10)).GetAwaiter().GetResult() == "LOCKED", "processo auxiliar assume handles da instalacao temporaria");
                    foreach (var relative in paths) File.Move(Source(relative), Held(relative));
                    Check(paths.All(path => !Launch(Held(path))), "handles do auxiliar bloqueiam PE evacuados antes da queda");
                    coordinator.Kill(entireProcessTree: false);
                    if (!coordinator.WaitForExit(10_000)) throw new InvalidOperationException("Auxiliar nao encerrou.");
                    Check(paths.All(path => Launch(Held(path))), "queda do coordenador libera handles e vault antigo volta executavel");
                    Check(paths.All(path => !File.Exists(Source(path))), "queda deixa caminhos originais ausentes e exige recuperacao persistente");
                }
                finally
                {
                    if (!coordinator.HasExited) { coordinator.Kill(entireProcessTree: false); coordinator.WaitForExit(10_000); }
                }
            }
            Console.WriteLine($"{checks} verificacoes de evacuacao experimental passaram.");
        }
        finally
        {
            if (!string.Equals(Path.GetDirectoryName(root), Path.TrimEndingDirectorySeparator(Path.GetFullPath(Path.GetTempPath())), StringComparison.OrdinalIgnoreCase) ||
                !Path.GetFileName(root).StartsWith("fila-legacy-evacuation-contract-", StringComparison.Ordinal))
                throw new InvalidOperationException("Raiz temporaria desconhecida.");
            Directory.Delete(root, recursive: true);
        }
    }

    private static void RequireStartupMutexAbsent(string name = @"Local\FilaAgentHost")
    {
        if (!Mutex.TryOpenExisting(name, out var existing)) return;
        existing.Dispose();
        throw new InvalidOperationException("Mutex de inicializacao existente invalida teste do marcador; execute a fixture sem outro host na sessao.");
    }

    private static bool Launch(string executable)
    {
        try { return Run(executable, ["/d", "/c", "exit", "0"], null) == 0; }
        catch (Win32Exception error) when (error.NativeErrorCode is 2 or 3 or 32) { return false; }
    }

    private static int Run(string executable, string[] arguments, string? api)
    {
        var start = new ProcessStartInfo(executable) { UseShellExecute = false, CreateNoWindow = true, WindowStyle = ProcessWindowStyle.Hidden };
        foreach (var argument in arguments) start.ArgumentList.Add(argument);
        if (api is not null) { start.Environment["FILA_AGENT_API_URL"] = api; start.Environment["FILA_AGENT_WS_URL"] = api.Replace("http:", "ws:"); }
        using var process = Process.Start(start) ?? throw new InvalidOperationException("Fixture nao iniciou.");
        if (!process.WaitForExit(15_000)) { process.Kill(entireProcessTree: false); process.WaitForExit(10_000); throw new InvalidOperationException("Fixture excedeu prazo."); }
        return process.ExitCode;
    }

    private static Process StartBarrierHolder(string installation)
    {
        var executable = Environment.ProcessPath ?? throw new InvalidOperationException("Apphost de teste desconhecido.");
        var start = new ProcessStartInfo(executable) { UseShellExecute = false, CreateNoWindow = true, RedirectStandardInput = true, RedirectStandardOutput = true };
        if (Path.GetFileNameWithoutExtension(executable).Equals("dotnet", StringComparison.OrdinalIgnoreCase)) start.ArgumentList.Add(Assembly.GetExecutingAssembly().Location);
        start.ArgumentList.Add("--hold-legacy-barrier");
        start.ArgumentList.Add(installation);
        return Process.Start(start) ?? throw new InvalidOperationException("Auxiliar nao iniciou.");
    }

    private static void CopyDirectory(string source, string destination)
    {
        Directory.CreateDirectory(destination);
        foreach (var file in Directory.EnumerateFiles(source)) File.Copy(file, Path.Combine(destination, Path.GetFileName(file)));
        foreach (var directory in Directory.EnumerateDirectories(source)) CopyDirectory(directory, Path.Combine(destination, Path.GetFileName(directory)));
    }
}
