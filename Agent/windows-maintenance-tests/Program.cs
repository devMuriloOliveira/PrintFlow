using System.Net;
using System.Text;
using System.Diagnostics;
using System.Reflection;
using System.Net.Sockets;
using System.Text.Json;
using System.Runtime.InteropServices;
using FilaAgent.Runtime;

if (args is ["--legacy-assisted-transition-checks"])
{
    try { AgentLegacyAssistedTransitionChecks.Run(); }
    catch (Exception error) { Console.Error.WriteLine(error); Environment.ExitCode = 1; }
    return;
}

if (args is ["--legacy-assisted-transition-checks", var assistedCandidateHost])
{
    try { AgentLegacyAssistedTransitionChecks.Run(assistedCandidateHost); }
    catch (Exception error) { Console.Error.WriteLine(error); Environment.ExitCode = 1; }
    return;
}

if (args is ["--hold-installed-test-listener"])
{
    AgentLegacyAssistedTransitionChecks.HoldListener();
    return;
}

if (args is ["--hold-legacy-assisted-transition", var assistedRoot, var assistedBoundary])
{
    try { AgentLegacyAssistedTransitionChecks.Hold(assistedRoot, assistedBoundary); }
    catch (Exception error) { Console.Error.WriteLine(error); Environment.ExitCode = 1; }
    return;
}

if (args is ["--legacy-setup-self-process-checks"])
{
    try { AgentLegacySetupSelfProcessChecks.Run(); }
    catch (Exception error) { Console.Error.WriteLine(error); Environment.ExitCode = 1; }
    return;
}

if (args is ["--legacy-operational-recovery-checks"])
{
    try { AgentLegacyPreActivationRecoveryChecks.Run(); }
    catch (Exception error) { Console.Error.WriteLine(error); Environment.ExitCode = 1; }
    return;
}

if (args is ["--hold-legacy-operational-recovery", var recoveryRoot, var recoveryBoundary])
{
    try { AgentLegacyPreActivationRecoveryChecks.Hold(recoveryRoot, recoveryBoundary); }
    catch (Exception error) { Console.Error.WriteLine(error); Environment.ExitCode = 1; }
    return;
}

if (args is ["--legacy-recovery-stage-checks"])
{
    try { AgentLegacyRecoveryStageChecks.Run(); }
    catch (Exception error) { Console.Error.WriteLine(error); Environment.ExitCode = 1; }
    return;
}

if (args is ["--legacy-retirement-checks"])
{
    try { AgentLegacyRetirementChecks.Run(); }
    catch (Exception error) { Console.Error.WriteLine(error); Environment.ExitCode = 1; }
    return;
}

if (args is ["--hold-legacy-retirement", var retirementFixture])
{
    try { AgentLegacyRetirementChecks.Hold(retirementFixture); }
    catch (Exception error) { Console.Error.WriteLine(error); Environment.ExitCode = 1; }
    return;
}

if (args is ["--legacy-handle-rename-ancestor-probe"])
{
    try { AgentLegacyHandleRenameChecks.Run(ancestorProbe: true); }
    catch (Exception error) { Console.Error.WriteLine(error); Environment.ExitCode = 1; }
    return;
}

if (args is ["--legacy-handle-rename-checks"])
{
    try { AgentLegacyHandleRenameChecks.Run(); }
    catch (Exception error) { Console.Error.WriteLine(error); Environment.ExitCode = 1; }
    return;
}

if (args is ["--legacy-backup-barrier-checks"])
{
    try { AgentLegacyBackupBarrierChecks.Run(); }
    catch (Exception error) { Console.Error.WriteLine(error); Environment.ExitCode = 1; }
    return;
}

if (args is ["--legacy-executable-backup-checks"])
{
    try { AgentLegacyExecutableBackupChecks.Run(); }
    catch (Exception error) { Console.Error.WriteLine(error); Environment.ExitCode = 1; }
    return;
}

if (args is ["--hold-legacy-executable-backup", var executableBackupFixture])
{
    try { AgentLegacyExecutableBackupChecks.Hold(executableBackupFixture); }
    catch (Exception error) { Console.Error.WriteLine(error); Environment.ExitCode = 1; }
    return;
}

if (args is ["--legacy-journal-checks"])
{
    try { AgentLegacyTransitionJournalChecks.Run(); }
    catch (Exception error) { Console.Error.WriteLine(error); Environment.ExitCode = 1; }
    return;
}

if (args is ["--hold-legacy-journal", var journalFixture, var journalPhase])
{
    AgentLegacyTransitionJournalChecks.Hold(journalFixture, int.Parse(journalPhase));
    return;
}

if (args is ["--legacy-preflight-checks"])
{
    AgentLegacyUpdatePreflightChecks.Run();
    return;
}

if (args is ["--legacy-startup-barrier-checks"])
{
    AgentLegacyStartupBarrierChecks.Run();
    return;
}

if (args is ["--legacy-evacuation-checks", var evacuationCandidate])
{
    try { AgentLegacyEvacuationChecks.Run(evacuationCandidate); }
    catch (Exception error) { Console.Error.WriteLine(error); Environment.ExitCode = 1; }
    return;
}

if (args is ["--hold-legacy-barrier", var legacyInstallation])
{
    using var barrier = FilaAgent.Setup.AgentLegacyStartupBarrier.Acquire(legacyInstallation);
    Console.WriteLine("LOCKED");
    await Console.In.ReadLineAsync();
    return;
}

if (args is ["--update-validation-checks", var candidateHost])
{
    AgentUpdateValidationChecks.Run(candidateHost);
    return;
}

if (args is ["--check-startup-mutex", var mutexName])
{
    using var mutex = new Mutex(initiallyOwned: false, name: mutexName);
    var acquired = mutex.WaitOne(0);
    Console.WriteLine(acquired ? "FREE" : "BUSY");
    if (acquired) mutex.ReleaseMutex();
    return;
}

if (args is ["--hold-gate", var directory])
{
    using var lease = new AgentMaintenanceGate(directory).TryAcquire();
    Console.WriteLine(lease is null ? "BUSY" : "LOCKED");
    if (lease is not null) await Console.In.ReadLineAsync();
    return;
}

var checks = 0;
void Check(bool passed, string name)
{
    if (!passed) throw new InvalidOperationException(name);
    Console.WriteLine($"PASS {name}");
    checks++;
}

var root = Directory.CreateTempSubdirectory("fila-maintenance-gate-contract-").FullName;
try
{
    using var operations = new AgentLocalOperationsStore(Path.Combine(root, "agent-operations.sqlite"));
    var handler = new ApiHandler();
    using var http = new HttpClient(handler);
    using var cloud = new AgentCloudClient(new Uri("https://fixture.invalid"), http);
    var printerCredentials = new AgentPrinterCredentialStore(root, new FixtureProtector());
    await using var printers = new AgentPrinterConnectionManager(cloud, printerCredentials);
    var cache = new AgentPrintFileCache(cloud, Path.Combine(root, "cache"));
    using var printerCommands = new AgentPrinterCommandHandler(cloud, operations, printers, cache);
    var slicing = new ProductionJobSlicingCommandHandler(cloud, operations, new ProductionJobSlicingService(cloud, cache));
    var polling = new AgentCommandPollingService(cloud, operations, printerCommands, slicing);
    var credentials = new AgentCredentials { AgentId = "fixture-agent", AgentSecret = "fixture-token", TenantId = "fixture-tenant" };
    using (var child = StartGateHolder(root))
    {
        Check(await child.StandardOutput.ReadLineAsync().WaitAsync(TimeSpan.FromSeconds(15)) == "LOCKED",
            "processo separado obtem lease de manutencao");
        var result = await polling.PollOnceAsync(credentials);
        Check(handler.RequestCount == 0 && result.Status == "maintenance-blocked",
            "lease de manutencao impede qualquer consulta de comandos ou efeito fisico");
        await child.StandardInput.WriteLineAsync("release");
        await child.WaitForExitAsync().WaitAsync(TimeSpan.FromSeconds(15));
        Check(child.ExitCode == 0, "saida normal libera lease entre processos");
    }
    var admitted = await polling.PollOnceAsync(credentials);
    Check(handler.RequestCount == 1 && admitted.Status == "empty", "liberar lease permite proxima consulta");

    handler.BlockNextRequest();
    var inFlight = polling.PollOnceAsync(credentials);
    await handler.RequestEntered.Task.WaitAsync(TimeSpan.FromSeconds(10));
    using (var contender = StartGateHolder(root))
    {
        Check(await contender.StandardOutput.ReadLineAsync().WaitAsync(TimeSpan.FromSeconds(15)) == "BUSY",
            "poll em andamento impede manutencao em outro processo");
        await contender.WaitForExitAsync().WaitAsync(TimeSpan.FromSeconds(15));
    }
    handler.ReleaseRequest();
    await inFlight.WaitAsync(TimeSpan.FromSeconds(10));
    using (var afterCommand = new AgentMaintenanceGate(root).TryAcquire())
        Check(afterCommand is not null, "conclusao do poll libera manutencao");

    using (var crashed = StartGateHolder(root))
    {
        Check(await crashed.StandardOutput.ReadLineAsync().WaitAsync(TimeSpan.FromSeconds(15)) == "LOCKED",
            "novo processo readquire arquivo persistente");
        crashed.Kill();
        await crashed.WaitForExitAsync().WaitAsync(TimeSpan.FromSeconds(15));
    }
    FileStream? afterCrash = null;
    var releaseDeadline = Stopwatch.StartNew();
    while (afterCrash is null && releaseDeadline.Elapsed < TimeSpan.FromSeconds(5))
    {
        afterCrash = new AgentMaintenanceGate(root).TryAcquire();
        if (afterCrash is null) await Task.Delay(50);
    }
    using (afterCrash)
        Check(afterCrash is not null, "termino abrupto do dono libera lock sem apagar arquivo");

    var gate = new AgentMaintenanceGate(root);
    var credentialStore = new AgentCredentialStore(root, new FixtureProtector());
    var portProbe = new TcpListener(IPAddress.Loopback, 0);
    portProbe.Start();
    var port = ((IPEndPoint)portProbe.LocalEndpoint).Port;
    portProbe.Stop();
    await using (var server = new AgentLocalServer(port, [], credentialStore, maintenance: gate))
    {
        await server.StartAsync();
        using var localHttp = new HttpClient();
        using var health = JsonDocument.Parse(await localHttp.GetStringAsync($"http://127.0.0.1:{port}/healthz"));
        var peer = health.RootElement;
        Check(gate.MatchesRuntime(peer.GetProperty("maintenanceProtocol").GetInt32(), peer.GetProperty("maintenanceScope").GetString(),
            peer.GetProperty("processId").GetInt32(), [Environment.ProcessId]), "health identifica protocolo scope e processo do runtime");
        Check(!health.RootElement.ToString().Contains(root, StringComparison.OrdinalIgnoreCase), "health nao expoe caminho dos dados");
    }
    Check(new AgentMaintenanceGate(root + Path.DirectorySeparatorChar).Scope == gate.Scope, "scope normaliza separador final");
    Check(!gate.MatchesRuntime(0, null, 0, [Environment.ProcessId]), "health legado nao autoriza manutencao");
    Check(!gate.MatchesRuntime(AgentMaintenanceGate.ProtocolVersion, gate.Scope, Environment.ProcessId, []), "health de processo fora da instalacao nao autoriza manutencao");
    Check(!gate.MatchesRuntime(AgentMaintenanceGate.ProtocolVersion, new AgentMaintenanceGate(Path.Combine(root, "other")).Scope,
        Environment.ProcessId, [Environment.ProcessId]), "diretorio divergente nao autoriza manutencao");

    var installation = Directory.CreateDirectory(Path.Combine(root, "installation")).FullName;
    foreach (var unsafeData in new[] { installation, installation + Path.DirectorySeparatorChar,
                 Path.Combine(installation, "test-data"), Path.Combine(installation, "child", "..", "data"),
                 Path.Combine(installation.ToUpperInvariant(), "DATA") })
    {
        var rejected = false;
        try { AgentMaintenanceGate.CreateForInstallation(installation, unsafeData); }
        catch (InvalidOperationException) { rejected = true; }
        Check(rejected, "recusa gate igual ou descendente da instalacao: " + Path.GetRelativePath(root, unsafeData));
    }
    Check(!Directory.EnumerateFileSystemEntries(installation).Any(), "recusa antes de criar lock ou diretorios na instalacao");
    var external = AgentMaintenanceGate.CreateForInstallation(installation, Path.Combine(root, "installation-data"));
    using (var externalLease = external.TryAcquire())
    {
        Check(externalLease is not null, "diretorio externo com prefixo semelhante permite gate");
        var backup = Path.Combine(root, "installation-backup");
        Directory.Move(installation, backup);
        Check(Directory.Exists(backup) && !Directory.Exists(installation), "lease externa permite mover instalacao no Windows");
        Directory.Move(backup, installation);
        Check(Directory.Exists(installation), "lease externa permite restaurar instalacao");
    }

    var junction = Path.Combine(root, "junction-to-installation");
    var linkStart = new ProcessStartInfo("cmd.exe") { UseShellExecute = false, RedirectStandardOutput = true, RedirectStandardError = true };
    foreach (var argument in new[] { "/d", "/c", "mklink", "/J", junction, installation }) linkStart.ArgumentList.Add(argument);
    using (var linkProcess = Process.Start(linkStart) ?? throw new InvalidOperationException("Nao foi possivel iniciar fixture junction."))
    {
        await linkProcess.WaitForExitAsync().WaitAsync(TimeSpan.FromSeconds(15));
        Check(linkProcess.ExitCode == 0 && (File.GetAttributes(junction) & FileAttributes.ReparsePoint) != 0, "fixture cria junction real para instalacao");
    }
    foreach (var (installPath, dataPath) in new[]
             {
                 (installation, junction), (installation, Path.Combine(junction, "new-data")),
                 (junction, Path.Combine(installation, "new-data"))
             })
    {
        var rejected = false;
        try { AgentMaintenanceGate.CreateForInstallation(installPath, dataPath); }
        catch (InvalidOperationException) { rejected = true; }
        Check(rejected, "identidade fisica recusa junction igual ou descendente");
    }
    Check(!Directory.EnumerateFileSystemEntries(installation).Any(), "recusa junction sem criar lock ou filho no destino");

    var shortBuffer = new StringBuilder(32768);
    var shortLength = NativePaths.GetShortPathName(installation, shortBuffer, shortBuffer.Capacity);
    if (shortLength > 0 && shortLength < shortBuffer.Capacity && !string.Equals(shortBuffer.ToString(), installation, StringComparison.OrdinalIgnoreCase))
    {
        var rejected = false;
        try { AgentMaintenanceGate.CreateForInstallation(installation, Path.Combine(shortBuffer.ToString(), "new-data")); }
        catch (InvalidOperationException) { rejected = true; }
        Check(rejected, "identidade fisica recusa alias 8.3 dentro da instalacao");
    }
    else Console.WriteLine("SKIP volume nao forneceu alias 8.3 para fixture; caminho curto nao exercitado.");
    Console.WriteLine($"{checks} verificacoes passaram.");
}
finally
{
    Microsoft.Data.Sqlite.SqliteConnection.ClearAllPools();
    // Remove only the junction entry while its fixture target still exists. Do not
    // recurse through it or leave a dangling alias for the recursive root cleanup.
    if (!string.Equals(Path.GetDirectoryName(root), Path.TrimEndingDirectorySeparator(Path.GetFullPath(Path.GetTempPath())), StringComparison.OrdinalIgnoreCase) ||
        !Path.GetFileName(root).StartsWith("fila-maintenance-gate-contract-", StringComparison.Ordinal))
        throw new InvalidOperationException("Raiz temporaria de teste nao reconhecida; limpeza interrompida.");
    var junctionPath = Path.Combine(root, "junction-to-installation");
    if (Directory.Exists(junctionPath))
    {
        var link = new DirectoryInfo(junctionPath);
        var expectedTarget = Path.GetFullPath(Path.Combine(root, "installation"));
        if ((link.Attributes & FileAttributes.ReparsePoint) == 0 ||
            !string.Equals(link.ResolveLinkTarget(returnFinalTarget: true)?.FullName, expectedTarget, StringComparison.OrdinalIgnoreCase))
            throw new InvalidOperationException("Junction de teste ou alvo temporario nao reconhecido; limpeza interrompida.");
        Directory.Delete(junctionPath, recursive: false);
    }
    Directory.Delete(root, recursive: true);
}

static Process StartGateHolder(string root)
{
    var executable = Environment.ProcessPath ?? throw new InvalidOperationException("Processo de teste desconhecido.");
    var start = new ProcessStartInfo(executable) { UseShellExecute = false, RedirectStandardInput = true, RedirectStandardOutput = true };
    if (Path.GetFileNameWithoutExtension(executable).Equals("dotnet", StringComparison.OrdinalIgnoreCase))
        start.ArgumentList.Add(Assembly.GetExecutingAssembly().Location);
    start.ArgumentList.Add("--hold-gate");
    start.ArgumentList.Add(root);
    return Process.Start(start) ?? throw new InvalidOperationException("Nao foi possivel iniciar helper de teste.");
}

sealed class ApiHandler : HttpMessageHandler
{
    private TaskCompletionSource _release = new(TaskCreationOptions.RunContinuationsAsynchronously);
    public TaskCompletionSource RequestEntered { get; private set; } = new(TaskCreationOptions.RunContinuationsAsynchronously);
    private bool _blockNext;
    public void BlockNextRequest() => _blockNext = true;
    public void ReleaseRequest() => _release.TrySetResult();
    public int RequestCount { get; private set; }
    protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancellationToken)
    {
        RequestCount++;
        if (_blockNext)
        {
            _blockNext = false;
            RequestEntered.TrySetResult();
            await _release.Task.WaitAsync(cancellationToken);
        }
        return new HttpResponseMessage(HttpStatusCode.OK)
        {
            Content = new StringContent("{\"command\":null}", Encoding.UTF8, "application/json")
        };
    }
}

sealed class FixtureProtector : IAgentDataProtector
{
    public byte[] Protect(byte[] data) => data;
    public byte[] Unprotect(byte[] data) => data;
}

static class NativePaths
{
    [DllImport("kernel32.dll", EntryPoint = "GetShortPathNameW", CharSet = CharSet.Unicode, ExactSpelling = true, SetLastError = true)]
    public static extern uint GetShortPathName(string path, StringBuilder result, int capacity);
}
