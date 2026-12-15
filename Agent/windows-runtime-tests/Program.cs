using System.Net;
using System.Buffers.Binary;
using System.Collections.Concurrent;
using System.Globalization;
using System.IO.Compression;
using System.Net.Sockets;
using System.Text;
using System.Text.Json;
using FilaAgent.Runtime;
using FilaAgent.ReleaseTool;
using FilaAgentHost;
using Microsoft.Data.Sqlite;

var assertions = 0;
void Check(bool condition, string message)
{
    assertions++;
    if (!condition) throw new InvalidOperationException("FAIL: " + message);
    Console.WriteLine("PASS: " + message);
}

try
{
if (args.Length > 0 && args[0].Equals("--orca-live-smoke", StringComparison.OrdinalIgnoreCase))
{
    var executable = args.Length > 1 ? args[1] : OrcaSlicerService.ResolveConfiguredExecutable(new Dictionary<string, string?>());
    var applicationBase = args.Length > 2 ? args[2] : null;
    return await RunOrcaLiveSmokeAsync(executable, applicationBase);
}
if (args.Length > 0 && args[0].Equals("--orca-store-discovery-smoke", StringComparison.OrdinalIgnoreCase))
{
    var executable = OrcaSlicerService.ResolveConfiguredExecutable(new Dictionary<string, string?>());
    var unsupportedVersion = OrcaSlicerService.FindUnvalidatedStorePackageVersion();
    Console.WriteLine($"Resolved Orca executable: {(string.IsNullOrWhiteSpace(executable) ? "none" : executable)}");
    Console.WriteLine($"Unvalidated Store package version: {unsupportedVersion ?? "none"}");
    return 0;
}
if (args.Length > 1 && args[0].Equals("--orca-preset-inheritance-live", StringComparison.OrdinalIgnoreCase))
{
    await OrcaPresetInheritanceChecks.RunLiveAsync(Check, Path.GetFullPath(args[1]));
    return 0;
}
if (args.Length > 1 && args[0].Equals("--orca-plate-temperature-live", StringComparison.OrdinalIgnoreCase))
{
    await RunOrcaPlateTemperatureLiveAsync(Path.GetFullPath(args[1]), args.Length > 2 ? args[2] : "2.4.2", Check);
    return 0;
}
if (args.Length > 2 && args[0].Equals("--orca-native-plate-live", StringComparison.OrdinalIgnoreCase))
{
    await OrcaNativePlateLiveChecks.RunAsync(Check, Path.GetFullPath(args[1]), Path.GetFullPath(args[2]));
    return 0;
}
if (args.Contains("--maintenance-health-check", StringComparer.OrdinalIgnoreCase))
{
    await AgentMaintenanceHealthChecks.RunAsync(Check);
    return 0;
}
if (args.Contains("--reconciliation-heartbeat-check", StringComparer.OrdinalIgnoreCase))
{
    await AgentReconciliationHeartbeatChecks.RunAsync(Check);
    return 0;
}
if (args.Contains("--monitor-persistence-checks", StringComparer.OrdinalIgnoreCase))
{
    await AgentMonitorPersistenceChecks.RunAsync(Check);
    return 0;
}
if (args.Contains("--print-start-reconciliation-check", StringComparer.OrdinalIgnoreCase))
{
    AgentPrintStartReconciliationChecks.Run(Check);
    return 0;
}
if (args.Contains("--print-start-dispatch-check", StringComparer.OrdinalIgnoreCase))
{
    await AgentPrintStartDispatchChecks.RunAsync(Check);
    return 0;
}
if (args.Contains("--marlin-reconciliation-check", StringComparer.OrdinalIgnoreCase))
{
    await AgentMarlinReconciliationChecks.RunAsync(Check);
    return 0;
}
if (args.Contains("--bambu-ftps-only", StringComparer.OrdinalIgnoreCase))
{
    await BambuRuntimeIntegrationChecks.RunFtpsAsync(Check);
    return 0;
}
if (args.Contains("--bambu-subscription-contract", StringComparer.OrdinalIgnoreCase))
{
    await BambuRuntimeIntegrationChecks.RunSubscriptionChecksAsync(Check);
    return 0;
}
if (args.Contains("--bambu-mqtt-local", StringComparer.OrdinalIgnoreCase))
{
    await BambuRuntimeIntegrationChecks.RunMqttAsync(Check);
    return 0;
}

await AgentMaintenanceHealthChecks.RunAsync(Check);
await AgentReconciliationHeartbeatChecks.RunAsync(Check);
await AgentMonitorPersistenceChecks.RunAsync(Check);
AgentPrintStartReconciliationChecks.Run(Check);
await AgentPrintStartDispatchChecks.RunAsync(Check);
await AgentMarlinReconciliationChecks.RunAsync(Check);
await OrcaFilamentMetricsChecks.RunAsync(Check);
await BambuRuntimeIntegrationChecks.RunSubscriptionChecksAsync(Check);
BambuCertificateValidationChecks.Run(Check);
await OrcaPresetInheritanceChecks.RunAsync(Check);

Check(!new AgentApiException(HttpStatusCode.NotFound, "API do Agent respondeu 404.").HasInvalidCredentials,
    "404 generico nao revoga o pareamento");
Check(new AgentApiException(HttpStatusCode.Unauthorized, "Agent invalido").HasInvalidCredentials,
    "401 de credencial invalida continua exigindo novo pareamento");

var logTestRoot = Path.Combine(Path.GetTempPath(), "fila-log-contract-" + Guid.NewGuid().ToString("N"));
Directory.CreateDirectory(logTestRoot);
try
{
    var logger = new AgentFileLog(logTestRoot, maxBytes: 160, archiveCount: 2);
    Check(logger.TryWrite("runtime", "Primeiro evento"), "log grava evento local");
    Check(File.ReadAllText(Path.Combine(logTestRoot, "host.log")).Contains("[runtime] Primeiro evento"), "log identifica categoria");
    for (var i = 0; i < 30; i++) Check(logger.TryWrite("host", "Evento de teste " + i), "log aceita gravacao e rotacao");
    Check(File.Exists(Path.Combine(logTestRoot, "host.log.1")) && File.Exists(Path.Combine(logTestRoot, "host.log.2")) && !File.Exists(Path.Combine(logTestRoot, "host.log.3")), "log limita arquivos rotacionados");
    var unavailable = new AgentFileLog(Path.Combine(logTestRoot, "absent", "nested"));
    Check(!unavailable.TryWrite("host", "teste"), "falha de gravacao e informada sem lancar excecao");
}
finally { Directory.Delete(logTestRoot, true); }

var untrustedRoot = "SignTool Error: A certificate chain processed, but terminated in a root certificate which is not trusted by the trust provider.\nSignTool Error: Signing verification failed.";
var runnerUntrustedRoot = "Timestamp: DigiCert Timestamp Responder\nNumber of files successfully Verified: 0\nNumber of warnings: 0\nNumber of errors: 1\nSignTool Error: A certificate chain processed, but terminated in a root\n\tcertificate which is not trusted by the trust provider.";
Check(NativeProtocol.TryParsePairingCode("fila-agent://pair?code=FILA-PAIR-20261008") == "FILA-PAIR-20261008", "protocolo Fila Agent aceita somente codigo de pareamento valido");
Check(NativeProtocol.TryParsePairingCode("printflow-agent://pair?code=FILA-PAIR-20261008") is null, "protocolo legado PrintFlow deixa de iniciar o Agent");
Check(AuthenticodeVerificationPolicy.IsAcceptable(0, "Successfully verified."), "Authenticode aceita somente sucesso sem avisos");
Check(AuthenticodeVerificationPolicy.IsAcceptable(1, untrustedRoot), "Authenticode permite apenas a falha de raiz não confiável do certificado Early Access");
Check(AuthenticodeVerificationPolicy.IsAcceptable(1, runnerUntrustedRoot), "Authenticode reconhece a quebra de linha e contadores do SignTool no runner");
Check(!AuthenticodeVerificationPolicy.IsAcceptable(1, runnerUntrustedRoot.Replace("Number of warnings: 0", "Number of warnings: 1")), "Authenticode rejeita avisos reais do SignTool");
Check(!AuthenticodeVerificationPolicy.IsAcceptable(1, runnerUntrustedRoot + "\nSignTool Error: hash mismatch."), "Authenticode rejeita hash invalido mesmo com raiz nao confiavel no runner");
Check(!AuthenticodeVerificationPolicy.IsAcceptable(2, untrustedRoot), "Authenticode rejeita resultado de aviso do SignTool");
Check(!AuthenticodeVerificationPolicy.IsAcceptable(1, "SignTool Error: hash mismatch."), "Authenticode rejeita hash inválido mesmo quando o SignTool falha");
Check(!AuthenticodeVerificationPolicy.IsAcceptable(1, untrustedRoot + "\nSignTool Error: bad digest."), "Authenticode rejeita falha de digest combinada com raiz não confiável");
Check(!AuthenticodeVerificationPolicy.IsAcceptable(1, "SignTool Error: Signing verification failed."), "Authenticode rejeita erro sem a causa de confiança esperada");

var oldConfig = AgentConfiguration.FromEnvironment(new Dictionary<string, string?>
{
    ["PRINTFLOW_ENVIRONMENT"] = "DEVELOPMENT",
    ["PRINTFLOW_API_URL"] = "http://localhost:3333",
    ["PRINTFLOW_AGENT_LOCAL_PORT"] = "17874",
    ["PRINTFLOW_AGENT_HEALTH_SNAPSHOT_MS"] = "120000",
    ["PRINTFLOW_AGENT_WS_POLL_MS"] = "70000",
    ["PRINTFLOW_AGENT_SSE_POLL_MS"] = "40000"
}, appData: Path.GetTempPath(), localAppData: Path.GetTempPath());
Check(oldConfig.ApiUrl.AbsoluteUri == "http://localhost:3333/" && oldConfig.LocalPort == 17874, "aceita configuracao PRINTFLOW_* atual");
Check(oldConfig.HealthSnapshotInterval == TimeSpan.FromMinutes(2) &&
    oldConfig.WebSocketCommandPollInterval == TimeSpan.FromSeconds(70) &&
    oldConfig.SseCommandPollInterval == TimeSpan.FromSeconds(40),
    "aceita intervalos de health e polling configurados pelo alias PRINTFLOW");

var aliasConfig = AgentConfiguration.FromEnvironment(new Dictionary<string, string?>
{
    ["FILA_AGENT_ENVIRONMENT"] = "DEVELOPMENT",
    ["PRINTFLOW_ENVIRONMENT"] = "PRODUCTION",
    ["FILA_AGENT_API_URL"] = "http://127.0.0.1:3333",
    ["PRINTFLOW_API_URL"] = "https://old.example",
    ["FILA_AGENT_HEALTH_SNAPSHOT_MS"] = "90000",
    ["PRINTFLOW_AGENT_HEALTH_SNAPSHOT_MS"] = "180000",
    ["FILA_AGENT_WS_POLL_MS"] = "120000",
    ["PRINTFLOW_AGENT_WS_POLL_MS"] = "200000",
    ["FILA_AGENT_SSE_POLL_MS"] = "60000",
    ["PRINTFLOW_AGENT_SSE_POLL_MS"] = "90000"
}, appData: Path.GetTempPath(), localAppData: Path.GetTempPath());
Check(aliasConfig.ApiUrl.Host == "127.0.0.1", "variavel FILA_AGENT_* tem precedencia sobre alias legado");
Check(aliasConfig.HealthSnapshotInterval == TimeSpan.FromSeconds(90) &&
    aliasConfig.WebSocketCommandPollInterval == TimeSpan.FromSeconds(120) &&
    aliasConfig.SseCommandPollInterval == TimeSpan.FromSeconds(60),
    "intervalos FILA_AGENT_* prevalecem sobre aliases PRINTFLOW conflitantes");
var boundedPollConfig = AgentConfiguration.FromEnvironment(new Dictionary<string, string?>
{
    ["FILA_AGENT_HEALTH_SNAPSHOT_MS"] = "1",
    ["FILA_AGENT_WS_POLL_MS"] = "1",
    ["FILA_AGENT_SSE_POLL_MS"] = "1"
}, appData: Path.GetTempPath(), localAppData: Path.GetTempPath());
Check(boundedPollConfig.HealthSnapshotInterval == TimeSpan.FromSeconds(60) &&
    boundedPollConfig.WebSocketCommandPollInterval == TimeSpan.FromSeconds(60) &&
    boundedPollConfig.SseCommandPollInterval == TimeSpan.FromSeconds(30),
    "intervalos de health e polling aplicam limites minimos seguros");
Check(AgentRealtimeNotificationClient.BuildWebSocketEndpoint(new Uri("https://api.example.test/base")).AbsoluteUri ==
    "wss://api.example.test/api/agents/ws" &&
    AgentRealtimeNotificationClient.BuildSseEndpoint(new Uri("https://api.example.test/base")).AbsolutePath == "/api/agents/events",
    "runtime C# monta endpoints oficiais WebSocket e SSE preservando host seguro da API");

var realtimeSseHandler = new RealtimeSseHandler(": keepalive\n\n" +
    "event: ready\ndata: {\"type\":\"ready\"}\n\n" +
    "event: command\ndata: {\"type\":\ndata: \"command_available\"}\n\n");
using (var realtimeSseHttp = new HttpClient(realtimeSseHandler) { Timeout = Timeout.InfiniteTimeSpan })
using (var realtimeSseCancellation = new CancellationTokenSource())
using (var unusedRealtimePort = new TcpListener(IPAddress.Loopback, 0))
{
    unusedRealtimePort.Start();
    var unavailableWebSocketPort = ((IPEndPoint)unusedRealtimePort.LocalEndpoint).Port;
    unusedRealtimePort.Stop();
    var realtimeConfiguration = new AgentConfiguration("DEVELOPMENT", new Uri("https://api.example.test"),
        new Uri($"ws://127.0.0.1:{unavailableWebSocketPort}"), [], 17873, Path.GetTempPath(), Path.GetTempPath(), "0.1.25");
    using var realtimeClient = new AgentRealtimeNotificationClient(realtimeConfiguration, realtimeSseHttp);
    var realtimeSseCommandSeen = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
    var realtimeModes = new System.Collections.Concurrent.ConcurrentQueue<string>();
    var realtimeCredentials = new AgentCredentials { AgentId = "agent-realtime", AgentSecret = "secret-realtime" };
    var realtimeTask = realtimeClient.RunAsync(realtimeCredentials,
        () => { realtimeSseCommandSeen.TrySetResult(); realtimeSseCancellation.Cancel(); },
        mode => realtimeModes.Enqueue(mode), realtimeSseCancellation.Token);
    await realtimeSseCommandSeen.Task.WaitAsync(TimeSpan.FromSeconds(5));
    try { await realtimeTask.WaitAsync(TimeSpan.FromSeconds(5)); }
    catch (OperationCanceledException) when (realtimeSseCancellation.IsCancellationRequested) { }
    Check(realtimeSseHandler.LastPath == "/api/agents/events" && realtimeSseHandler.LastAgentId == "agent-realtime" &&
        realtimeSseHandler.LastAgentSecret == "secret-realtime" && realtimeSseHandler.LastAccept == "text/event-stream" &&
        realtimeModes.Contains("sse"),
        "fallback SSE C# autentica com headers do Agent, interpreta evento multiline e acorda polling de comandos");
}

var realtimeWebSocketPort = GetFreePort();
using (var realtimeWebSocketListener = new TcpListener(IPAddress.Loopback, realtimeWebSocketPort))
using (var realtimeWebSocketCancellation = new CancellationTokenSource())
{
    realtimeWebSocketListener.Start();
    var realtimeWebSocketRequest = new TaskCompletionSource<string>(TaskCreationOptions.RunContinuationsAsynchronously);
    var realtimeWebSocketServer = Task.Run(async () =>
    {
        using var client = await realtimeWebSocketListener.AcceptTcpClientAsync(realtimeWebSocketCancellation.Token);
        var stream = client.GetStream();
        var request = await ReadHttpHeadersAsync(stream, realtimeWebSocketCancellation.Token);
        realtimeWebSocketRequest.TrySetResult(request);
        var key = ReadHttpHeader(request, "Sec-WebSocket-Key");
        var accept = Convert.ToBase64String(System.Security.Cryptography.SHA1.HashData(
            Encoding.ASCII.GetBytes(key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11")));
        var handshake = Encoding.ASCII.GetBytes("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n" +
            $"Sec-WebSocket-Accept: {accept}\r\n\r\n");
        await stream.WriteAsync(handshake, realtimeWebSocketCancellation.Token);
        await WriteWebSocketTextFrameAsync(stream, "{\"type\":\"ready\"}", realtimeWebSocketCancellation.Token);
        await WriteWebSocketTextFrameAsync(stream, "{\"type\":\"command_available\"}", realtimeWebSocketCancellation.Token);
    });

    var realtimeWebSocketConfiguration = new AgentConfiguration("DEVELOPMENT",
        new Uri($"http://127.0.0.1:{realtimeWebSocketPort}"),
        new Uri($"ws://127.0.0.1:{realtimeWebSocketPort}"), [], 17873, Path.GetTempPath(), Path.GetTempPath(), "0.1.25");
    using var realtimeWebSocketClient = new AgentRealtimeNotificationClient(realtimeWebSocketConfiguration);
    var realtimeWebSocketCommandSeen = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
    var realtimeWebSocketModes = new System.Collections.Concurrent.ConcurrentQueue<string>();
    var realtimeWebSocketTask = realtimeWebSocketClient.RunAsync(
        new AgentCredentials { AgentId = "agent-websocket", AgentSecret = "secret-websocket" },
        () => { realtimeWebSocketCommandSeen.TrySetResult(); realtimeWebSocketCancellation.Cancel(); },
        mode => realtimeWebSocketModes.Enqueue(mode), realtimeWebSocketCancellation.Token);
    await realtimeWebSocketCommandSeen.Task.WaitAsync(TimeSpan.FromSeconds(5));
    var realtimeUpgradeRequest = await realtimeWebSocketRequest.Task.WaitAsync(TimeSpan.FromSeconds(5));
    try { await realtimeWebSocketTask.WaitAsync(TimeSpan.FromSeconds(5)); }
    catch (OperationCanceledException) when (realtimeWebSocketCancellation.IsCancellationRequested) { }
    await realtimeWebSocketServer.WaitAsync(TimeSpan.FromSeconds(5));
    Check(realtimeUpgradeRequest.StartsWith("GET /api/agents/ws HTTP/1.1", StringComparison.Ordinal) &&
        ReadHttpHeader(realtimeUpgradeRequest, "x-agent-id") == "agent-websocket" &&
        ReadHttpHeader(realtimeUpgradeRequest, "x-agent-secret") == "secret-websocket" &&
        realtimeWebSocketModes.Contains("websocket"),
        "WebSocket C# faz upgrade com autenticaÃ§Ã£o do Agent e sinaliza apenas command_available");
}

InvalidOperationException? productionRejected = null;
var productionConfig = AgentConfiguration.FromEnvironment(new Dictionary<string, string?>
{
    ["FILA_AGENT_ENVIRONMENT"] = "PRODUCTION"
}, appData: Path.GetTempPath(), localAppData: Path.GetTempPath());
Check(productionConfig.ApiUrl.AbsoluteUri == "https://printflow-api-4y5l.onrender.com/" &&
    productionConfig.WebSocketUrl.Scheme == "wss" &&
    productionConfig.AppOrigins.All(origin => Uri.TryCreate(origin, UriKind.Absolute, out var parsed) && parsed.Scheme == "https"),
    "aceita endpoints HTTPS/WSS oficiais na configuracao padrao de PRODUCTION");

try
{
    AgentConfiguration.FromEnvironment(new Dictionary<string, string?>
    {
        ["PRINTFLOW_ENVIRONMENT"] = "PRODUCTION",
        ["PRINTFLOW_API_URL"] = "http://localhost:3333/private?token=do-not-log"
    });
}
catch (InvalidOperationException error) { productionRejected = error; }
Check(productionRejected is not null, "rejeita endpoint local em PRODUCTION");
Check(productionRejected?.Message.Contains("http://localhost", StringComparison.Ordinal) == true &&
    !productionRejected.Message.Contains("private", StringComparison.Ordinal) &&
    !productionRejected.Message.Contains("do-not-log", StringComparison.Ordinal),
    "diagnostico de URL insegura informa somente esquema e host, sem caminho ou query");

var tempRoot = Path.Combine(Path.GetTempPath(), "fila-agent-runtime-test-" + Guid.NewGuid().ToString("N"));
Directory.CreateDirectory(tempRoot);
var appDataFixture = Path.Combine(tempRoot, "app-data-fixture");
var newDataRoot = Path.Combine(appDataFixture, "Fila Agent");
var legacyDataRoot = Path.Combine(appDataFixture, "PrintFlow Agent");
Check(AgentLocalPaths.ResolveDataDirectory(new Dictionary<string, string?>(), appDataFixture) == Path.GetFullPath(newDataRoot),
    "instalacao nova escolhe o diretorio de dados Fila Agent");
Directory.CreateDirectory(legacyDataRoot);
Check(AgentLocalPaths.ResolveDataDirectory(new Dictionary<string, string?>(), appDataFixture) == Path.GetFullPath(legacyDataRoot),
    "diretorio PrintFlow existente preserva os dados durante upgrade e rollback");
Directory.CreateDirectory(newDataRoot);
Check(AgentLocalPaths.ResolveDataDirectory(new Dictionary<string, string?>(), appDataFixture) == Path.GetFullPath(legacyDataRoot),
    "diretorio legado prevalece quando ambos existem para evitar perder o pareamento");
var explicitNewDataRoot = Path.Combine(tempRoot, "explicit-fila-data");
var configuredNewDataRoot = AgentLocalPaths.ResolveDataDirectory(new Dictionary<string, string?>
{
    ["FILA_AGENT_DATA_DIR"] = explicitNewDataRoot,
    ["PRINTFLOW_AGENT_DATA_DIR"] = Path.Combine(tempRoot, "ignored-legacy-data")
}, appDataFixture);
Check(configuredNewDataRoot == Path.GetFullPath(explicitNewDataRoot),
    "FILA_AGENT_DATA_DIR prevalece sobre caminho legado e diretórios detectados");
var explicitLegacyDataRoot = Path.Combine(tempRoot, "explicit-legacy-data");
Check(AgentLocalPaths.ResolveDataDirectory(new Dictionary<string, string?>
{
    ["PRINTFLOW_AGENT_DATA_DIR"] = explicitLegacyDataRoot
}, appDataFixture) == Path.GetFullPath(explicitLegacyDataRoot),
    "alias PRINTFLOW_AGENT_DATA_DIR preserva configuração explícita antiga");
try
{
    var protector = new ReversibleTestProtector();
    var store = new AgentCredentialStore(tempRoot, protector);
    var credentials = new AgentCredentials
    {
        AgentId = "agent-test-123",
        AgentSecret = "pf_agent_private_secret",
        TenantId = "tenant-test",
        TenantName = "Empresa teste",
        MachineName = "PC-TESTE",
        CredentialVersion = 1
    };
    await store.SaveAsync(credentials);
    var disk = await File.ReadAllTextAsync(Path.Combine(tempRoot, "agent.json"));
    Check(!disk.Contains(credentials.AgentSecret, StringComparison.Ordinal), "credencial nova nao fica em texto puro no arquivo");
    Check((await store.LoadAsync()) == credentials, "credencial DPAPI volta com os mesmos campos");
    var rotatingCredentials = credentials with { AgentSecret = "rotated-secret-test", PendingCredentialVersion = 2 };
    await store.SaveAsync(rotatingCredentials);
    Check((await store.LoadAsync()) == rotatingCredentials && !(await File.ReadAllTextAsync(Path.Combine(tempRoot, "agent.json"))).Contains("rotated-secret-test", StringComparison.Ordinal), "segredo pendente de rotação persiste protegido para recuperação após reinício");
    await store.SaveAsync(credentials);

    var printerCredentialRoot = Path.Combine(tempRoot, "legacy-printer-credentials");
    Directory.CreateDirectory(printerCredentialRoot);
    const string nodePrinterStoreFixture = "{\"version\":2,\"salt\":\"Rml4dHVyZVNhbHQ=\",\"printers\":{\"bambu:TESTSERIAL\":{\"protocol\":\"bambu\",\"updatedAt\":\"2026-01-01T00:00:00.000Z\",\"encrypted\":{\"iv\":\"AAECAwQFBgcICQoL\",\"tag\":\"T81kKaL31OkxR7UwYu/QgQ==\",\"value\":\"/etqihlQcuiPNlpEWyS8FRMscuYs6nEyn8Bv9W4/MZuT9PMWT1ZvvGgynP5V3slDiad9Tg==\"}}}}";
    var nodePrinterStorePayload = Convert.ToBase64String(protector.Protect(Encoding.UTF8.GetBytes(nodePrinterStoreFixture)));
    await File.WriteAllTextAsync(Path.Combine(printerCredentialRoot, "printer-credentials.json"),
        JsonSerializer.Serialize(new { version = 2, protection = "windows-dpapi", payload = nodePrinterStorePayload }, new JsonSerializerOptions(JsonSerializerDefaults.Web)));
    var credentialUser = new PrinterCredentialUserContext("fixture-host", "fixture-user", @"C:\fixture");
    using var printerCredentialStore = new AgentPrinterCredentialStore(printerCredentialRoot, protector, credentialUser);
    var legacyPrinterCredentials = await printerCredentialStore.LoadAsync(new PrinterCredentialIdentity("bambu", Serial: "TESTSERIAL"));
    Check(legacyPrinterCredentials.GetValueOrDefault("accessCode") == "test-lan-code" && legacyPrinterCredentials.GetValueOrDefault("serial") == "TESTSERIAL",
        "C# abre fixture de credencial Bambu cifrada no formato Node Scrypt e AES-GCM");

    var savedPrinterCredentials = await printerCredentialStore.SaveAsync(new PrinterCredentialIdentity("bambu", Serial: "TESTSERIAL"),
        new Dictionary<string, string?> { ["accessCode"] = "new-test-lan-code", ["serial"] = "TESTSERIAL", ["unused"] = "must-not-be-stored" });
    var rereadPrinterCredentials = await printerCredentialStore.LoadAsync(new PrinterCredentialIdentity("bambu", Serial: "TESTSERIAL"));
    var printerCredentialFile = await File.ReadAllTextAsync(printerCredentialStore.FilePath);
    Check(savedPrinterCredentials && rereadPrinterCredentials.GetValueOrDefault("accessCode") == "new-test-lan-code" &&
        !printerCredentialFile.Contains("new-test-lan-code", StringComparison.Ordinal) && !printerCredentialFile.Contains("must-not-be-stored", StringComparison.Ordinal),
        "C# grava credencial no formato DPAPI compatível sem expor nem persistir campos fora da whitelist");
    Check(AgentPrinterCredentialStore.GetPrinterCredentialKey(new PrinterCredentialIdentity("octoprint", "192.168.1.2")) == "octoprint:192.168.1.2:80" &&
        AgentPrinterCredentialStore.GetPrinterCredentialKey(new PrinterCredentialIdentity("moonraker", "192.168.1.3")) == "moonraker:192.168.1.3:7125" &&
        AgentPrinterCredentialStore.GetPrinterCredentialKey(new PrinterCredentialIdentity("prusalink", "192.168.1.4")) == "prusalink:192.168.1.4:80" &&
        AgentPrinterCredentialStore.GetPrinterCredentialKey(new PrinterCredentialIdentity("marlin", PortName: "COM3")) == "marlin:COM3",
        "chaves C# de credenciais preservam identidade por serial, IP/porta e porta COM");
    Check(await printerCredentialStore.ClearAsync(new PrinterCredentialIdentity("bambu", Serial: "TESTSERIAL")) &&
        (await printerCredentialStore.LoadAsync(new PrinterCredentialIdentity("bambu", Serial: "TESTSERIAL"))).Count == 0,
        "C# remove credencial apenas do identificador de impressora solicitado");

    if (OperatingSystem.IsWindows())
    {
        try
        {
            var realDpapiDirectory = Path.Combine(tempRoot, "printer-credentials-real-dpapi");
            var realDpapiIdentity = new PrinterCredentialIdentity("octoprint", "10.70.0.55", 80);
            var realDpapiProtector = new WindowsDpapiDataProtector();
            using var realDpapiWriter = new AgentPrinterCredentialStore(realDpapiDirectory, realDpapiProtector, credentialUser);
            await realDpapiWriter.SaveAsync(realDpapiIdentity, new Dictionary<string, string?> { ["apiKey"] = "DPAPI-SYNTHETIC-API-KEY" });
            var realDpapiFile = await File.ReadAllTextAsync(realDpapiWriter.FilePath);
            using var realDpapiReader = new AgentPrinterCredentialStore(realDpapiDirectory, realDpapiProtector, credentialUser);
            var realDpapiLoaded = await realDpapiReader.LoadAsync(realDpapiIdentity);
            Check(!realDpapiFile.Contains("DPAPI-SYNTHETIC-API-KEY", StringComparison.Ordinal) &&
                realDpapiLoaded.GetValueOrDefault("apiKey") == "DPAPI-SYNTHETIC-API-KEY",
                "DPAPI real do Windows persiste e recupera credencial sintetica de impressora entre instancias C#");
        }
        catch (System.Security.Cryptography.CryptographicException error) when
            (error.Message.Contains("user profile", StringComparison.OrdinalIgnoreCase))
        {
            Console.WriteLine("SKIP: DPAPI real requer perfil Windows carregado; os contratos locais seguem testados com o protetor controlado.");
        }
    }

    var legacyRoot = Path.Combine(tempRoot, "legacy");
    Directory.CreateDirectory(legacyRoot);
    await File.WriteAllTextAsync(Path.Combine(legacyRoot, "agent.json"), JsonSerializer.Serialize(credentials, new JsonSerializerOptions(JsonSerializerDefaults.Web)));
    var legacyStore = new AgentCredentialStore(legacyRoot, protector);
    Check((await legacyStore.LoadAsync()) == credentials, "credencial legada em JSON puro e lida sem mudar os campos");
    Check((await File.ReadAllTextAsync(Path.Combine(legacyRoot, "agent.json"))).Contains("windows-dpapi", StringComparison.Ordinal), "credencial legada e regravada no envelope compativel protegido");

    await store.SavePendingPairingCodeAsync(" ab12-cd34 ");
    Check(await store.ConsumePendingPairingCodeAsync() == "AB12-CD34", "codigo de pareamento protegido e normalizado");
    Check(await store.ConsumePendingPairingCodeAsync() == string.Empty, "codigo de pareamento e consumido uma unica vez");

    var localStore = new AgentCredentialStore(Path.Combine(tempRoot, "local"), protector);
    var diagnosticsTokenStore = new AgentDiagnosticsTokenStore(Path.Combine(tempRoot, "local"), protector);
    using var diagnosticsTokenEnvelope = JsonDocument.Parse(await File.ReadAllTextAsync(diagnosticsTokenStore.FilePath));
    var protectedDiagnosticsToken = diagnosticsTokenEnvelope.RootElement.GetProperty("payload").GetString()!;
    Check(diagnosticsTokenEnvelope.RootElement.GetProperty("protection").GetString() == "windows-dpapi" &&
        !protectedDiagnosticsToken.Contains(diagnosticsTokenStore.Token, StringComparison.Ordinal) &&
        Encoding.UTF8.GetString(protector.Unprotect(Convert.FromBase64String(protectedDiagnosticsToken))) == diagnosticsTokenStore.Token,
        "token de diagnostico e persistido no envelope DPAPI compativel com as ferramentas Node de suporte");
    using (var unavailableDiagnosticsToken = new AgentDiagnosticsTokenStore(Path.Combine(tempRoot, "diagnostics-profile-unavailable"), new UnavailableDpapiTestProtector()))
        Check(!unavailableDiagnosticsToken.IsAvailable && unavailableDiagnosticsToken.Token.Length == 0,
            "falha de perfil DPAPI desativa somente o diagnostico e nao impede iniciar o runtime");
    var port = GetFreePort();
    await using var server = new AgentLocalServer(port, ["https://filamind.com.br"], localStore,
        () => new AgentLocalStatus(CloudConnected: true, ActivePrintJobs: 2), diagnosticsToken: diagnosticsTokenStore,
        getDiagnostics: () => new { status = "healthy", serial = "BAMBU-SERIAL-1234", accessCode = "LAN-SECRET-1122", password = "printer-password", ip = "192.168.10.27" });
    await server.StartAsync();
    using var http = new HttpClient();
    using var healthRequest = new HttpRequestMessage(HttpMethod.Get, $"http://127.0.0.1:{port}/healthz");
    healthRequest.Headers.Add("Origin", "https://filamind.com.br");
    using var health = await http.SendAsync(healthRequest);
    using var healthJson = JsonDocument.Parse(await health.Content.ReadAsStringAsync());
    Check(health.StatusCode == HttpStatusCode.OK && healthJson.RootElement.GetProperty("app").GetString() == "fila-agent", "healthz identifica a marca Fila Agent e responde ao site permitido");
    Check(healthJson.RootElement.GetProperty("cloudConnected").GetBoolean() && healthJson.RootElement.GetProperty("activePrintJobs").GetInt32() == 2, "healthz informa estado agregado do runtime");
    Check(health.Headers.GetValues("Access-Control-Allow-Origin").Single() == "https://filamind.com.br", "CORS devolve somente a origem permitida");

    using var diagnosticsUnauthorizedRequest = new HttpRequestMessage(HttpMethod.Get, $"http://127.0.0.1:{port}/diagnostics");
    diagnosticsUnauthorizedRequest.Headers.Add("x-fila-agent-diagnostics-token", "invalid-token");
    using var diagnosticsUnauthorized = await http.SendAsync(diagnosticsUnauthorizedRequest);
    Check(diagnosticsUnauthorized.StatusCode == HttpStatusCode.Unauthorized, "diagnostico C# rejeita token local ausente ou invalido");

    using var diagnosticsOriginRequest = new HttpRequestMessage(HttpMethod.Get, $"http://127.0.0.1:{port}/diagnostics");
    diagnosticsOriginRequest.Headers.Add("Origin", "https://filamind.com.br");
    diagnosticsOriginRequest.Headers.Add("x-fila-agent-diagnostics-token", diagnosticsTokenStore.Token);
    using var diagnosticsOrigin = await http.SendAsync(diagnosticsOriginRequest);
    Check(diagnosticsOrigin.StatusCode == HttpStatusCode.Forbidden, "diagnostico C# bloqueia acesso originado em navegador mesmo com token valido");

    using var diagnosticsRequest = new HttpRequestMessage(HttpMethod.Get, $"http://127.0.0.1:{port}/diagnostics");
    diagnosticsRequest.Headers.Add("x-fila-agent-diagnostics-token", diagnosticsTokenStore.Token);
    using var diagnosticsResponse = await http.SendAsync(diagnosticsRequest);
    var diagnosticsBody = await diagnosticsResponse.Content.ReadAsStringAsync();
    using var diagnosticsJson = JsonDocument.Parse(diagnosticsBody);
    Check(diagnosticsResponse.StatusCode == HttpStatusCode.OK && diagnosticsJson.RootElement.GetProperty("agent").GetProperty("version").GetString() == "0.1.38" &&
        diagnosticsJson.RootElement.GetProperty("network").GetProperty("interfaces").ValueKind == JsonValueKind.Array,
        "diagnostico C# autenticado retorna contrato de agente e interfaces locais redigidas");
    Check(!diagnosticsBody.Contains("LAN-SECRET-1122", StringComparison.Ordinal) && !diagnosticsBody.Contains("printer-password", StringComparison.Ordinal) &&
        diagnosticsBody.Contains("***1234", StringComparison.Ordinal) && diagnosticsBody.Contains("192.168.10.x", StringComparison.Ordinal),
        "diagnostico C# remove segredos, mascara serial e reduz endereco IPv4");
    using var legacyDiagnosticsRequest = new HttpRequestMessage(HttpMethod.Get, $"http://127.0.0.1:{port}/diagnostics");
    legacyDiagnosticsRequest.Headers.Add("x-printflow-diagnostics-token", diagnosticsTokenStore.Token);
    using var legacyDiagnosticsResponse = await http.SendAsync(legacyDiagnosticsRequest);
    Check(legacyDiagnosticsResponse.StatusCode == HttpStatusCode.OK, "diagnostico C# preserva o alias PrintFlow somente para suporte legado");

    using var blockedRequest = new HttpRequestMessage(HttpMethod.Get, $"http://127.0.0.1:{port}/healthz");
    blockedRequest.Headers.Add("Origin", "https://evil.example");
    using var blocked = await http.SendAsync(blockedRequest);
    Check(blocked.StatusCode == HttpStatusCode.Forbidden, "healthz bloqueia origem web nao autorizada");

    using var pairRequest = new HttpRequestMessage(HttpMethod.Post, $"http://127.0.0.1:{port}/pair")
    {
        Content = new StringContent("{\"code\":\"zz99-yy88\"}", Encoding.UTF8, "application/json")
    };
    pairRequest.Headers.Add("Origin", "https://filamind.com.br");
    using var pair = await http.SendAsync(pairRequest);
    Check(pair.StatusCode == HttpStatusCode.Accepted, "pareamento local retorna pairing_queued");
    Check(await localStore.ConsumePendingPairingCodeAsync() == "ZZ99-YY88", "pareamento local persiste codigo para o runtime consumir");
    await server.DisposeAsync();
    Check(!File.Exists(diagnosticsTokenStore.FilePath), "token temporario de diagnostico e removido ao encerrar o servidor local");

    var noDiagnosticsPort = GetFreePort();
    await using (var serverWithoutDiagnostics = new AgentLocalServer(noDiagnosticsPort, [], localStore))
    {
        await serverWithoutDiagnostics.StartAsync();
        using var diagnosticsUnavailable = await http.GetAsync($"http://127.0.0.1:{noDiagnosticsPort}/diagnostics");
        Check(diagnosticsUnavailable.StatusCode == HttpStatusCode.ServiceUnavailable, "diagnostico C# retorna 503 quando token nao foi configurado");
    }

    var databasePath = Path.Combine(tempRoot, "agent-operations.sqlite");
    using (var operations = new AgentLocalOperationsStore(databasePath))
    {
        Check(operations.SchemaVersion == AgentLocalOperationsStore.CurrentSchemaVersion, "SQLite novo usa o schema de operacoes atual");
        Check(operations.Begin(new AgentCommand("command-1", "printer_status")).Status == "new", "comando novo e marcado processing uma unica vez");
        Check(operations.Begin(new AgentCommand("command-1", "printer_status")).Status == "processing", "comando em andamento nao pode ser executado novamente");
        operations.RecordResult("command-1", new { success = true, connected = true });
        var completed = operations.Begin(new AgentCommand("command-1", "printer_status"));
        Check(completed.Status == "completed" && completed.Result?.GetProperty("connected").GetBoolean() == true, "resultado concluido e persistido para deduplicacao");
        Check(operations.ListPendingCompletions().Single().CommandId == "command-1", "conclusao permanece na outbox ate confirmacao da API");
        operations.RetryCompletion("command-1", error: "offline");
        Check(operations.ListPendingCompletions().Single().Attempts == 1, "tentativa de outbox fica registrada no SQLite");
        operations.AcknowledgeCompletion("command-1");
        Check(operations.GetPendingCounts().Total == 0, "confirmacao remove conclusao pendente");

        operations.Begin(new AgentCommand("command-event", "printer_status"));
        operations.RecordResult("command-event", new { success = false, status = new { state = "failed" } }, "printer_status");
        var commandEvent = operations.ListPendingEvents().Single();
        Check(commandEvent.EventType == "command.completed" &&
            commandEvent.Payload.GetProperty("commandId").GetString() == "command-event" &&
            commandEvent.Payload.GetProperty("commandType").GetString() == "printer_status" &&
            !commandEvent.Payload.GetProperty("success").GetBoolean() &&
            commandEvent.Payload.GetProperty("status").GetString() == "failed",
            "resultado e evento command.completed sao persistidos juntos com os campos atuais");
        operations.AcknowledgeEvent(commandEvent.Id);
        operations.AcknowledgeCompletion("command-event");

        var eventId = operations.QueueEvent("printer.status", new { state = "idle" });
        var retryAt = DateTimeOffset.UtcNow.AddMinutes(1);
        operations.MarkEventAttempted(eventId, retryAt, "temporarily offline");
        Check(operations.ListPendingEvents(asOf: DateTimeOffset.UtcNow).Count == 0, "outbox respeita proximo horario de retry");
        Check(operations.ListPendingEvents(asOf: retryAt.AddSeconds(1)).Single().Attempts == 1, "evento volta a ficar disponivel apos retry");

        var metricId = operations.QueueProductionMetric("print-job-metric", new { status = "completed", idempotencyKey = "agent-command-metric" });
        var duplicateMetricId = operations.QueueProductionMetric("print-job-metric", new { status = "failed", idempotencyKey = "agent-command-metric" });
        Check(metricId == duplicateMetricId && operations.ListPendingProductionMetrics().Single().Payload.GetProperty("status").GetString() == "failed",
            "outbox de metricas atualiza a mesma chave idempotente sem duplicar linha");
        var metricRetryAt = DateTimeOffset.UtcNow.AddMinutes(1);
        operations.RetryProductionMetric(metricId, metricRetryAt, "temporarily offline");
        Check(operations.ListPendingProductionMetrics(asOf: DateTimeOffset.UtcNow).Count == 0 &&
            operations.ListPendingProductionMetrics(asOf: metricRetryAt.AddSeconds(1)).Single().Attempts == 1,
            "outbox de metricas respeita o horario de retry e preserva tentativas");
        operations.DeadLetterProductionMetric(metricId, "permanent failure");
        Check(operations.GetDeadLetterProductionMetricCount() == 1 &&
            operations.ListDeadLetterProductionMetrics().Single().LastError == "permanent failure",
            "outbox de metricas preserva erros permanentes em dead letter");
        operations.AcknowledgeProductionMetric(metricId);
        Check(operations.GetDeadLetterProductionMetricCount() == 0, "metricas removidas somente apos confirmacao explicita");

        operations.Begin(new AgentCommand("command-interrupted", "start_print"));
        operations.Begin(new AgentCommand("status-interrupted", "printer_status"));
    }
    using (var recovered = new AgentLocalOperationsStore(databasePath))
    {
        Check(recovered.RecoverInterruptedCommands() == 2, "comandos interrompidos no reinicio sao concluidos sem repetir execucao");
        var result = recovered.Begin(new AgentCommand("command-interrupted", "start_print"));
        Check(result.Status == "completed" && result.Result?.GetProperty("success").ValueKind == JsonValueKind.True &&
            result.Result?.GetProperty("code").GetString() == "PRINT_START_UNCONFIRMED" &&
            result.Result?.GetProperty("result").GetProperty("startConfirmation").GetString() == "unconfirmed",
            "recovery da impressao persiste inicio incerto sem repetir execucao");
        var statusResult = recovered.Begin(new AgentCommand("status-interrupted", "printer_status"));
        Check(statusResult.Status == "completed" && statusResult.Result?.GetProperty("code").GetString() == "agent_restarted" &&
            statusResult.Result?.GetProperty("success").ValueKind == JsonValueKind.False,
            "recovery de comandos sem impressao preserva falha agent_restarted");
    }

    var metricOutboxRoot = Path.Combine(tempRoot, "metric-outbox");
    using (var metricStore = new AgentLocalOperationsStore(Path.Combine(metricOutboxRoot, "operations.sqlite")))
    {
        var metricNow = DateTimeOffset.UtcNow;
        var metricResponseStatus = HttpStatusCode.ServiceUnavailable;
        var metricResponseBody = "{\"error\":\"temporarily unavailable\"}";
        var metricApiHandler = new PrinterAdapterHttpHandler(_ => new HttpResponseMessage(metricResponseStatus)
        {
            Content = new StringContent(metricResponseBody, Encoding.UTF8, "application/json")
        });
        using var metricHttp = new HttpClient(metricApiHandler);
        using var metricCloud = new AgentCloudClient(new Uri("https://api.example.test"), metricHttp);
        var metricCredentials = new AgentCredentials { AgentId = "agent-metric", AgentSecret = "secret-metric" };
        var metricOutbox = new ProductionMetricOutboxService(metricCloud, metricStore, maxAttempts: 3,
            random: () => 0.5, utcNow: () => metricNow);
        metricStore.QueueProductionMetric("print job/metric-42", new { status = "completed", commandId = "123456789012345678", idempotencyKey = "agent-metric-complete" });
        Check(await metricOutbox.FlushAsync(metricCredentials) == 0 &&
            metricStore.ListPendingProductionMetrics(asOf: metricNow.AddSeconds(6)).Single().Attempts == 1 &&
            metricStore.ListPendingProductionMetrics(asOf: metricNow.AddSeconds(6)).Single().NextRetryAt is not null,
            "outbox C# agenda retry de metrica quando a API responde 503");
        var metricRequest = metricApiHandler.Requests.Single();
        Check(metricRequest.Method == HttpMethod.Post &&
            metricRequest.Uri.AbsolutePath == "/api/agents/print-jobs/print%20job%2Fmetric-42/metrics" &&
            metricRequest.GetHeader("x-agent-id") == metricCredentials.AgentId &&
            metricRequest.GetHeader("x-agent-secret") == metricCredentials.AgentSecret &&
            metricRequest.Body.Contains("agent-metric-complete", StringComparison.Ordinal) &&
            metricRequest.Body.Contains("\"commandId\":\"123456789012345678\"", StringComparison.Ordinal),
            "API C# de metricas preserva rota codificada, autenticacao e payload atual");
        metricNow = metricNow.AddSeconds(6);
        metricResponseStatus = HttpStatusCode.OK;
        metricResponseBody = "{\"ok\":true}";
        Check(await metricOutbox.FlushAsync(metricCredentials) == 1 && metricStore.ListPendingProductionMetrics().Count == 0,
            "outbox C# entrega metrica apos a API voltar e remove somente apos sucesso");
        Check(metricApiHandler.Requests.Last().Body.Contains("\"commandId\":\"123456789012345678\"", StringComparison.Ordinal),
            "outbox preserva identificador textual do comando no reenvio da metrica");

        metricStore.QueueProductionMetric("print-job-permanent", new { status = "failed", idempotencyKey = "agent-metric-permanent" });
        metricResponseStatus = HttpStatusCode.BadRequest;
        metricResponseBody = "{\"error\":\"invalid request?token=secret-value\"}";
        Check(await metricOutbox.FlushAsync(metricCredentials) == 0 &&
            metricStore.GetDeadLetterProductionMetricCount() == 1 &&
            metricStore.ListDeadLetterProductionMetrics().Single().LastError?.Contains("[REDACTED]", StringComparison.Ordinal) == true &&
            !metricStore.ListDeadLetterProductionMetrics().Single().LastError!.Contains("secret-value", StringComparison.Ordinal),
            "outbox C# arquiva erro 4xx permanente e remove token do diagnostico");
    }

    var eventOutboxRoot = Path.Combine(tempRoot, "event-outbox");
    using (var eventStore = new AgentLocalOperationsStore(Path.Combine(eventOutboxRoot, "operations.sqlite")))
    {
        var eventNow = DateTimeOffset.UtcNow;
        var eventResponseStatus = HttpStatusCode.ServiceUnavailable;
        var eventResponseBody = "{\"error\":\"temporarily unavailable\"}";
        var eventApiHandler = new PrinterAdapterHttpHandler(_ => new HttpResponseMessage(eventResponseStatus)
        {
            Content = new StringContent(eventResponseBody, Encoding.UTF8, "application/json")
        });
        using var eventHttp = new HttpClient(eventApiHandler);
        using var eventCloud = new AgentCloudClient(new Uri("https://api.example.test"), eventHttp);
        var eventCredentials = new AgentCredentials { AgentId = "agent-event", AgentSecret = "secret-event" };
        var eventOutbox = new AgentEventOutboxService(eventCloud, eventStore, maxAttempts: 3,
            random: () => 0.5, utcNow: () => eventNow);
        eventStore.QueueEvent("command.completed", new { commandId = "command-event-42", success = true });
        Check(await eventOutbox.FlushAsync(eventCredentials) == 0 &&
            eventStore.ListPendingEvents(asOf: eventNow.AddSeconds(6)).Single().Attempts == 1,
            "outbox C# agenda retry de evento quando a API responde 503");
        var eventRequest = eventApiHandler.Requests.Single();
        Check(eventRequest.Method == HttpMethod.Post && eventRequest.Uri.AbsolutePath == "/api/agents/sync-events" &&
            eventRequest.GetHeader("x-agent-id") == eventCredentials.AgentId &&
            eventRequest.GetHeader("x-agent-secret") == eventCredentials.AgentSecret &&
            eventRequest.Body.Contains("command-event-42", StringComparison.Ordinal) &&
            eventRequest.Body.Contains("\"id\":\"1\"", StringComparison.Ordinal),
            "API C# de eventos preserva rota, credenciais e envelope compatível com sync-events");
        eventNow = eventNow.AddSeconds(6);
        eventResponseStatus = HttpStatusCode.OK;
        eventResponseBody = "{\"accepted\":1}";
        Check(await eventOutbox.FlushAsync(eventCredentials) == 1 && eventStore.ListPendingEvents().Count == 0,
            "outbox C# remove evento apenas depois da confirmação da API");

        eventStore.QueueEvent("command.completed", new { commandId = "command-event-bad", success = false });
        eventResponseStatus = HttpStatusCode.BadRequest;
        eventResponseBody = "{\"error\":\"invalid request?token=secret-value\"}";
        Check(await eventOutbox.FlushAsync(eventCredentials) == 0 && eventStore.GetDeadLetterEventCount() == 1 &&
            eventStore.ListDeadLetterEvents().Single().LastError?.Contains("[REDACTED]", StringComparison.Ordinal) == true &&
            !eventStore.ListDeadLetterEvents().Single().LastError!.Contains("secret-value", StringComparison.Ordinal),
            "outbox C# arquiva erro 4xx permanente e remove token do diagnostico");
    }

    var legacyDatabasePath = Path.Combine(tempRoot, "legacy-operations.sqlite");
    using (var legacyDatabase = new SqliteConnection(new SqliteConnectionStringBuilder { DataSource = legacyDatabasePath }.ToString()))
    {
        legacyDatabase.Open();
        using var legacyCommand = legacyDatabase.CreateCommand();
        legacyCommand.CommandText = "CREATE TABLE processed_commands(command_id TEXT PRIMARY KEY,command_type TEXT NOT NULL,state TEXT NOT NULL,result_json TEXT,created_at TEXT NOT NULL,completed_at TEXT); INSERT INTO processed_commands VALUES('legacy-command','printer_status','completed','{\"success\":true}','2026-01-01T00:00:00.000Z','2026-01-01T00:00:00.000Z'); PRAGMA user_version=1;";
        legacyCommand.ExecuteNonQuery();
    }
    using (var migrated = new AgentLocalOperationsStore(legacyDatabasePath))
    {
        var legacyCommand = migrated.Begin(new AgentCommand("legacy-command", "printer_status"));
        Check(migrated.SchemaVersion == AgentLocalOperationsStore.CurrentSchemaVersion && legacyCommand.Status == "completed" && legacyCommand.Result?.GetProperty("success").GetBoolean() == true, "migracao do banco legado preserva comando e resultado");
    }

    var v8MonitorPath = Path.Combine(tempRoot, "v8-monitor.sqlite");
    using (var v8Database = new SqliteConnection(new SqliteConnectionStringBuilder { DataSource = v8MonitorPath }.ToString()))
    {
        v8Database.Open();
        using var seed = v8Database.CreateCommand();
        seed.CommandText = "CREATE TABLE production_job_monitors(print_job_id TEXT PRIMARY KEY,command_id TEXT NOT NULL,printer_json TEXT NOT NULL,started_at TEXT NOT NULL,created_at TEXT NOT NULL); INSERT INTO production_job_monitors VALUES('legacy-moon','legacy-command',$printer,'2026-01-01T00:00:00Z','2026-01-01T00:00:00Z'); PRAGMA user_version=8;";
        seed.Parameters.AddWithValue("$printer", JsonSerializer.Serialize(new AgentPrinterDescriptor("moonraker", "network", Ip: "192.168.2.71")));
        seed.ExecuteNonQuery();
    }
    using (var migrated = new AgentLocalOperationsStore(v8MonitorPath))
    {
        var legacyMonitor = migrated.ListPendingProductionJobMonitors().Single();
        Check(migrated.SchemaVersion == AgentLocalOperationsStore.CurrentSchemaVersion && legacyMonitor.PrintJobId == "legacy-moon" && legacyMonitor.MoonrakerFileName is null &&
            legacyMonitor.MoonrakerHistoryJobId is null && legacyMonitor.OctoPrintFileName is null,
            "migracao SQLite v8 preserva monitor legado sem inventar identidade de arquivo");
    }

    var v9MonitorPath = Path.Combine(tempRoot, "v9-monitor.sqlite");
    using (var v9Database = new SqliteConnection(new SqliteConnectionStringBuilder { DataSource = v9MonitorPath }.ToString()))
    {
        v9Database.Open();
        using var seed = v9Database.CreateCommand();
        seed.CommandText = "CREATE TABLE production_job_monitors(print_job_id TEXT PRIMARY KEY,command_id TEXT NOT NULL,printer_json TEXT NOT NULL,started_at TEXT NOT NULL,created_at TEXT NOT NULL,moonraker_file_name TEXT,moonraker_history_job_id TEXT); INSERT INTO production_job_monitors VALUES('legacy-moon-v9','legacy-command',$printer,'2026-01-01T00:00:00Z','2026-01-01T00:00:00Z','attempt.gcode','history-42'); PRAGMA user_version=9;";
        seed.Parameters.AddWithValue("$printer", JsonSerializer.Serialize(new AgentPrinterDescriptor("moonraker", "network", Ip: "192.168.2.73")));
        seed.ExecuteNonQuery();
    }
    using (var migrated = new AgentLocalOperationsStore(v9MonitorPath))
    {
        var legacyMonitor = migrated.ListPendingProductionJobMonitors().Single();
        Check(migrated.SchemaVersion == AgentLocalOperationsStore.CurrentSchemaVersion && legacyMonitor.MoonrakerFileName == "attempt.gcode" &&
            legacyMonitor.MoonrakerHistoryJobId == "history-42" && legacyMonitor.OctoPrintFileName is null,
            "migracao SQLite v9 preserva monitor Moonraker e adiciona identidade OctoPrint vazia");
    }

    var octoMonitorPath = Path.Combine(tempRoot, "octoprint-monitor.sqlite");
    using (var octoStore = new AgentLocalOperationsStore(octoMonitorPath))
        octoStore.QueueProductionJobMonitor(new AgentProductionJobMonitor("octo-persisted", "octo-command",
            new AgentPrinterDescriptor("octoprint", "network", Ip: "192.168.2.72"), DateTimeOffset.UtcNow,
            OctoPrintFileName: "pf-attempt.gcode"));
    using (var reopenedOctoStore = new AgentLocalOperationsStore(octoMonitorPath))
        Check(reopenedOctoStore.ListPendingProductionJobMonitors().Single().OctoPrintFileName == "pf-attempt.gcode",
            "SQLite persiste identidade OctoPrint para retomar monitor apos reinicio");

    var executablePath = Path.Combine(tempRoot, "OrcaSlicer", "orca-slicer.exe");
    Directory.CreateDirectory(Path.GetDirectoryName(executablePath)!);
    await File.WriteAllTextAsync(executablePath, "mock executable");
    var storeProgramFiles = Path.Combine(tempRoot, "store-program-files");
    var bundledOrcaBase = Path.Combine(tempRoot, "installed", "host");
    var bundledOrcaExecutable = Path.Combine(tempRoot, "installed", "dependencies", "OrcaSlicer", "orca-slicer.exe");
    Directory.CreateDirectory(Path.GetDirectoryName(bundledOrcaExecutable)!);
    await File.WriteAllTextAsync(bundledOrcaExecutable, "pinned standalone Orca build");
    Check(OrcaSlicerService.ResolveBundledExecutable(bundledOrcaBase) == bundledOrcaExecutable, "resolver seleciona o Orca standalone fixado ao lado do Agent");
    var expectedStoreExe = Path.Combine(storeProgramFiles, "WindowsApps", "OrcaSlicer.OrcaSlicer_2.4.3.0_x64__3qd7h69xpne0g", "orca-slicer.exe");
    var newerStoreExe = Path.Combine(storeProgramFiles, "WindowsApps", "OrcaSlicer.OrcaSlicer_2.5.0.0_x64__3qd7h69xpne0g", "orca-slicer.exe");
    Directory.CreateDirectory(Path.GetDirectoryName(expectedStoreExe)!);
    Directory.CreateDirectory(Path.GetDirectoryName(newerStoreExe)!);
    await File.WriteAllTextAsync(expectedStoreExe, "validated Store build");
    await File.WriteAllTextAsync(newerStoreExe, "not yet validated Store build");
    Check(OrcaSlicerService.ResolveConfiguredExecutable(new Dictionary<string, string?> { ["FILA_AGENT_ORCA_SLICER_PATH"] = expectedStoreExe }, storeProgramFiles, bundledOrcaBase) == bundledOrcaExecutable, "resolver ignora caminho direto WindowsApps e usa o Orca standalone empacotado");
    Check(OrcaSlicerService.ResolveConfiguredExecutable(new Dictionary<string, string?>(), storeProgramFiles) == string.Empty, "resolver nao executa diretamente nenhum pacote Orca dentro de WindowsApps");
    Check(OrcaSlicerService.FindUnvalidatedStorePackageVersion(storeProgramFiles) == "2.5.0.0", "detector identifica pacote Store Orca novo sem aprova-lo para slicing");
    Check(OrcaSlicerService.FindUnvalidatedStorePackageVersion([
        "OrcaSlicer.OrcaSlicer_2.4.3.0_x64__3qd7h69xpne0g",
        "OrcaSlicer.OrcaSlicer_2.5.0.0_x64__3qd7h69xpne0g",
        "Example.App_9.9.9.9_x64__0000000000000"
    ]) == "2.5.0.0", "consulta de pacotes registrados seleciona somente a familia Orca e reporta o pacote novo");
    var currentUserOrcaVersion = OrcaSlicerService.FindUnvalidatedStorePackageVersion();
    Check(currentUserOrcaVersion is null || Version.TryParse(currentUserOrcaVersion, out _), "consulta Win32 da Store para o usuario atual retorna versao valida ou ausencia");
    var desktopStoreRoot = Path.Combine(tempRoot, "desktop-store", "OrcaSlicer");
    Directory.CreateDirectory(Path.Combine(desktopStoreRoot, "resources", "profiles", "BBL"));
    await File.WriteAllTextAsync(Path.Combine(desktopStoreRoot, "orca-slicer.exe"), "validated Store launcher");
    await File.WriteAllTextAsync(Path.Combine(desktopStoreRoot, "OrcaSlicer.dll"), "validated Store engine");
    Check(OrcaSlicerService.ResolveRegisteredDesktopExecutable(desktopStoreRoot, "2.4.2") == Path.Combine(desktopStoreRoot, "orca-slicer.exe"), "resolver aceita instalação Store registrada no Program Files com engine 2.4.2");
    Check(OrcaSlicerService.ResolveRegisteredDesktopExecutable(desktopStoreRoot, "2.4.3") == string.Empty, "resolver rejeita engine Orca ainda sem validação");
    var newerOnlyProgramFiles = Path.Combine(tempRoot, "newer-only-program-files");
    var newerOnlyExe = Path.Combine(newerOnlyProgramFiles, "WindowsApps", "OrcaSlicer.OrcaSlicer_2.5.0.0_x64__3qd7h69xpne0g", "orca-slicer.exe");
    Directory.CreateDirectory(Path.GetDirectoryName(newerOnlyExe)!);
    await File.WriteAllTextAsync(newerOnlyExe, "not yet validated Store build");
    Check(OrcaSlicerService.ResolveConfiguredExecutable(new Dictionary<string, string?>(), newerOnlyProgramFiles) == string.Empty, "resolver nao seleciona Orca Store quando nao ha copia standalone empacotada");
    Check(OrcaSlicerService.FindUnvalidatedStorePackageVersion(newerOnlyProgramFiles) == "2.5.0.0", "detector reporta versao Store nao validada quando nao ha fallback conhecido");
    var configuredOrca = Path.Combine(tempRoot, "configured-orca.exe");
    Check(OrcaSlicerService.ResolveConfiguredExecutable(new Dictionary<string, string?> { ["FILA_AGENT_ORCA_SLICER_PATH"] = configuredOrca }, storeProgramFiles) == configuredOrca, "caminho Orca FILA_AGENT configurado tem precedencia sobre a versao Store");
    var officialProfile = OrcaSlicerService.ResolveOfficialProfile("Bambu Lab", "P1S", executablePath);
    Check(officialProfile.Id == "bambu-p1s-pla-basic" && officialProfile.Version == "2.4.2", "resolve perfil oficial e versao do motor OrcaSlicer para P1S");
    Check(Path.GetFileName(officialProfile.SettingsPaths[0]) == "Bambu Lab P1S 0.4 nozzle.json", "perfil oficial seleciona arquivo de maquina correto");
    var officialA1MiniProfile = OrcaSlicerService.ResolveOfficialProfile("Bambu Lab", "Bambu Lab A1-mini", executablePath);
    Check(officialA1MiniProfile.Id == "bambu-a1-mini-pla-basic" && Path.GetFileName(officialA1MiniProfile.SettingsPaths[0]) == "Bambu Lab A1 mini 0.4 nozzle.json",
        "normaliza fabricante duplicado e A1-mini para o perfil oficial A1 mini");
    var officialP1S06Profile = OrcaSlicerService.ResolveOfficialProfile("Bambu Lab", "P1S", executablePath, nozzle: "0.6");
    Check(officialP1S06Profile.Id == "bambu-p1s-pla-basic-nozzle-0.6mm" &&
        Path.GetFileName(officialP1S06Profile.SettingsPaths[0]) == "Bambu Lab P1S 0.6 nozzle.json",
        "resolver escolhe variante de maquina Orca pelo bico informado");
    var unsupportedModelRejected = false;
    try { OrcaSlicerService.ResolveOfficialProfile("Bambu Lab", "H2D", executablePath); }
    catch (InvalidOperationException) { unsupportedModelRejected = true; }
    Check(unsupportedModelRejected, "nao aplica perfil generico a modelo Orca nao cadastrado");

    var inputPath = Path.Combine(tempRoot, "model.3mf");
    await File.WriteAllTextAsync(inputPath, "fake 3mf input");
    foreach (var path in officialProfile.SettingsPaths.Concat(officialProfile.FilamentPaths))
    {
        Directory.CreateDirectory(Path.GetDirectoryName(path)!);
        var category = Path.GetFileName(Path.GetDirectoryName(path));
        var presetName = Path.GetFileNameWithoutExtension(path);
        var preset = category == "machine"
            ? (object)new { type = category, name = presetName, nozzle_diameter = new[] { "0.4" }, printer_variant = "0.4" }
            : new { type = category, name = presetName };
        await File.WriteAllTextAsync(path, JsonSerializer.Serialize(preset));
    }
    var p1s06Machine = Path.Combine(Path.GetDirectoryName(executablePath)!, "resources", "profiles", "BBL", "machine", "Bambu Lab P1S 0.6 nozzle.json");
    var p1s06Process = Path.Combine(Path.GetDirectoryName(executablePath)!, "resources", "profiles", "BBL", "process", "0.30mm Standard @BBL P1S 0.6 nozzle.json");
    var p1s06Filament = Path.Combine(Path.GetDirectoryName(executablePath)!, "resources", "profiles", "BBL", "filament", "Bambu PLA Basic @BBL P1S.json");
    await File.WriteAllTextAsync(p1s06Machine, """
        {"type":"machine","name":"Bambu Lab P1S 0.6 nozzle","nozzle_diameter":["0.6"],"printer_variant":"0.6",
         "default_print_profile":"0.30mm Standard @BBL P1S 0.6 nozzle","default_filament_profile":["Bambu PLA Basic @BBL P1S"]}
        """);
    await File.WriteAllTextAsync(p1s06Process, """
        {"type":"process","name":"0.30mm Standard @BBL P1S 0.6 nozzle","layer_height":"0.3"}
        """);
    await File.WriteAllTextAsync(p1s06Filament, """
        {"type":"filament","name":"Bambu PLA Basic @BBL P1S","filament_flow_ratio":["0.98"]}
        """);
    var outputPath = Path.Combine(tempRoot, "slice", "print-job.gcode");
    var orcaRunner = new FakeOrcaProcessRunner(writeOutput: true);
    var orca = new OrcaSlicerService(orcaRunner);
    var orcaArgs = OrcaSlicerService.BuildArguments(inputPath, outputPath, officialProfile);
    Check(orcaArgs.Contains("--slice") && orcaArgs.Contains("--load-settings") && orcaArgs.Contains("--load-filaments") && orcaArgs.Contains("--outputdir"), "argumentos Orca mantem o contrato CLI sem shell");
    Check(orcaArgs[Array.IndexOf(orcaArgs.ToArray(), "--slice") + 1] == "0", "Orca sem placa explicita solicita todas e exige saida nao ambigua");
    var geometryRecipe = new OrcaPrintRecipe(0.16543, 20, null, null, false, 100, 0.4, "PLA");
    var plateArgs = OrcaSlicerService.BuildArguments(inputPath, outputPath, officialProfile, recipe: geometryRecipe with { PlateIndex = 2 });
    Check(plateArgs[Array.IndexOf(plateArgs.ToArray(), "--slice") + 1] == "2", "Orca encaminha placa explicita 1-based sem alterar a selecao");
    var invalidPlateRejected = false;
    try { _ = OrcaSlicerService.BuildArguments(inputPath, outputPath, officialProfile, recipe: geometryRecipe with { PlateIndex = 0 }); }
    catch (InvalidDataException) { invalidPlateRejected = true; }
    Check(invalidPlateRejected, "Orca bloqueia placa zero explicita em vez de fatias todas por engano");
    var recipeArgs = OrcaSlicerService.BuildArguments(inputPath, outputPath, officialProfile, recipe: geometryRecipe);
    var bedTemperatureOptions = new[] { "--cool-plate-temp", "--textured-cool-plate-temp", "--eng-plate-temp", "--hot-plate-temp", "--textured-plate-temp", "--supertack-plate-temp" };
    var temperatureArgs = OrcaSlicerService.BuildArguments(inputPath, outputPath, officialProfile,
        recipe: geometryRecipe with { NozzleTemperature = 215, BedTemperature = 65 });
    Check(new[] { "--nozzle-temperature", "--nozzle-temperature-initial-layer" }.All(option =>
        temperatureArgs.Contains(option) && temperatureArgs[Array.IndexOf(temperatureArgs.ToArray(), option) + 1] == "215") &&
        bedTemperatureOptions.SelectMany(option => new[] { option, option + "-initial-layer" }).All(option =>
            temperatureArgs.Contains(option) && temperatureArgs[Array.IndexOf(temperatureArgs.ToArray(), option) + 1] == "65"),
        "Orca CLI aplica temperaturas da receita na primeira e demais camadas em todos os tipos de mesa");
    Check(!recipeArgs.Any(argument => argument.StartsWith("--nozzle-temperature", StringComparison.Ordinal) || argument.Contains("-plate-temp", StringComparison.Ordinal)),
        "Orca CLI preserva temperaturas dos presets quando receita nao declara temperaturas");
    var zeroTemperatureArgs = OrcaSlicerService.BuildArguments(inputPath, outputPath, officialProfile,
        recipe: geometryRecipe with { NozzleTemperature = 0, BedTemperature = 0 });
    Check(zeroTemperatureArgs.Contains("--nozzle-temperature") && zeroTemperatureArgs[Array.IndexOf(zeroTemperatureArgs.ToArray(), "--nozzle-temperature") + 1] == "0" &&
        bedTemperatureOptions.All(option => zeroTemperatureArgs.Contains(option) && zeroTemperatureArgs[Array.IndexOf(zeroTemperatureArgs.ToArray(), option) + 1] == "0"),
        "Orca CLI preserva zero explicito de temperatura sem confundir com campo ausente");
    foreach (var invalidTemperature in new[] { double.NaN, double.PositiveInfinity, double.NegativeInfinity, -1, 65.5, 1501 })
    {
        var invalidTemperatureRejected = false;
        try { _ = OrcaSlicerService.BuildArguments(inputPath, outputPath, officialProfile, recipe: geometryRecipe with { NozzleTemperature = invalidTemperature }); }
        catch (InvalidDataException) { invalidTemperatureRejected = true; }
        Check(invalidTemperatureRejected, "Orca CLI rejeita temperatura de bico nao inteira, nao finita ou fora do dominio Orca");
    }
    foreach (var invalidTemperature in new[] { double.NaN, double.PositiveInfinity, double.NegativeInfinity, -1, 60.5, 121 })
    {
        var invalidTemperatureRejected = false;
        try { _ = OrcaSlicerService.BuildArguments(inputPath, outputPath, officialProfile, recipe: geometryRecipe with { BedTemperature = invalidTemperature }); }
        catch (InvalidDataException) { invalidTemperatureRejected = true; }
        Check(invalidTemperatureRejected, "Orca CLI rejeita temperatura de mesa fora da intersecao inteira dos seis tipos de mesa");
    }
    var upperTemperatureArgs = OrcaSlicerService.BuildArguments(inputPath, outputPath, officialProfile,
        recipe: geometryRecipe with { NozzleTemperature = 1500, BedTemperature = 120 });
    Check(upperTemperatureArgs.Contains("1500") && upperTemperatureArgs.Contains("120"), "Orca CLI aceita extremos do dominio de configuracao sem afirmar limites fisicos");
    Check(recipeArgs.Contains("--layer-height") && recipeArgs[Array.IndexOf(recipeArgs.ToArray(), "--layer-height") + 1] == "0.16543" &&
        recipeArgs.Contains("--sparse-infill-density") && recipeArgs[Array.IndexOf(recipeArgs.ToArray(), "--sparse-infill-density") + 1] == "20" &&
        recipeArgs.Contains("--enable-support=0"),
        "Orca CLI aplica camada, infill e suporte explicitos da receita em 3MF geometrico");
    var explicitZeroAndSupportArgs = OrcaSlicerService.BuildArguments(inputPath, outputPath, officialProfile,
        recipe: geometryRecipe with { LayerHeightMm = null, InfillPercent = 0, Support = true });
    Check(explicitZeroAndSupportArgs.Contains("--sparse-infill-density") &&
        explicitZeroAndSupportArgs[Array.IndexOf(explicitZeroAndSupportArgs.ToArray(), "--sparse-infill-density") + 1] == "0" &&
        explicitZeroAndSupportArgs.Contains("--enable-support=1") && !explicitZeroAndSupportArgs.Contains("--layer-height"),
        "Orca CLI preserva infill zero, suporte ligado e campos de receita ausentes");
    var unsafeScaleBlocked = false;
    try { _ = OrcaSlicerService.BuildArguments(inputPath, outputPath, officialProfile, recipe: geometryRecipe with { ScalePercent = 125 }); }
    catch (InvalidDataException error) when (error.Message.Contains("validacao do volume", StringComparison.Ordinal)) { unsafeScaleBlocked = true; }
    Check(unsafeScaleBlocked, "Orca bloqueia escala nao neutra ate validar o volume transformado na impressora");
    var bambuOrcaArgs = OrcaSlicerService.BuildArguments(inputPath, Path.Combine(tempRoot, "bambu.gcode.3mf"), officialProfile, exportGcode3mf: true);
    Check(bambuOrcaArgs.Contains("--export-3mf") && bambuOrcaArgs.Contains("bambu.gcode.3mf") && bambuOrcaArgs.Contains("--min-save") &&
        bambuOrcaArgs[Array.IndexOf(bambuOrcaArgs.ToArray(), "--outputdir") + 1] == Path.GetFullPath(tempRoot),
        "Orca CLI exporta pacote gcode.3mf minimo no diretorio temporario para Bambu");
    var artifact = await orca.SliceAsync(executablePath, inputPath, outputPath, officialProfile);
    Check(orcaRunner.LastUseShellExecute == false && artifact.Format == "gcode", "processo Orca e iniciado sem shell e retorna G-code");
    Check(File.Exists(outputPath) && artifact.SizeBytes == new FileInfo(outputPath).Length && artifact.Sha256.Length == 64, "G-code novo e normalizado ao destino com SHA-256 calculado");
    Check(artifact.Profile.Id == "bambu-p1s-pla-basic" && artifact.Stdout == "slice complete", "resultado preserva perfil e diagnostico do Orca");

    foreach (var packageOutput in new[] { false, true })
    {
        var unsupportedOutput = Path.Combine(tempRoot, packageOutput ? "slice-unsupported-package" : "slice-unsupported-plain",
            packageOutput ? "unsupported.gcode.3mf" : "unsupported.gcode");
        var unsupportedRunner = new FakeOrcaProcessRunner(writeOutput: true, engineVersion: "2.5.0");
        var unsupportedRejected = false;
        try
        {
            await new OrcaSlicerService(unsupportedRunner).SliceAsync(executablePath, inputPath, unsupportedOutput,
                officialProfile, exportGcode3mf: packageOutput);
        }
        catch (InvalidDataException error) when (error.Message.Contains("exige o motor validado 2.4.2", StringComparison.Ordinal))
        {
            unsupportedRejected = true;
        }
        Check(unsupportedRejected && unsupportedRunner.InvocationCount == 1,
            packageOutput
                ? "Orca C# rejeita motor novo dentro do pacote gcode.3mf antes do upload"
                : "Orca C# rejeita motor novo em G-code simples antes do upload");
    }

    var multiPlateOutput = Path.Combine(tempRoot, "slice-multiple-plates", "multiple.gcode.3mf");
    var multiplePlateRunner = new FakeOrcaProcessRunner(writeOutput: true, multiplePlates: true);
    var multiplePlateRejected = false;
    try
    {
        await new OrcaSlicerService(multiplePlateRunner).SliceAsync(executablePath, inputPath, multiPlateOutput,
            officialProfile, exportGcode3mf: true);
    }
    catch (InvalidDataException error) when (error.Message.Contains("múltiplas placas", StringComparison.OrdinalIgnoreCase))
    {
        multiplePlateRejected = true;
    }
    Check(multiplePlateRejected && multiplePlateRunner.InvocationCount == 1,
        "Orca C# bloqueia artefato com varias placas antes de enviar metricas ambiguas");

    var nonFirstPlateRunner = new FakeOrcaProcessRunner(writeOutput: true, plateEntryName: "Metadata/plate_2.gcode");
    var nonFirstArtifact = await new OrcaSlicerService(nonFirstPlateRunner).SliceAsync(executablePath, inputPath,
        Path.Combine(tempRoot, "slice-non-first-plate", "plate-2.gcode.3mf"), officialProfile, exportGcode3mf: true);
    Check(nonFirstArtifact.PlateIndex == 2 && nonFirstPlateRunner.InvocationCount == 1,
        "Orca C# infere placa 2 quando ela e a unica entrada disponivel");
    var explicitPlateRunner = new FakeOrcaProcessRunner(writeOutput: true, multiplePlates: true);
    var explicitPlateArtifact = await new OrcaSlicerService(explicitPlateRunner).SliceAsync(executablePath, inputPath,
        Path.Combine(tempRoot, "slice-explicit-plate", "selected.gcode.3mf"), officialProfile, exportGcode3mf: true,
        recipe: geometryRecipe with { PlateIndex = 2 });
    var selectedMetrics = await OrcaGcodeMetricsReader.ReadAsync(explicitPlateArtifact.OutputPath, plateIndex: explicitPlateArtifact.PlateIndex);
    Check(explicitPlateArtifact.PlateIndex == 2 && selectedMetrics.EstimatedPrintSeconds == 120 && selectedMetrics.EstimatedFilamentGrams == 9.5,
        "Orca seleciona placa 2 explicita e le metricas dessa entrada em vez da primeira");
    var missingPlateRejected = false;
    try
    {
        await new OrcaSlicerService(new FakeOrcaProcessRunner(writeOutput: true)).SliceAsync(executablePath, inputPath,
            Path.Combine(tempRoot, "slice-missing-plate", "missing.gcode.3mf"), officialProfile, exportGcode3mf: true,
            recipe: geometryRecipe with { PlateIndex = 2 });
    }
    catch (InvalidDataException error) when (error.Message.Contains("placa 2 selecionada", StringComparison.Ordinal)) { missingPlateRejected = true; }
    Check(missingPlateRejected, "Orca bloqueia placa selecionada ausente mesmo com outra entrada valida");
    var wrongSelectedEngineRejected = false;
    try
    {
        await new OrcaSlicerService(new FakeOrcaProcessRunner(writeOutput: true, multiplePlates: true, secondEngineVersion: "2.5.0"))
            .SliceAsync(executablePath, inputPath, Path.Combine(tempRoot, "slice-selected-engine", "selected.gcode.3mf"), officialProfile,
                exportGcode3mf: true, recipe: geometryRecipe with { PlateIndex = 2 });
    }
    catch (InvalidDataException error) when (error.Message.Contains("exige o motor validado", StringComparison.Ordinal)) { wrongSelectedEngineRejected = true; }
    Check(wrongSelectedEngineRejected, "Orca valida motor da placa selecionada mesmo quando placa 1 tem motor permitido");
    var ambiguousMetricsRejected = false;
    try { await OrcaGcodeMetricsReader.ReadAsync(explicitPlateArtifact.OutputPath); }
    catch (InvalidDataException error) when (error.Message.Contains("múltiplas placas", StringComparison.Ordinal)) { ambiguousMetricsRejected = true; }
    Check(ambiguousMetricsRejected, "leitor de metricas tambem exige escolha em pacote com varias placas");
    var multiplePlainRejected = false;
    try
    {
        await new OrcaSlicerService(new FakeOrcaProcessRunner(writeOutput: true, multiplePlates: true)).SliceAsync(executablePath, inputPath,
            Path.Combine(tempRoot, "slice-multiple-plain", "multiple.gcode"), officialProfile);
    }
    catch (InvalidDataException error) when (error.Message.Contains("múltiplas placas", StringComparison.Ordinal)) { multiplePlainRejected = true; }
    Check(multiplePlainRejected, "Orca nao atribui placa 1 legada quando processo gera varios G-codes simples");
    var explicitPlainArtifact = await new OrcaSlicerService(new FakeOrcaProcessRunner(writeOutput: true)).SliceAsync(executablePath, inputPath,
        Path.Combine(tempRoot, "slice-explicit-plain", "selected.gcode"), officialProfile, recipe: geometryRecipe with { PlateIndex = 2 });
    Check(explicitPlainArtifact.PlateIndex == 2, "G-code simples preserva placa explicita selecionada no CLI");

    var binaryStlPath = Path.Combine(tempRoot, "model-binary.stl");
    var binaryStl = new byte[134];
    BinaryPrimitives.WriteUInt32LittleEndian(binaryStl.AsSpan(80, 4), 1);
    var binaryCoordinates = new[] { 0f, 0f, 0f, 10f, 0f, 0f, 0f, 20f, 0f };
    for (var index = 0; index < binaryCoordinates.Length; index++)
        BinaryPrimitives.WriteSingleLittleEndian(binaryStl.AsSpan(96 + index * 4, 4), binaryCoordinates[index]);
    await File.WriteAllBytesAsync(binaryStlPath, binaryStl);
    var binaryAnalysis = await OrcaModelAnalyzer.AnalyzeAsync(binaryStlPath);
    Check(binaryAnalysis.Format == "stl" && binaryAnalysis.Encoding == "binary" && binaryAnalysis.TriangleCount == 1 && binaryAnalysis.Bounds.Size.SequenceEqual([10d, 20d, 0d]), "analise C# calcula triangulos e limites de STL binario");

    var asciiStlPath = Path.Combine(tempRoot, "model-ascii.stl");
    await File.WriteAllTextAsync(asciiStlPath, "solid fixture\nfacet normal 0 0 1\nouter loop\nvertex -1.5 0 0\nvertex 2 0 0\nvertex -1.5 3.25 0\nendloop\nendfacet\nendsolid fixture\n");
    var asciiAnalysis = await OrcaModelAnalyzer.AnalyzeAsync(asciiStlPath);
    Check(asciiAnalysis.Encoding == "ascii" && asciiAnalysis.TriangleCount == 1 && asciiAnalysis.Bounds.Min.SequenceEqual([-1.5d, 0d, 0d]) && asciiAnalysis.Bounds.Size.SequenceEqual([3.5d, 3.25d, 0d]), "analise C# calcula limites de STL ASCII com coordenadas negativas e decimais");

    var threeMfPath = Path.Combine(tempRoot, "model-valid.3mf");
    await using (var threeMfFile = File.Create(threeMfPath))
    using (var threeMf = new ZipArchive(threeMfFile, ZipArchiveMode.Create))
    {
        var contentTypes = threeMf.CreateEntry("[Content_Types].xml");
        await using (var entry = contentTypes.Open())
            await entry.WriteAsync(Encoding.UTF8.GetBytes("<Types xmlns=\"http://schemas.openxmlformats.org/package/2006/content-types\"/>"));
        var modelEntry = threeMf.CreateEntry("3D/3dmodel.model");
        await using (var entry = modelEntry.Open())
            await entry.WriteAsync(Encoding.UTF8.GetBytes("<model xmlns=\"http://schemas.microsoft.com/3dmanufacturing/core/2015/02\"><resources><object id=\"1\" type=\"model\"><mesh><vertices><vertex x=\"0\" y=\"0\" z=\"0\"/><vertex x=\"4\" y=\"0\" z=\"0\"/><vertex x=\"0\" y=\"6\" z=\"0\"/></vertices><triangles><triangle v1=\"0\" v2=\"1\" v3=\"2\"/></triangles></mesh></object></resources></model>"));
    }
    var threeMfAnalysis = await OrcaModelAnalyzer.AnalyzeAsync(threeMfPath);
    Check(threeMfAnalysis.Format == "3mf" && threeMfAnalysis.Encoding == "zip" && threeMfAnalysis.Entries == 2 && threeMfAnalysis.TriangleCount == 1 && threeMfAnalysis.Bounds.Size.SequenceEqual([4d, 6d, 0d]), "analise C# abre o pacote 3MF e extrai geometria e quantidade de entradas");

    var configuredThreeMfPath = Path.Combine(tempRoot, "model-configured.3mf");
    await using (var configuredFile = File.Create(configuredThreeMfPath))
    using (var configuredArchive = new ZipArchive(configuredFile, ZipArchiveMode.Create))
    {
        var projectSettings = configuredArchive.CreateEntry("Metadata/project_settings.config");
        await using (var entry = projectSettings.Open())
            await entry.WriteAsync(Encoding.UTF8.GetBytes("{\"printer_model\":\"Bambu Lab A1 mini\",\"layer_height\":0.2,\"sparse_infill_density\":\"15%\",\"enable_support\":\"0\",\"nozzle_temperature\":[205],\"nozzle_temperature_initial_layer\":[205],\"curr_bed_type\":\"Textured PEI Plate\",\"textured_plate_temp\":[60],\"textured_plate_temp_initial_layer\":[60],\"nozzle_diameter\":[0.4],\"filament_type\":[\"PLA Basic\"]}"));
        var modelSettings = configuredArchive.CreateEntry("Metadata/model_settings.config");
        await using (var entry = modelSettings.Open())
            await entry.WriteAsync(Encoding.UTF8.GetBytes("<config><object id=\"1\"><metadata key=\"layer_height\" value=\"0.2\"/></object><part id=\"1\"><metadata key=\"sparse_infill_density\" value=\"15%\"/></part><plate><metadata key=\"bed_type\" value=\"Textured PEI Plate\"/></plate></config>"));
        var layerRanges = configuredArchive.CreateEntry("Metadata/layer_config_ranges.xml");
        await using (var entry = layerRanges.Open())
            await entry.WriteAsync(Encoding.UTF8.GetBytes("<objects><object id=\"1\"><range min_z=\"0\" max_z=\"1\"><option opt_key=\"layer_height\">0.2</option></range></object></objects>"));
        var configuredModel = configuredArchive.CreateEntry("3D/3dmodel.model");
        await using (var entry = configuredModel.Open())
            await entry.WriteAsync(Encoding.UTF8.GetBytes("<model xmlns=\"http://schemas.microsoft.com/3dmanufacturing/core/2015/02\"><resources><object id=\"1\" type=\"model\"><mesh><vertices><vertex x=\"0\" y=\"0\" z=\"0\"/><vertex x=\"4\" y=\"0\" z=\"0\"/><vertex x=\"0\" y=\"6\" z=\"0\"/></vertices><triangles><triangle v1=\"0\" v2=\"1\" v3=\"2\"/></triangles></mesh></object></resources></model>"));
        var configuredContentTypes = configuredArchive.CreateEntry("[Content_Types].xml");
        await using (var entry = configuredContentTypes.Open())
            await entry.WriteAsync(Encoding.UTF8.GetBytes("<Types xmlns=\"http://schemas.openxmlformats.org/package/2006/content-types\"/>"));
    }
    var matchingProductRecipe = new OrcaPrintRecipe(0.2, 15, 205, 60, false, 100, 0.4, "PLA");
    Check(Orca3mfRecipeConflictChecker.HasProjectConfiguration(configuredThreeMfPath) && !Orca3mfRecipeConflictChecker.HasProjectConfiguration(threeMfPath),
        "preflight identifica projetos com configuracao embutida sem confundir 3MF geometrico simples");
    var presetMarkers = new[] { "Metadata/print_setting_global.config", "Metadata/process_settings_global.config",
        "Metadata/filament_settings_global.config", "Metadata/machine_settings_global.config", "Metadata/custom_gcode_per_layer.xml" };
    var presetMarkersDetected = true;
    foreach (var (marker, index) in presetMarkers.Select((marker, index) => (marker, index)))
    {
        var presetOnlyPath = Path.Combine(tempRoot, $"model-preset-only-{index}.3mf");
        await using (var presetOnlyFile = File.Create(presetOnlyPath))
        using (var presetOnlyArchive = new ZipArchive(presetOnlyFile, ZipArchiveMode.Create))
        {
            var presetMetadata = presetOnlyArchive.CreateEntry(marker);
            await using var entry = presetMetadata.Open();
            await entry.WriteAsync(Encoding.UTF8.GetBytes("{}"));
        }
        presetMarkersDetected &= Orca3mfRecipeConflictChecker.HasProjectConfiguration(presetOnlyPath);
    }
    Check(presetMarkersDetected, "preflight bloqueia todos os marcadores de preset Orca reconhecidos mesmo sem configuracoes globais");
    Check(Orca3mfRecipeConflictChecker.FindConflicts(configuredThreeMfPath, matchingProductRecipe).Count == 0,
        "receita igual ao projeto 3MF global, objeto, parte, placa e faixa nao cria conflito");
    var rangeInfillPath = Path.Combine(tempRoot, "model-range-infill.3mf");
    File.Copy(configuredThreeMfPath, rangeInfillPath);
    using (var rangeArchive = ZipFile.Open(rangeInfillPath, ZipArchiveMode.Update))
    {
        rangeArchive.GetEntry("Metadata/layer_config_ranges.xml")!.Delete();
        var rangeEntry = rangeArchive.CreateEntry("Metadata/layer_config_ranges.xml");
        using var writer = new StreamWriter(rangeEntry.Open());
        writer.Write("<objects><object id=\"1\"><range min_z=\"0\" max_z=\"1\"><option opt_key=\"sparse_infill_density\">30%</option></range></object></objects>");
    }
    Check(Orca3mfRecipeConflictChecker.FindConflicts(rangeInfillPath, matchingProductRecipe)
        .Any(conflict => conflict.Parameter == "infillPercent" && conflict.Scope == "z-range"),
        "preflight detecta infill divergente em faixa de altura mesmo quando o projeto global corresponde");
    Check(!Orca3mfRecipeConflictChecker.FindConflicts(rangeInfillPath, matchingProductRecipe with { InfillPercent = 30 })
        .Any(conflict => conflict.Parameter == "infillPercent" && conflict.Scope == "z-range"),
        "preflight aceita infill da faixa que coincide com a receita");
    var rangeInfillBytes = await File.ReadAllBytesAsync(rangeInfillPath);
    using (var rangeArchive = ZipFile.Open(rangeInfillPath, ZipArchiveMode.Update))
    {
        rangeArchive.GetEntry("Metadata/layer_config_ranges.xml")!.Delete();
        var rangeEntry = rangeArchive.CreateEntry("Metadata/layer_config_ranges.xml");
        using var writer = new StreamWriter(rangeEntry.Open());
        writer.Write("<objects><object id=\"1\"><range min_z=\"0\" max_z=\"1\"><option opt_key=\"sparse_infill_density\">indefinido</option></range></object></objects>");
    }
    Check(Orca3mfRecipeConflictChecker.FindConflicts(rangeInfillPath, matchingProductRecipe)
        .Any(conflict => conflict.Parameter == "infillPercent" && conflict.Scope == "z-range"),
        "preflight bloqueia infill de faixa que nao pode ser interpretado");
    Check(Orca3mfRecipeConflictChecker.FindPrinterConflict(configuredThreeMfPath, "Bambu Lab", "A1 mini") is null &&
        Orca3mfRecipeConflictChecker.FindPrinterConflict(configuredThreeMfPath, "Bambu Lab", "P1S") is not null,
        "preflight valida o modelo de impressora embutido no projeto 3MF");
    var incompleteThreeMfPath = Path.Combine(tempRoot, "model-config-incomplete.3mf");
    await using (var incompleteFile = File.Create(incompleteThreeMfPath))
    using (var incompleteArchive = new ZipArchive(incompleteFile, ZipArchiveMode.Create))
    {
        var projectSettings = incompleteArchive.CreateEntry("Metadata/project_settings.config");
        await using var entry = projectSettings.Open();
        await entry.WriteAsync(Encoding.UTF8.GetBytes("{\"printer_model\":\"Bambu Lab A1 mini\",\"layer_height\":0.2,\"sparse_infill_density\":\"15%\",\"enable_support\":\"0\",\"nozzle_temperature\":[205],\"nozzle_temperature_initial_layer\":[205],\"curr_bed_type\":\"Textured PEI Plate\",\"textured_plate_temp\":[60],\"textured_plate_temp_initial_layer\":[60],\"nozzle_diameter\":[0.4],\"filament_type\":[]}"));
    }
    Check(Orca3mfRecipeConflictChecker.FindConflicts(incompleteThreeMfPath, matchingProductRecipe)
        .Any(conflict => conflict.Parameter == "material"),
        "preflight bloqueia configuracao sem material identificado ou com vetor de material vazio");
    var missingMaterialThreeMfPath = Path.Combine(tempRoot, "model-config-missing-material.3mf");
    await using (var missingMaterialFile = File.Create(missingMaterialThreeMfPath))
    using (var missingMaterialArchive = new ZipArchive(missingMaterialFile, ZipArchiveMode.Create))
    {
        var projectSettings = missingMaterialArchive.CreateEntry("Metadata/project_settings.config");
        await using var entry = projectSettings.Open();
        await entry.WriteAsync(Encoding.UTF8.GetBytes("{\"printer_model\":\"Bambu Lab A1 mini\"}"));
    }
    Check(Orca3mfRecipeConflictChecker.FindConflicts(missingMaterialThreeMfPath, matchingProductRecipe)
        .Any(conflict => conflict.Parameter == "material"),
        "preflight bloqueia material nao identificado no projeto 3MF");

    string WritePlateTemperatureProject(string name, string? modelSettings, int coolTemperature = 35, int coolInitial = 35)
    {
        var path = Path.Combine(tempRoot, "model-bed-selection-" + name + ".3mf");
        using var archive = ZipFile.Open(path, ZipArchiveMode.Create);
        using (var writer = new StreamWriter(archive.CreateEntry("Metadata/project_settings.config").Open()))
            writer.Write(JsonSerializer.Serialize(new
            {
                curr_bed_type = "Textured PEI Plate",
                textured_plate_temp = new[] { 60 },
                textured_plate_temp_initial_layer = new[] { 60 },
                cool_plate_temp = new[] { coolTemperature },
                cool_plate_temp_initial_layer = new[] { coolInitial }
            }));
        if (modelSettings is not null)
        {
            using var writer = new StreamWriter(archive.CreateEntry("Metadata/model_settings.config").Open());
            writer.Write(modelSettings);
        }
        return path;
    }
    var reorderedPlateTemperaturePath = WritePlateTemperatureProject("reordered",
        "<config><plate><metadata key=\"plater_id\" value=\"2\"/><metadata key=\"bed_type\" value=\"Default Plate\"/></plate><plate><metadata key=\"plater_id\" value=\"1\"/><metadata key=\"bed_type\" value=\"Cool Plate\"/></plate></config>");
    var selectedCoolRecipe = new OrcaPrintRecipe(null, null, null, 35, null, null, null, null, PlateIndex: 1);
    Check(Orca3mfRecipeConflictChecker.FindConflicts(reorderedPlateTemperaturePath, selectedCoolRecipe).Count == 0,
        "preflight seleciona plater_id 1 fora de ordem e usa mesa Cool 35 em vez de global ou outra placa 60");
    Check(Orca3mfRecipeConflictChecker.FindConflicts(reorderedPlateTemperaturePath, selectedCoolRecipe with { PlateIndex = 2, BedTemperature = 60 }).Count == 0,
        "preflight seleciona plater_id 2 fora de ordem e Default Plate herda mesa global 60");
    Check(Orca3mfRecipeConflictChecker.FindConflicts(reorderedPlateTemperaturePath, selectedCoolRecipe with { BedTemperature = 60 })
        .Any(conflict => conflict.Parameter == "bedTemperature" && conflict.Scope == "plate-effective"),
        "preflight rejeita receita global 60 para placa selecionada Cool 35");
    Check(Orca3mfRecipeConflictChecker.FindConflicts(reorderedPlateTemperaturePath, selectedCoolRecipe with { PlateIndex = 2 })
        .Any(conflict => conflict.Parameter == "bedTemperature"),
        "preflight rejeita receita da placa 1 ao selecionar placa 2");
    foreach (var expectedTemperature in new[] { 35, 60 })
        Check(Orca3mfRecipeConflictChecker.FindConflicts(reorderedPlateTemperaturePath, selectedCoolRecipe with { PlateIndex = null, BedTemperature = expectedTemperature })
            .Any(conflict => conflict.Parameter == "bedTemperature"),
            "preflight sem selecao compara conservadoramente todas as placas: " + expectedTemperature);
    foreach (var differingTemperature in new[] { (Name: "next", Temperature: 40, Initial: 35, Scope: "plate-effective"),
        (Name: "initial", Temperature: 35, Initial: 40, Scope: "plate-effective-initial-layer") })
    {
        var path = WritePlateTemperatureProject(differingTemperature.Name,
            "<config><plate><metadata key=\"plater_id\" value=\"1\"/><metadata key=\"bed_type\" value=\"Cool Plate\"/></plate></config>",
            differingTemperature.Temperature, differingTemperature.Initial);
        Check(Orca3mfRecipeConflictChecker.FindConflicts(path, selectedCoolRecipe)
            .Any(conflict => conflict.Parameter == "bedTemperature" && conflict.Scope == differingTemperature.Scope),
            "preflight compara temperatura da placa selecionada na camada: " + differingTemperature.Name);
    }
    var singleLegacyPlatePath = WritePlateTemperatureProject("legacy",
        "<config><plate><metadata key=\"bed_type\" value=\"Cool Plate\"/></plate></config>");
    Check(Orca3mfRecipeConflictChecker.FindConflicts(singleLegacyPlatePath, selectedCoolRecipe with { PlateIndex = null }).Count == 0,
        "preflight legado sem indice aceita placa sem plater_id e considera somente tipo efetivo");
    Check(Orca3mfRecipeConflictChecker.FindConflicts(singleLegacyPlatePath, selectedCoolRecipe)
        .Any(conflict => conflict.Parameter == "plateIndex"),
        "preflight com indice nao presume identidade de placa legada sem plater_id");
    var globalOnlyBedPath = WritePlateTemperatureProject("global-only", null);
    Check(Orca3mfRecipeConflictChecker.FindConflicts(globalOnlyBedPath, selectedCoolRecipe with { PlateIndex = null, BedTemperature = 60 }).Count == 0,
        "preflight sem placas e sem selecao usa tipo e temperatura globais");
    Check(Orca3mfRecipeConflictChecker.FindConflicts(globalOnlyBedPath, selectedCoolRecipe with { PlateIndex = null })
        .Any(conflict => conflict.Parameter == "bedTemperature" && conflict.Scope == "project"),
        "preflight fallback global rejeita temperatura divergente");
    Check(Orca3mfRecipeConflictChecker.FindConflicts(globalOnlyBedPath, selectedCoolRecipe)
        .Any(conflict => conflict.Parameter == "plateIndex"),
        "preflight nao usa fallback global para selecao de placa ausente");
    foreach (var invalidPlateCase in new[]
    {
        (Name: "zero", Metadata: "<metadata key=\"plater_id\" value=\"0\"/>"),
        (Name: "negative", Metadata: "<metadata key=\"plater_id\" value=\"-1\"/>"),
        (Name: "noninteger", Metadata: "<metadata key=\"plater_id\" value=\"1.0\"/>"),
        (Name: "nonnumeric", Metadata: "<metadata key=\"plater_id\" value=\"invalid\"/>"),
        (Name: "overflow", Metadata: "<metadata key=\"plater_id\" value=\"2147483648\"/>"),
        (Name: "empty", Metadata: "<metadata key=\"plater_id\" value=\"\"/>"),
        (Name: "missing", Metadata: ""),
        (Name: "duplicate-id", Metadata: "<metadata key=\"plater_id\" value=\"1\"/>"),
        (Name: "duplicate-metadata", Metadata: "<metadata key=\"plater_id\" value=\"2\"/><metadata key=\"plater_id\" value=\"2\"/>")
    })
    {
        var path = WritePlateTemperatureProject("invalid-" + invalidPlateCase.Name,
            "<config><plate><metadata key=\"plater_id\" value=\"1\"/><metadata key=\"bed_type\" value=\"Cool Plate\"/></plate><plate>" +
            invalidPlateCase.Metadata + "<metadata key=\"bed_type\" value=\"Default Plate\"/></plate></config>");
        Check(Orca3mfRecipeConflictChecker.FindConflicts(path, selectedCoolRecipe).Any(conflict => conflict.Parameter == "plateIndex"),
            "preflight rejeita identidade ambigua mesmo fora da placa selecionada: " + invalidPlateCase.Name);
    }
    foreach (var invalidSelection in new[] { 0, -1, 3 })
        Check(Orca3mfRecipeConflictChecker.FindConflicts(reorderedPlateTemperaturePath, selectedCoolRecipe with { PlateIndex = invalidSelection })
            .Any(conflict => conflict.Parameter == "plateIndex"),
            "preflight rejeita selecao inexistente ou invalida: " + invalidSelection);
    Check(Orca3mfRecipeConflictChecker.FindConflicts(singleLegacyPlatePath, selectedCoolRecipe with { BedTemperature = null })
        .Any(conflict => conflict.Parameter == "plateIndex"),
        "preflight valida identidade da placa selecionada mesmo sem temperatura manual");
    var otherPlateSettingsPath = WritePlateTemperatureProject("other-settings",
        "<config><plate><metadata key=\"plater_id\" value=\"1\"/><metadata key=\"bed_type\" value=\"Cool Plate\"/></plate><plate><metadata key=\"plater_id\" value=\"2\"/><metadata key=\"layer_height\" value=\"0.3\"/></plate><object id=\"1\"><metadata key=\"layer_height\" value=\"0.3\"/></object></config>");
    var otherPlateSettingsConflicts = Orca3mfRecipeConflictChecker.FindConflicts(otherPlateSettingsPath, selectedCoolRecipe with { LayerHeightMm = 0.2 });
    Check(otherPlateSettingsConflicts.Any(conflict => conflict.Parameter == "layerHeightMm" && conflict.Scope == "plate") &&
        otherPlateSettingsConflicts.Any(conflict => conflict.Parameter == "layerHeightMm" && conflict.Scope == "object") &&
        !otherPlateSettingsConflicts.Any(conflict => conflict.Parameter == "bedTemperature"),
        "selecao filtra somente mesa e preserva comparacao conservadora de demais ajustes e objetos");

    var plateBedConflictPath = Path.Combine(tempRoot, "model-config-plate-bed-conflict.3mf");
    await using (var plateBedFile = File.Create(plateBedConflictPath))
    using (var plateBedArchive = new ZipArchive(plateBedFile, ZipArchiveMode.Create))
    {
        var projectSettings = plateBedArchive.CreateEntry("Metadata/project_settings.config");
        await using (var entry = projectSettings.Open())
            await entry.WriteAsync(Encoding.UTF8.GetBytes("{\"printer_model\":\"Bambu Lab A1 mini\",\"layer_height\":0.2,\"sparse_infill_density\":\"15%\",\"enable_support\":\"0\",\"nozzle_temperature\":[205],\"nozzle_temperature_initial_layer\":[205],\"curr_bed_type\":\"Textured PEI Plate\",\"textured_plate_temp\":[60],\"textured_plate_temp_initial_layer\":[60],\"cool_plate_temp\":[35],\"cool_plate_temp_initial_layer\":[35],\"nozzle_diameter\":[0.4],\"filament_type\":[\"PLA Basic\"]}"));
        var modelSettings = plateBedArchive.CreateEntry("Metadata/model_settings.config");
        await using (var entry = modelSettings.Open())
            await entry.WriteAsync(Encoding.UTF8.GetBytes("<config><plate><metadata key=\"bed_type\" value=\"Cool Plate\"/></plate></config>"));
    }
    Check(Orca3mfRecipeConflictChecker.FindConflicts(plateBedConflictPath, matchingProductRecipe)
        .Any(conflict => conflict.Parameter == "bedTemperature" && conflict.Scope == "plate-effective"),
        "preflight compara a temperatura efetiva herdada quando uma placa troca o tipo de mesa");
    foreach (var bedCase in new[]
    {
        (Name: "default-textured", Global: (string?)"Textured PEI Plate", Plate: "Default Plate", Temperature: 60, Initial: 60, Expected: 60, ConflictScope: (string?)null),
        (Name: "default-temperature-conflict", Global: (string?)"Textured PEI Plate", Plate: "Default Plate", Temperature: 65, Initial: 60, Expected: 60, ConflictScope: (string?)"plate-effective"),
        (Name: "default-initial-conflict", Global: (string?)"Textured PEI Plate", Plate: "Default Plate", Temperature: 60, Initial: 65, Expected: 60, ConflictScope: (string?)"plate-effective-initial-layer"),
        (Name: "unknown-bed", Global: (string?)"Textured PEI Plate", Plate: "Unknown Plate", Temperature: 60, Initial: 60, Expected: 60, ConflictScope: (string?)"plate-effective"),
        (Name: "unrecognized-default", Global: (string?)"Textured PEI Plate", Plate: "Default", Temperature: 60, Initial: 60, Expected: 60, ConflictScope: (string?)"plate-effective"),
        (Name: "default-missing-global", Global: (string?)null, Plate: "Default Plate", Temperature: 60, Initial: 60, Expected: 60, ConflictScope: (string?)"plate-effective"),
        (Name: "default-unresolved-global", Global: (string?)"Default Plate", Plate: "Default Plate", Temperature: 60, Initial: 60, Expected: 60, ConflictScope: (string?)"plate-effective"),
        (Name: "high-temp-global", Global: (string?)"High Temp Plate", Plate: "Default Plate", Temperature: 80, Initial: 80, Expected: 80, ConflictScope: (string?)null),
        (Name: "high-temp-plate", Global: (string?)"High Temp Plate", Plate: "High Temp Plate", Temperature: 80, Initial: 80, Expected: 80, ConflictScope: (string?)null),
        (Name: "high-temp-conflict", Global: (string?)"High Temp Plate", Plate: "High Temp Plate", Temperature: 85, Initial: 80, Expected: 80, ConflictScope: (string?)"plate-effective"),
        (Name: "high-temp-initial-conflict", Global: (string?)"High Temp Plate", Plate: "High Temp Plate", Temperature: 80, Initial: 85, Expected: 80, ConflictScope: (string?)"plate-effective-initial-layer"),
        (Name: "hot-plate-alias", Global: (string?)"Hot Plate", Plate: "Hot Plate", Temperature: 80, Initial: 80, Expected: 80, ConflictScope: (string?)null)
    })
    {
        var bedCasePath = Path.Combine(tempRoot, "model-bed-" + bedCase.Name + ".3mf");
        using (var bedCaseArchive = ZipFile.Open(bedCasePath, ZipArchiveMode.Create))
        {
            var hotPlate = bedCase.Global is "High Temp Plate" or "Hot Plate";
            var projectValues = new Dictionary<string, object>
            {
                ["textured_plate_temp"] = new[] { hotPlate ? 35 : bedCase.Temperature },
                ["textured_plate_temp_initial_layer"] = new[] { hotPlate ? 35 : bedCase.Initial },
                ["hot_plate_temp"] = new[] { hotPlate ? bedCase.Temperature : 35 },
                ["hot_plate_temp_initial_layer"] = new[] { hotPlate ? bedCase.Initial : 35 }
            };
            if (bedCase.Global is not null) projectValues["curr_bed_type"] = bedCase.Global;
            using (var writer = new StreamWriter(bedCaseArchive.CreateEntry("Metadata/project_settings.config").Open()))
                writer.Write(JsonSerializer.Serialize(projectValues));
            using (var writer = new StreamWriter(bedCaseArchive.CreateEntry("Metadata/model_settings.config").Open()))
                writer.Write($"<config><plate><metadata key=\"bed_type\" value=\"{bedCase.Plate}\"/></plate></config>");
        }
        var bedCaseConflicts = Orca3mfRecipeConflictChecker.FindConflicts(bedCasePath,
            new OrcaPrintRecipe(null, null, null, bedCase.Expected, null, null, null, null));
        Check(bedCase.ConflictScope is null ? bedCaseConflicts.Count == 0 :
            bedCaseConflicts.Any(conflict => conflict.Parameter == "bedTemperature" && conflict.Scope == bedCase.ConflictScope),
            "preflight resolve tipo de mesa e temperatura sem liberar configuracao ambigua: " + bedCase.Name);
    }
    var inheritedLocalBedPath = Path.Combine(tempRoot, "model-bed-default-local-conflict.3mf");
    File.Copy(Path.Combine(tempRoot, "model-bed-default-textured.3mf"), inheritedLocalBedPath);
    using (var inheritedLocalBedArchive = ZipFile.Open(inheritedLocalBedPath, ZipArchiveMode.Update))
    {
        inheritedLocalBedArchive.GetEntry("Metadata/model_settings.config")!.Delete();
        using var writer = new StreamWriter(inheritedLocalBedArchive.CreateEntry("Metadata/model_settings.config").Open());
        writer.Write("<config><plate><metadata key=\"bed_type\" value=\"Default Plate\"/><metadata key=\"textured_plate_temp\" value=\"65\"/></plate></config>");
    }
    Check(Orca3mfRecipeConflictChecker.FindConflicts(inheritedLocalBedPath,
        new OrcaPrintRecipe(null, null, null, 60, null, null, null, null))
        .Any(conflict => conflict.Parameter == "bedTemperature" && conflict.Scope == "plate"),
        "preflight preserva comparacao de temperatura local da placa ao herdar tipo de mesa global");
    var embeddedOrcaArgs = OrcaSlicerService.BuildArguments(inputPath, Path.Combine(tempRoot, "embedded.gcode.3mf"), officialProfile, exportGcode3mf: true, useEmbeddedProjectSettings: true);
    Check(!embeddedOrcaArgs.Contains("--load-settings") && !embeddedOrcaArgs.Contains("--load-filaments") && embeddedOrcaArgs.Contains("--slice"),
        "Orca CLI preserva receita embutida sem injetar presets de maquina, processo ou filamento");
    var objectConflict = Orca3mfRecipeConflictChecker.FindConflicts(configuredThreeMfPath, matchingProductRecipe with { LayerHeightMm = 0.16 });
    Check(objectConflict.Any(conflict => conflict.Parameter == "layerHeightMm" && conflict.Scope == "object"),
        "receita divergente de camada por objeto bloqueia com escopo identificado");
    var temperatureConflict = Orca3mfRecipeConflictChecker.FindConflicts(configuredThreeMfPath, matchingProductRecipe with { NozzleTemperature = 210 });
    Check(temperatureConflict.Any(conflict => conflict.Parameter == "nozzleTemperature" && conflict.Scope == "project"),
        "receita divergente de temperatura do bico bloqueia antes do slicing");
    var nozzleConflict = Orca3mfRecipeConflictChecker.FindConflicts(configuredThreeMfPath, matchingProductRecipe with { NozzleMm = 0.6 });
    Check(nozzleConflict.Any(conflict => conflict.Parameter == "nozzleMm"), "receita divergente do diametro de bico embutido bloqueia");
    var materialConflict = Orca3mfRecipeConflictChecker.FindConflicts(configuredThreeMfPath, matchingProductRecipe with { Material = "PETG" });
    Check(materialConflict.Any(conflict => conflict.Parameter == "material"), "material selecionado divergente do projeto 3MF bloqueia");
    var scaleConflict = Orca3mfRecipeConflictChecker.FindConflicts(configuredThreeMfPath, matchingProductRecipe with { ScalePercent = 125 });
    Check(scaleConflict.Any(conflict => conflict.Parameter == "scalePercent"), "escala nao neutra sem representacao comparavel no 3MF bloqueia");
    var zeroInfillConflict = Orca3mfRecipeConflictChecker.FindConflicts(configuredThreeMfPath, matchingProductRecipe with { InfillPercent = 0 });
    Check(zeroInfillConflict.Any(conflict => conflict.Parameter == "infillPercent"), "zero explicito da receita nao e descartado como valor ausente");
    var supportConflict = Orca3mfRecipeConflictChecker.FindConflicts(configuredThreeMfPath, matchingProductRecipe with { Support = true });
    Check(supportConflict.Any(conflict => conflict.Parameter == "support"), "false explicito de suporte e comparado com o 3MF");
    var partConflict = Orca3mfRecipeConflictChecker.FindConflicts(configuredThreeMfPath, matchingProductRecipe with { InfillPercent = 20 });
    Check(partConflict.Any(conflict => conflict.Parameter == "infillPercent" && conflict.Scope == "part"), "conflito de infill em parte e identificado mesmo com suporte serializado como zero");
    var rangeConflict = Orca3mfRecipeConflictChecker.FindConflicts(configuredThreeMfPath, matchingProductRecipe with { LayerHeightMm = 0.24 });
    Check(rangeConflict.Any(conflict => conflict.Parameter == "layerHeightMm" && conflict.Scope == "z-range"), "conflito de camada em intervalo Z bloqueia o projeto");
    var plateTemperatureConflict = Orca3mfRecipeConflictChecker.FindConflicts(configuredThreeMfPath, matchingProductRecipe with { BedTemperature = 65 });
    Check(plateTemperatureConflict.Any(conflict => conflict.Parameter == "bedTemperature" && conflict.Scope == "plate-effective"), "temperatura de mesa vetorial do tipo de placa selecionado e comparada");

    var invalidModelRejected = false;
    try { await OrcaModelAnalyzer.AnalyzeAsync(inputPath); }
    catch (InvalidDataException) { invalidModelRejected = true; }
    Check(invalidModelRejected, "analise C# rejeita arquivo 3MF sem assinatura e estrutura validas");

    var completeSlice = await orca.SliceModelAsync(executablePath, threeMfPath, Path.Combine(tempRoot, "slice-model", "out.gcode"), "Bambu Lab", "P1S");
    Check(completeSlice.Analysis.TriangleCount == 1 && completeSlice.Profile.Id == "bambu-p1s-pla-basic" && completeSlice.Artifact.Sha256.Length == 64, "pipeline C# local integra analise, perfil oficial, slicing e hash do artefato");
    Check(completeSlice.Metrics.EstimatedPrintSeconds == 3723 && completeSlice.Metrics.EstimatedFilamentGrams == 5.25 && completeSlice.Metrics.EstimatedFilamentMillimeters == 1234.5, "pipeline C# extrai tempo e consumo de filamento do G-code");
    var selectedSlice = await new OrcaSlicerService(new FakeOrcaProcessRunner(writeOutput: true, multiplePlates: true))
        .SliceModelAsync(executablePath, threeMfPath, Path.Combine(tempRoot, "slice-model-selected", "out.gcode.3mf"), "Bambu Lab", "P1S",
            exportGcode3mf: true, recipe: geometryRecipe with { PlateIndex = 2 });
    Check(selectedSlice.Artifact.PlateIndex == 2 && selectedSlice.Metrics.EstimatedPrintSeconds == 120 && selectedSlice.Metrics.EstimatedFilamentGrams == 9.5,
        "pipeline C# propaga a placa resolvida para leitura de metricas do mesmo G-code validado");
    var nativeOrcaMetrics = OrcaGcodeMetricsReader.Parse("; model printing time: 10m 48s; total estimated time: 16m 32s\n; filament used [mm] = 1326.58\n; filament used [cm3] = 3.19\n");
    Check(nativeOrcaMetrics.EstimatedPrintSeconds == 992 && nativeOrcaMetrics.EstimatedFilamentMillimeters == 1326.58 && nativeOrcaMetrics.EstimatedFilamentGrams is null, "parser reconhece cabeçalho Orca 2.4.2 e não inventa massa sem densidade");

    var productionFileBytes = await File.ReadAllBytesAsync(threeMfPath);
    var productionFileHash = Convert.ToHexString(System.Security.Cryptography.SHA256.HashData(productionFileBytes)).ToLowerInvariant();
    var productionFile = new AgentPrintFileDescriptor("tenant/storage key/42", productionFileHash, "3mf", productionFileBytes.LongLength, "fixture.3mf");
    var downloadCacheDirectory = Path.Combine(tempRoot, "print-file-cache");
    Directory.CreateDirectory(downloadCacheDirectory);
    const int partialOffset = 19;
    await File.WriteAllBytesAsync(Path.Combine(downloadCacheDirectory, $"{productionFileHash}.3mf.part"), productionFileBytes[..partialOffset]);
    var downloadHandler = new PrintFileCloudHandler(productionFileBytes);
    using (var downloadHttp = new HttpClient(downloadHandler))
    using (var downloadCloud = new AgentCloudClient(new Uri("https://api.fixture/"), downloadHttp))
    {
        var fileCache = new AgentPrintFileCache(downloadCloud, downloadCacheDirectory);
        var cachedFile = await fileCache.EnsureCachedAsync(credentials, "42", productionFile);
        Check(!cachedFile.Cached && cachedFile.SizeBytes == productionFileBytes.LongLength && downloadHandler.LastRangeStart == partialOffset,
            "cache C# retoma download autenticado do Production Job com Range");
        Check(downloadHandler.LastAgentId == credentials.AgentId && downloadHandler.LastAgentSecret == credentials.AgentSecret &&
            downloadHandler.LastDownloadQuery?.Contains("tenant%2Fstorage%20key%2F42", StringComparison.OrdinalIgnoreCase) == true &&
            System.Security.Cryptography.CryptographicOperations.FixedTimeEquals(await File.ReadAllBytesAsync(cachedFile.LocalPath), productionFileBytes),
            "cache C# preserva cabeçalhos de credencial, codifica a chave e valida bytes pelo SHA-256");

        var pinPrinter = new PrinterPinMetadata(Protocol: "bambu", Name: "P1S de teste", Manufacturer: "Bambu Lab", Model: "P1S", Serial: "SERIAL-FIXTURE");
        await fileCache.PinAsync(cachedFile.LocalPath, "42", pinPrinter);
        var pinPath = cachedFile.LocalPath + ".pin";
        var pinnedCleanup = await fileCache.CleanupAsync(DateTimeOffset.UtcNow.AddDays(30));
        Check(File.Exists(pinPath) && File.Exists(cachedFile.LocalPath) && pinnedCleanup.Removed == 0 &&
            !(await File.ReadAllTextAsync(pinPath)).Contains("accessCode", StringComparison.OrdinalIgnoreCase),
            "cache C# mantém arquivo fixado e marcador não inclui credencial da impressora");
        var activePinRecovery = await fileCache.RecoverStalePinsAsync(["42"], false,
            (_, _, _) => Task.FromResult(true), DateTimeOffset.UtcNow.AddDays(30));
        var activePrintRecovery = await fileCache.RecoverStalePinsAsync([], true,
            (_, _, _) => Task.FromResult(true), DateTimeOffset.UtcNow.AddDays(30));
        Check(activePinRecovery is { Released: 0, Retained: 1 } && activePrintRecovery is { Released: 0, Retained: 0 } && File.Exists(pinPath),
            "cache C# preserva pins de jobs ativos e não tenta recuperar durante impressão");
        var wrongJobUnpins = await fileCache.UnpinByPrintJobIdAsync("different-job");
        var releasedJobPins = await fileCache.UnpinByPrintJobIdAsync("42");
        Check(wrongJobUnpins == 0 && releasedJobPins == 1, "cache C# só libera pins associados ao Production Job informado");
        await fileCache.PinAsync(cachedFile.LocalPath, "stale-job", pinPrinter);
        var recoveredIdlePin = await fileCache.RecoverStalePinsAsync([], false,
            (_, _, _) => Task.FromResult(true), DateTimeOffset.UtcNow.AddDays(30));
        Check(recoveredIdlePin is { Released: 1, Retained: 0 } && !File.Exists(pinPath),
            "cache C# recupera pin expirado só após confirmar que a impressora está ociosa");
        await fileCache.CleanupAsync(DateTimeOffset.UtcNow.AddDays(30));
        Check(!File.Exists(pinPath) && !File.Exists(cachedFile.LocalPath), "cache C# libera pin e expira arquivo não utilizado");
    }

    var slicingHandler = new PrintFileCloudHandler(productionFileBytes);
    using (var slicingHttp = new HttpClient(slicingHandler))
    using (var slicingCloud = new AgentCloudClient(new Uri("https://api.fixture/"), slicingHttp))
    {
        var slicingCacheDirectory = Path.Combine(tempRoot, "production-slicing-cache");
        var slicingCache = new AgentPrintFileCache(slicingCloud, slicingCacheDirectory);
        var pinnedRunner = new FakeOrcaProcessRunner(writeOutput: true) { RequirePinnedInput = true };
        var environment = new Dictionary<string, string?> { ["FILA_AGENT_ORCA_SLICER_PATH"] = executablePath };
        var productionSlicer = new ProductionJobSlicingService(slicingCloud, slicingCache, new OrcaSlicerService(pinnedRunner), environment);
        var productionRequest = new ProductionJobSlicingRequest("77", productionFile with { StorageKey = "storage/job/77" },
            new PrinterPinMetadata(Protocol: "bambu", Name: "P1S de teste", Manufacturer: "Bambu Lab", Model: "P1S", Ip: "10.70.0.1", Serial: "SERIAL-FIXTURE", NozzleMm: 0.4),
            geometryRecipe);
        var productionResult = await productionSlicer.PrepareAsync(credentials, productionRequest);
        var sourcePath = Path.Combine(slicingCacheDirectory, $"{productionFileHash}.3mf");
        Check(productionResult.Success && productionResult.Profile.Id == "bambu-p1s-pla-basic-plate-1-v1" && productionResult.PlateIndex == 1 &&
            productionResult.Artifact.GetProperty("storageKey").GetString() == "gcode/fixture",
            "Production Job C# integra download, slicing e resposta do upload autenticado");
        Check(pinnedRunner.SourceWasPinnedDuringSlice && !File.Exists(sourcePath + ".pin") && File.Exists(sourcePath) &&
            pinnedRunner.LastOutputDirectory is not null && !Directory.Exists(pinnedRunner.LastOutputDirectory),
            "Production Job C# mantém pin durante o slicing e libera pin e diretório temporário ao concluir");
        Check(slicingHandler.UploadCount == 1 && slicingHandler.LastAgentId == credentials.AgentId &&
            slicingHandler.LastIdempotencyKey == $"slice-77-{pinnedRunner.LastOutputSha256}" &&
            slicingHandler.LastUploadBytes?.Length > 0 && slicingHandler.LastProfileId == "bambu-p1s-pla-basic-plate-1-v1",
            "Production Job C# identifica perfil de artefato preparado para manter placa única no início");
        Check(pinnedRunner.LastArguments is { } geometryArguments &&
            geometryArguments.Contains("--layer-height") && geometryArguments.Contains("--sparse-infill-density") && geometryArguments.Contains("--enable-support=0"),
            "Production Job encaminha receita explícita do produto ao Orca para 3MF geométrico");
        foreach (var (printerNozzle, recipeNozzle, expectedError) in new (double?, double?, string)[]
        {
            (null, 0.4, "bico cadastrado"), (0.4, null, "bico da receita"),
            (0, 0.4, "bico cadastrado"), (-0.4, 0.4, "bico cadastrado"),
            (double.NaN, 0.4, "bico cadastrado"), (double.PositiveInfinity, 0.4, "bico cadastrado"),
            (0.4, 0, "bico da receita"), (0.4, -0.4, "bico da receita"),
            (0.4, double.NaN, "bico da receita"), (0.4, double.NegativeInfinity, "bico da receita"),
            (0.6, 0.4, "diverge"), (0.4, 0.6, "diverge")
        })
        {
            var executionsBefore = pinnedRunner.InvocationCount;
            var uploadsBefore = slicingHandler.UploadCount;
            var rejectedNozzle = false;
            try
            {
                await productionSlicer.PrepareAsync(credentials, productionRequest with
                {
                    Printer = productionRequest.Printer with { NozzleMm = printerNozzle },
                    Recipe = geometryRecipe with { NozzleMm = recipeNozzle }
                });
            }
            catch (InvalidDataException error) when (error.Message.Contains(expectedError, StringComparison.OrdinalIgnoreCase))
            { rejectedNozzle = true; }
            Check(rejectedNozzle && pinnedRunner.InvocationCount == executionsBefore && slicingHandler.UploadCount == uploadsBefore && slicingCache.GetStats().PinnedFiles == 0,
                $"Production Job valida bicos impressora={printerNozzle} receita={recipeNozzle} antes de pin, Orca e upload");
        }
        var absentRecipeRejected = false;
        try { await productionSlicer.PrepareAsync(credentials, productionRequest with { Recipe = null }); }
        catch (InvalidDataException error) when (error.Message.Contains("bico da receita", StringComparison.OrdinalIgnoreCase)) { absentRecipeRejected = true; }
        Check(absentRecipeRejected && pinnedRunner.InvocationCount == 1 && slicingHandler.UploadCount == 1 && slicingCache.GetStats().PinnedFiles == 0,
            "Production Job exige bico da receita mesmo quando a receita inteira esta ausente");
        foreach (var unsupportedRecipe in new[]
        {
            geometryRecipe with { Material = "PETG" },
            geometryRecipe with { NozzleTemperature = 215.5 },
            geometryRecipe with { BedTemperature = 121 }
        })
        {
            var executionsBefore = pinnedRunner.InvocationCount;
            var uploadsBefore = slicingHandler.UploadCount;
            var unsupportedRejected = false;
            try { await productionSlicer.PrepareAsync(credentials, productionRequest with { Recipe = unsupportedRecipe }); }
            catch (InvalidDataException) { unsupportedRejected = true; }
            Check(unsupportedRejected && pinnedRunner.InvocationCount == executionsBefore && slicingHandler.UploadCount == uploadsBefore,
                "3MF geometrico bloqueia receita nao aplicada antes de executar Orca ou enviar artefato");
        }
        foreach (var unvalidatedTemperatureRecipe in new[]
        {
            geometryRecipe with { NozzleTemperature = 215, BedTemperature = 65 },
            geometryRecipe with { NozzleTemperature = 1500 },
            geometryRecipe with { BedTemperature = 120 },
            geometryRecipe with { NozzleTemperature = 0 },
            geometryRecipe with { BedTemperature = 0 }
        })
        {
            var executionsBefore = pinnedRunner.InvocationCount;
            var uploadsBefore = slicingHandler.UploadCount;
            var unvalidatedTemperatureRejected = false;
            try { await productionSlicer.PrepareAsync(credentials, productionRequest with { Recipe = unvalidatedTemperatureRecipe }); }
            catch (InvalidDataException error) when (error.Message.Contains("validacao por impressora e filamento", StringComparison.Ordinal))
            { unvalidatedTemperatureRejected = true; }
            Check(unvalidatedTemperatureRejected && pinnedRunner.InvocationCount == executionsBefore && slicingHandler.UploadCount == uploadsBefore && !File.Exists(sourcePath + ".pin"),
                "Production Job bloqueia temperatura explicita sem validacao fisica antes de executar Orca, fixar arquivo ou enviar artefato");
        }
        using var uploadedPackageStream = new MemoryStream(slicingHandler.LastUploadBytes!);
        using var uploadedPackage = new ZipArchive(uploadedPackageStream, ZipArchiveMode.Read);
        var packagedPlate = uploadedPackage.GetEntry("Metadata/plate_1.gcode");
        using var packagedPlateReader = new StreamReader(packagedPlate?.Open() ?? throw new InvalidDataException("G-code de placa ausente no pacote Bambu."));
        var packagedPlateText = await packagedPlateReader.ReadToEndAsync();
        Check(slicingHandler.LastFileFormat == "gcode" && slicingHandler.LastFileName?.EndsWith(".gcode.3mf", StringComparison.OrdinalIgnoreCase) == true &&
            packagedPlateText.Contains("G28", StringComparison.Ordinal) && productionResult.Metrics.EstimatedPrintSeconds == 3723,
            "Production Job Bambu envia pacote gcode.3mf valido no campo gcode atual e le metricas do G-code interno");
    }

    var nozzleVariantHandler = new PrintFileCloudHandler(productionFileBytes);
    using (var nozzleVariantHttp = new HttpClient(nozzleVariantHandler))
    using (var nozzleVariantCloud = new AgentCloudClient(new Uri("https://api.fixture/"), nozzleVariantHttp))
    {
        var nozzleVariantCache = new AgentPrintFileCache(nozzleVariantCloud, Path.Combine(tempRoot, "nozzle-variant-slice-cache"));
        var nozzleVariantRunner = new FakeOrcaProcessRunner(writeOutput: true);
        var nozzleVariantService = new ProductionJobSlicingService(nozzleVariantCloud, nozzleVariantCache,
            new OrcaSlicerService(nozzleVariantRunner), new Dictionary<string, string?> { ["FILA_AGENT_ORCA_SLICER_PATH"] = executablePath });
        var nozzleVariantResult = await nozzleVariantService.PrepareAsync(credentials,
            new ProductionJobSlicingRequest("nozzle-variant-77", productionFile,
                new PrinterPinMetadata(Protocol: "bambu", Name: "P1S 0.6", Manufacturer: "Bambu Lab", Model: "P1S", Serial: "SERIAL-06", NozzleMm: 0.6),
                geometryRecipe with { NozzleMm = 0.6 }));
        Check(nozzleVariantResult.Success && nozzleVariantResult.Profile.Id.StartsWith("bambu-p1s-pla-basic-nozzle-0.6mm", StringComparison.Ordinal) &&
            nozzleVariantRunner.InvocationCount == 1 && nozzleVariantHandler.UploadCount == 1 && nozzleVariantCache.GetStats().PinnedFiles == 0,
            "Production Job aplica bico correspondente de 0.6 mm com variante de perfis e completa upload");
    }

    var incompatibleSlicingHandler = new PrintFileCloudHandler(productionFileBytes);
    using (var incompatibleSlicingHttp = new HttpClient(incompatibleSlicingHandler))
    using (var incompatibleSlicingCloud = new AgentCloudClient(new Uri("https://api.fixture/"), incompatibleSlicingHttp))
    {
        var incompatibleCache = new AgentPrintFileCache(incompatibleSlicingCloud, Path.Combine(tempRoot, "incompatible-orca-cache"));
        var incompatibleRunner = new FakeOrcaProcessRunner(writeOutput: true, engineVersion: "2.5.0");
        var incompatibleService = new ProductionJobSlicingService(incompatibleSlicingCloud, incompatibleCache,
            new OrcaSlicerService(incompatibleRunner), new Dictionary<string, string?> { ["FILA_AGENT_ORCA_SLICER_PATH"] = executablePath });
        var rejected = false;
        try
        {
            await incompatibleService.PrepareAsync(credentials,
                new ProductionJobSlicingRequest("unsupported-engine-job", productionFile,
                    new PrinterPinMetadata(Protocol: "bambu", Name: "P1S", Manufacturer: "Bambu Lab", Model: "P1S", Serial: "SERIAL-FIXTURE", NozzleMm: 0.4), geometryRecipe));
        }
        catch (InvalidDataException error) when (error.Message.Contains("exige o motor validado 2.4.2", StringComparison.Ordinal))
        {
            rejected = true;
        }
        Check(rejected && incompatibleSlicingHandler.UploadCount == 0 && incompatibleRunner.LastOutputDirectory is not null &&
            !Directory.Exists(incompatibleRunner.LastOutputDirectory),
            "Production Job C# não envia à API artefato gerado por motor Orca não validado e limpa temporários");
    }

    var commandSlicingHandler = new PrintFileCloudHandler(productionFileBytes) { FailCommandCompletions = true };
    using (var commandSlicingHttp = new HttpClient(commandSlicingHandler))
    using (var commandSlicingCloud = new AgentCloudClient(new Uri("https://api.fixture/"), commandSlicingHttp))
    using (var commandOperations = new AgentLocalOperationsStore(Path.Combine(tempRoot, "slice-command-operations.sqlite")))
    {
        var commandCacheDirectory = Path.Combine(tempRoot, "slice-command-cache");
        var commandCache = new AgentPrintFileCache(commandSlicingCloud, commandCacheDirectory);
        var commandRunner = new FakeOrcaProcessRunner(writeOutput: true, plateEntryName: "Metadata/plate_2.gcode");
        var commandSlicer = new ProductionJobSlicingService(commandSlicingCloud, commandCache,
            new OrcaSlicerService(commandRunner), new Dictionary<string, string?> { ["FILA_AGENT_ORCA_SLICER_PATH"] = executablePath });
        var commandDispatcher = new ProductionJobSlicingCommandHandler(commandSlicingCloud, commandOperations, commandSlicer);
        var pendingProductionJob = JsonSerializer.SerializeToElement(new
        {
            command = new
            {
                id = "slice-command-77",
                type = "slice_print_job",
                payload = new
                {
                    printer = new
                    {
                        protocol = "bambu", name = "P1S de teste", manufacturer = "Bambu Lab", model = "P1S",
                        ip = "10.70.0.1", serial = "SERIAL-FIXTURE", accessCode = "must-not-be-persisted", nozzleMm = 0.4
                    },
                    job = new
                    {
                        id = 77,
                        printProfile = new { plateIndex = 2 },
                        compatibility = new { nozzleMm = 0.4 },
                        printFile = new
                        {
                            storageKey = "storage/job/77", hash = productionFileHash, format = "3mf",
                            sizeBytes = productionFileBytes.LongLength, name = "fixture.3mf"
                        }
                    }
                }
            }
        });

        var commandResult = await commandDispatcher.TryDispatchPendingAsync(credentials, pendingProductionJob);
        Check(commandResult is { Handled: true, Status: "completed" } &&
            commandResult.Result?.GetProperty("success").GetBoolean() == true && commandRunner.InvocationCount == 1,
            "dispatcher C# interpreta comando slice_print_job e executa download, Orca e upload uma vez");
        Check(commandResult.Result?.GetProperty("plateIndex").GetInt32() == 2 &&
            commandResult.Result?.GetProperty("profile").GetProperty("id").GetString() == "bambu-p1s-pla-basic-plate-2-v1" &&
            commandRunner.LastArguments is { } selectedArguments && selectedArguments[Array.IndexOf(selectedArguments, "--slice") + 1] == "2",
            "dispatcher transmite placa 2 da receita ate CLI, perfil enviado e resultado JSON persistido");
        Check(commandOperations.ListPendingCompletions().Single().CommandId == "slice-command-77" &&
            commandSlicingHandler.CompletionCount == 1 && commandSlicingHandler.LastCompletionSuccess == true,
            "resultado do comando fica na outbox local quando a conclusao da API falha");
        Check(!commandOperations.ListPendingCompletions().Single().Result.GetRawText().Contains("must-not-be-persisted", StringComparison.Ordinal) &&
            commandSlicingHandler.LastCompletionBody?.Contains("must-not-be-persisted", StringComparison.Ordinal) != true,
            "segredo da impressora nao entra no resultado persistido nem na conclusao enviada");

        commandSlicingHandler.FailCommandCompletions = false;
        var completionAttempts = await commandDispatcher.FlushPendingCompletionsAsync(credentials);
        Check(completionAttempts == 1 && commandRunner.InvocationCount == 1 && commandSlicingHandler.UploadCount == 1 &&
            commandSlicingHandler.CompletionCount == 2 && commandOperations.ListPendingCompletions().Count == 0,
            "ciclo de retry da outbox entrega conclusao apos a API voltar sem repetir slicing ou upload");

        var duplicateResult = await commandDispatcher.TryDispatchPendingAsync(credentials, pendingProductionJob);
        Check(duplicateResult.Status == "completed" && commandRunner.InvocationCount == 1 &&
            commandSlicingHandler.UploadCount == 1 && commandSlicingHandler.CompletionCount == 2,
            "comando duplicado devolve resultado local sem repetir slicing ou upload");

        var materialWithoutProfile = JsonSerializer.SerializeToElement(new { command = new
        {
            id = "slice-material-without-profile", type = "slice_print_job", payload = new
            {
                printer = new { protocol = "bambu", manufacturer = "Bambu Lab", model = "P1S", nozzleMm = 0.4 },
                job = new { id = 77, filamentMaterial = "PETG", compatibility = new { nozzleMm = 0.4 }, printFile = new
                { storageKey = "storage/job/77", hash = productionFileHash, format = "3mf", sizeBytes = productionFileBytes.LongLength } }
            }
        } });
        var rejectedMaterialCommand = await commandDispatcher.TryDispatchPendingAsync(credentials, materialWithoutProfile);
        Check(rejectedMaterialCommand.Result?.GetProperty("success").GetBoolean() == false &&
            rejectedMaterialCommand.Result?.GetProperty("error").GetString()?.Contains("PLA", StringComparison.Ordinal) == true && commandRunner.InvocationCount == 1 && commandSlicingHandler.UploadCount == 1,
            "dispatcher nao descarta material PETG quando printProfile esta ausente");
        var nozzleWithoutProfile = JsonSerializer.SerializeToElement(new { command = new
        {
            id = "slice-nozzle-without-profile", type = "slice_print_job", payload = new
            {
                printer = new { protocol = "bambu", manufacturer = "Bambu Lab", model = "P1S", nozzleMm = 0.6 },
                job = new { id = 77, compatibility = new { nozzleMm = 0.6 }, printFile = new
                { storageKey = "storage/job/77", hash = productionFileHash, format = "3mf", sizeBytes = productionFileBytes.LongLength } }
            }
        } });
        var acceptedNozzleCommand = await commandDispatcher.TryDispatchPendingAsync(credentials, nozzleWithoutProfile);
        Check(acceptedNozzleCommand.Result?.GetProperty("success").GetBoolean() == true &&
            acceptedNozzleCommand.Result?.GetProperty("profile").GetProperty("id").GetString()?.EndsWith("nozzle-0.6mm-plate-2-v1", StringComparison.Ordinal) == true &&
            commandRunner.InvocationCount == 2 && commandSlicingHandler.UploadCount == 2,
            "dispatcher aplica perfil de bico 0.6 quando printProfile esta ausente");
        foreach (var (printerNozzleJson, recipeNozzleJson, expectedError, index) in new[]
        {
            ("", ",\"compatibility\":{\"nozzleMm\":0.4}", "bico cadastrado"),
            (",\"nozzleMm\":0.4", "", "bico da receita"),
            (",\"nozzleMm\":null", ",\"compatibility\":{\"nozzleMm\":0.4}", "bico cadastrado"),
            (",\"nozzleMm\":0", ",\"compatibility\":{\"nozzleMm\":0.4}", "bico cadastrado"),
            (",\"nozzleMm\":\"0.4\"", ",\"compatibility\":{\"nozzleMm\":0.4}", "Cadastro da impressora"),
            (",\"nozzleMm\":false", ",\"compatibility\":{\"nozzleMm\":0.4}", "Cadastro da impressora"),
            (",\"nozzleMm\":1e400", ",\"compatibility\":{\"nozzleMm\":0.4}", "Cadastro da impressora"),
            (",\"nozzleMm\":0.4", ",\"compatibility\":{\"nozzleMm\":\"0.4\"}", "Receita do produto"),
            (",\"nozzleMm\":0.4", ",\"compatibility\":{\"nozzleMm\":0.6}", "diverge")
        }.Select((test, index) => (test.Item1, test.Item2, test.Item3, index)))
        {
            var invalidNozzleCommand = JsonSerializer.Deserialize<JsonElement>(
                "{\"command\":{\"id\":\"invalid-nozzle-" + index + "\",\"type\":\"slice_print_job\",\"payload\":{" +
                "\"printer\":{\"protocol\":\"bambu\",\"manufacturer\":\"Bambu Lab\",\"model\":\"P1S\"" + printerNozzleJson + "}," +
                "\"job\":{\"id\":77,\"printFile\":{\"storageKey\":\"storage/job/77\",\"format\":\"3mf\"}" + recipeNozzleJson + "}}}}");
            var invalidNozzleResult = await commandDispatcher.TryDispatchPendingAsync(credentials, invalidNozzleCommand);
            Check(invalidNozzleResult.Result?.GetProperty("success").GetBoolean() == false &&
                invalidNozzleResult.Result?.GetProperty("error").GetString()?.Contains(expectedError, StringComparison.OrdinalIgnoreCase) == true &&
                commandRunner.InvocationCount == 2 && commandSlicingHandler.UploadCount == 2 && commandCache.GetStats().PinnedFiles == 0,
                $"dispatcher preserva e valida bico cadastrado versus receita no payload {index}");
        }

        var unrelatedCommand = JsonSerializer.SerializeToElement(new { command = new { id = "status-1", type = "printer_status" } });
        var notHandled = await commandDispatcher.TryDispatchPendingAsync(credentials, unrelatedCommand);
        Check(!notHandled.Handled && commandOperations.ListPendingCompletions().Count == 0,
            "dispatcher de slicing nao consome comandos de outros tipos");
        foreach (var (invalidPlate, index) in new[] { "0", "-1", "1.5", "\"2\"", "2147483648" }.Select((value, index) => (value, index)))
        {
            var invalidCommand = JsonSerializer.SerializeToElement(new
            {
                command = new { id = $"invalid-plate-{index}", type = "slice_print_job", payload = new
                {
                    printer = new { protocol = "bambu", manufacturer = "Bambu Lab", model = "P1S" },
                    job = new { id = 77, printFile = new { storageKey = "storage/job/77", format = "3mf" },
                        printProfile = JsonSerializer.Deserialize<JsonElement>("{\"plateIndex\":" + invalidPlate + "}") }
                } }
            });
            var invalidResult = await commandDispatcher.TryDispatchPendingAsync(credentials, invalidCommand);
            Check(invalidResult.Result?.GetProperty("success").GetBoolean() == false && commandRunner.InvocationCount == 2,
                $"dispatcher bloqueia plateIndex invalido {invalidPlate} antes de executar Orca");
        }
    }

    var configuredThreeMfBytes = await File.ReadAllBytesAsync(configuredThreeMfPath);
    var rangeSlicingHandler = new PrintFileCloudHandler(rangeInfillBytes);
    using (var rangeHttp = new HttpClient(rangeSlicingHandler))
    using (var rangeCloud = new AgentCloudClient(new Uri("https://api.fixture/"), rangeHttp))
    {
        var rangeCache = new AgentPrintFileCache(rangeCloud, Path.Combine(tempRoot, "range-slice-cache"));
        var rangeRunner = new FakeOrcaProcessRunner(writeOutput: true);
        var rangeSlicer = new ProductionJobSlicingService(rangeCloud, rangeCache,
            new OrcaSlicerService(rangeRunner), new Dictionary<string, string?> { ["FILA_AGENT_ORCA_SLICER_PATH"] = executablePath });
        var rangeHash = Convert.ToHexString(System.Security.Cryptography.SHA256.HashData(rangeInfillBytes)).ToLowerInvariant();
        var rangeFile = new AgentPrintFileDescriptor("storage/range/79", rangeHash, "3mf", rangeInfillBytes.LongLength, "range.3mf");
        var rangeBlocked = false;
        try
        {
            await rangeSlicer.PrepareAsync(credentials, new ProductionJobSlicingRequest("range-conflict-79", rangeFile,
                new PrinterPinMetadata(Protocol: "bambu", Name: "A1 mini", Manufacturer: "Bambu Lab", Model: "A1 mini", Serial: "SERIAL-FIXTURE", NozzleMm: 0.4), matchingProductRecipe));
        }
        catch (InvalidDataException error) when (error.Message.Contains("infillPercent (z-range)", StringComparison.Ordinal)) { rangeBlocked = true; }
        Check(rangeBlocked && rangeRunner.InvocationCount == 0 && rangeSlicingHandler.UploadCount == 0 && rangeCache.GetStats().PinnedFiles == 0,
            "conflito de infill por faixa impede execucao Orca, upload e pin do arquivo");
    }
    var configuredThreeMfHash = Convert.ToHexString(System.Security.Cryptography.SHA256.HashData(configuredThreeMfBytes)).ToLowerInvariant();
    var configuredPrintFile = new AgentPrintFileDescriptor("storage/configured/78", configuredThreeMfHash, "3mf", configuredThreeMfBytes.LongLength, "configured.3mf");
    var configuredSlicingHandler = new PrintFileCloudHandler(configuredThreeMfBytes);
    using (var configuredSlicingHttp = new HttpClient(configuredSlicingHandler))
    using (var configuredSlicingCloud = new AgentCloudClient(new Uri("https://api.fixture/"), configuredSlicingHttp))
    using (var configuredOperations = new AgentLocalOperationsStore(Path.Combine(tempRoot, "configured-slice-operations.sqlite")))
    {
        var configuredCache = new AgentPrintFileCache(configuredSlicingCloud, Path.Combine(tempRoot, "configured-slice-cache"));
        var configuredRunner = new FakeOrcaProcessRunner(writeOutput: true);
        var configuredSlicer = new ProductionJobSlicingService(configuredSlicingCloud, configuredCache,
            new OrcaSlicerService(configuredRunner), new Dictionary<string, string?> { ["FILA_AGENT_ORCA_SLICER_PATH"] = executablePath });
        var configuredDispatcher = new ProductionJobSlicingCommandHandler(configuredSlicingCloud, configuredOperations, configuredSlicer);
        var configuredCommand = JsonSerializer.SerializeToElement(new
        {
            command = new
            {
                id = "slice-configured-78", type = "slice_print_job",
                payload = new
                {
                    printer = new { protocol = "bambu", name = "P1S", manufacturer = "Bambu Lab", model = "P1S", serial = "SERIAL-FIXTURE", nozzleMm = 0.4 },
                    job = new
                    {
                        id = 78,
                        printFile = new { storageKey = configuredPrintFile.StorageKey, hash = configuredPrintFile.Hash, format = configuredPrintFile.Format, sizeBytes = configuredPrintFile.SizeBytes, name = configuredPrintFile.Name },
                        filamentMaterial = "PLA",
                        printProfile = new { layerHeightMm = 0.16, infillPercent = 15, nozzleTemperature = 205, bedTemperature = 60, support = false, scalePercent = 100 },
                        compatibility = new { nozzleMm = 0.4, materials = new[] { "PLA" } }
                    }
                }
            }
        });
        var configuredResult = await configuredDispatcher.TryDispatchPendingAsync(credentials, configuredCommand);
        var configuredFailure = configuredResult.Result?.GetProperty("error").GetString();
        Check(configuredResult.Result?.GetProperty("success").GetBoolean() == false &&
            configuredFailure?.Contains("layerHeightMm (object)", StringComparison.Ordinal) == true &&
            configuredRunner.InvocationCount == 0 && configuredSlicingHandler.UploadCount == 0 && configuredCache.GetStats().PinnedFiles == 0,
            "dispatcher compara receita recebida, conclui negativamente o conflito do 3MF e bloqueia Orca, upload e pin");

        var embeddedSettingsSliced = await configuredSlicer.PrepareAsync(credentials, new ProductionJobSlicingRequest("configured-matching-78", configuredPrintFile,
            new PrinterPinMetadata(Protocol: "bambu", Name: "A1 mini", Manufacturer: "Bambu Lab", Model: "A1 mini", Serial: "SERIAL-FIXTURE", NozzleMm: 0.4), matchingProductRecipe));
        Check(embeddedSettingsSliced.Success && configuredRunner.InvocationCount == 1 && configuredSlicingHandler.UploadCount == 1 &&
            configuredRunner.LastArguments is { } embeddedArguments && !embeddedArguments.Contains("--load-settings") && !embeddedArguments.Contains("--load-filaments") &&
            !embeddedArguments.Contains("--layer-height") && !embeddedArguments.Contains("--sparse-infill-density") &&
            !embeddedArguments.Any(argument => argument.StartsWith("--nozzle-temperature", StringComparison.Ordinal) || argument.Contains("-plate-temp", StringComparison.Ordinal)) &&
            !embeddedArguments.Any(argument => argument.StartsWith("--enable-support", StringComparison.Ordinal)) &&
            configuredCache.GetStats().PinnedFiles == 0,
            "projeto 3MF compatível fatia usando sua receita embutida e envia artefato sem presets externos");
        foreach (var (printerNozzle, recipeNozzle, expectedError) in new (double?, double?, string)[]
        {
            (null, 0.4, "bico cadastrado"), (0.4, null, "bico da receita"),
            (0.6, 0.4, "diverge"), (double.NaN, 0.4, "bico cadastrado"), (0.4, 0, "bico da receita")
        })
        {
            var embeddedNozzleRejected = false;
            try
            {
                await configuredSlicer.PrepareAsync(credentials, new ProductionJobSlicingRequest("configured-nozzle-conflict", configuredPrintFile,
                    new PrinterPinMetadata(Protocol: "bambu", Manufacturer: "Bambu Lab", Model: "A1 mini", NozzleMm: printerNozzle),
                    matchingProductRecipe with { NozzleMm = recipeNozzle }));
            }
            catch (InvalidDataException error) when (error.Message.Contains(expectedError, StringComparison.OrdinalIgnoreCase)) { embeddedNozzleRejected = true; }
            Check(embeddedNozzleRejected && configuredRunner.InvocationCount == 1 && configuredSlicingHandler.UploadCount == 1 && configuredCache.GetStats().PinnedFiles == 0,
                "projeto 3MF embutido tambem exige correspondencia entre bico cadastrado e receita antes de pin, Orca e upload");
        }

        var mismatchRunner = new FakeOrcaProcessRunner(writeOutput: true);
        var mismatchSlicer = new ProductionJobSlicingService(configuredSlicingCloud, configuredCache,
            new OrcaSlicerService(mismatchRunner), new Dictionary<string, string?> { ["FILA_AGENT_ORCA_SLICER_PATH"] = executablePath });
        var mismatchingMachineBlocked = false;
        try
        {
            await mismatchSlicer.PrepareAsync(credentials, new ProductionJobSlicingRequest("configured-wrong-machine-78", configuredPrintFile,
                new PrinterPinMetadata(Protocol: "bambu", Name: "P1S", Manufacturer: "Bambu Lab", Model: "P1S", Serial: "SERIAL-FIXTURE", NozzleMm: 0.4), matchingProductRecipe));
        }
        catch (InvalidDataException error) when (error.Message.Contains("modelo da impressora", StringComparison.OrdinalIgnoreCase)) { mismatchingMachineBlocked = true; }
        Check(mismatchingMachineBlocked && mismatchRunner.InvocationCount == 0 && configuredSlicingHandler.UploadCount == 1 && configuredCache.GetStats().PinnedFiles == 0,
            "projeto 3MF de outro modelo bloqueia antes do Orca e do upload");
    }

    var rejectingRunner = new FakeOrcaProcessRunner(writeOutput: true);
    var tamperedProfileRejected = false;
    try { await new OrcaSlicerService(rejectingRunner).SliceAsync(executablePath, inputPath, Path.Combine(tempRoot, "hash-check", "out.gcode"), officialProfile with { Sha256 = new string('0', 64) }); }
    catch (InvalidDataException) { tamperedProfileRejected = true; }
    Check(tamperedProfileRejected && rejectingRunner.InvocationCount == 0, "hash divergente interrompe antes de executar OrcaSlicer");

    var emptyRunner = new FakeOrcaProcessRunner(writeOutput: false);
    var missingArtifactRejected = false;
    try { await new OrcaSlicerService(emptyRunner).SliceAsync(executablePath, inputPath, Path.Combine(tempRoot, "empty", "out.gcode"), officialProfile); }
    catch (InvalidDataException) { missingArtifactRejected = true; }
    Check(missingArtifactRejected, "fatiamento com exit zero sem arquivo G-code e rejeitado");

    var serialCatalog = new FakeSerialPortCatalog([
        new SerialPortCandidate("COM3", "Impressora USB", "Maker", "USB Serial", "USB\\VID_1234"),
        new SerialPortCandidate("COM7", "Outro dispositivo")
    ]);
    var marlinProbe = new FakeMarlinFirmwareProbe((port, baud) =>
        port == "COM3" && baud == 250000 ? "FIRMWARE_NAME:Marlin 2.1.2" : null);
    var usbDiscovery = new UsbDiscoveryService(serialCatalog, marlinProbe);
    var discoveredUsb = await usbDiscovery.ScanAsync();
    Check(marlinProbe.Attempts.Select(attempt => attempt.BaudRate).SequenceEqual([115200, 250000, 115200, 250000]), "USB testa Marlin nas baud rates atuais e segue para cada porta");
    Check(discoveredUsb.Count == 1 && discoveredUsb[0].Port == "COM3" && discoveredUsb[0].BaudRate == 250000, "USB identifica Marlin por resposta de firmware e para na primeira baud rate válida");
    Check(discoveredUsb[0].Firmware.Contains("Marlin", StringComparison.Ordinal) && discoveredUsb[0].PnpDeviceId == "USB\\VID_1234" && !discoveredUsb[0].RequiresCredentials, "resultado USB preserva metadados disponíveis e não exige credenciais");

    var canceledDiscovery = new CancellationTokenSource();
    canceledDiscovery.Cancel();
    var usbCancellationObserved = false;
    try { await usbDiscovery.ScanAsync(cancellationToken: canceledDiscovery.Token); }
    catch (OperationCanceledException) { usbCancellationObserved = true; }
    Check(usbCancellationObserved, "descoberta USB respeita cancelamento antes de enumerar portas");

    var ssdpCandidate = BambuSsdpDiscoveryService.ParseResponse(
        "HTTP/1.1 200 OK\r\nSERVER: Bambu Lab P1S\r\n\r\n<device><serialNumber>01P00A123456789</serialNumber><model>P1S</model></device>",
        "192.168.1.51");
    var parsedCandidate = ssdpCandidate ?? throw new InvalidOperationException("Candidato Bambu esperado no fixture SSDP.");
    Check(parsedCandidate.Serial == "01P00A123456789" && parsedCandidate.Model == "P1S" && parsedCandidate.Ip == "192.168.1.51", "SSDP C# reconhece Bambu e extrai serial e modelo do XML");
    Check(parsedCandidate.RequiredCredentials.SequenceEqual(["serial", "accessCode"]) && parsedCandidate.RequiresCredentials, "candidato Bambu mantém accessCode como segredo obrigatório informado pelo cliente");
    Check(BambuSsdpDiscoveryService.ParseResponse("HTTP/1.1 200 OK\r\nSERVER: Generic Device\r\n", "192.168.1.52") is null, "SSDP ignora dispositivos sem fingerprint Bambu");
    var headerCandidate = BambuSsdpDiscoveryService.ParseResponse("HTTP/1.1 200 OK\r\nServer: Bambu Lab A1\r\nSerial: A1SERIAL\r\nModel: A1\r\n", "192.168.1.53");
    var parsedHeaderCandidate = headerCandidate ?? throw new InvalidOperationException("Candidato Bambu esperado nos cabeçalhos SSDP.");
    Check(parsedHeaderCandidate.Serial == "A1SERIAL" && parsedHeaderCandidate.Model == "A1", "SSDP C# também extrai serial e modelo de cabeçalhos sem diferenciar caixa");

    var lanRange = NetworkDiscoveryService.GetHostRange("192.168.2.19", "255.255.255.0");
    Check(lanRange is { Start: "192.168.2.1", End: "192.168.2.254", Truncated: false, TotalHosts: 254 }, "scanner C# calcula hosts IPv4 sem incluir rede ou broadcast");
    var boundedRange = NetworkDiscoveryService.GetHostRange("10.0.4.8", "255.255.0.0", 4);
    Check(boundedRange is { Start: "10.0.0.1", End: "10.0.0.4", Truncated: true, TotalHosts: 65534 }, "scanner C# limita sub-redes grandes ao mesmo máximo configurável");
    Check(NetworkDiscoveryService.GetHostRange("192.168.1.2", "255.255.255.255") is null, "scanner C# ignora redes sem hosts disponíveis");

    var moonrakerProbe = new FakePrinterPortConnectProbe(new HashSet<int> { 7125 });
    using var moonrakerHttp = new HttpClient(new PrinterDiscoveryHttpHandler(request =>
        request.RequestUri?.AbsolutePath == "/server/info"
            ? new HttpResponseMessage(HttpStatusCode.OK) { Content = new StringContent("{\"result\":{\"hostname\":\"Klipper-Lab\"}}") }
            : new HttpResponseMessage(HttpStatusCode.NotFound)));
    using var networkScanner = new NetworkDiscoveryService(moonrakerProbe, moonrakerHttp,
        _ => Task.FromResult<IReadOnlyList<BambuNetworkCandidate>>([]));
    var moonrakerCandidate = await networkScanner.IdentifyPrinterAsync("192.168.2.2");
    Check(moonrakerCandidate is { Protocol: "moonraker", Name: "Klipper-Lab", Port: 7125, RequiresCredentials: false }, "HTTP fallback detecta Moonraker e preserva hostname e perfil sem segredo");

    var octoProbe = new FakePrinterPortConnectProbe(new HashSet<int> { 80 });
    using var octoHttp = new HttpClient(new PrinterDiscoveryHttpHandler(request =>
    {
        if (request.RequestUri?.AbsolutePath == "/server/info") return new HttpResponseMessage(HttpStatusCode.NotFound);
        var response = new HttpResponseMessage(HttpStatusCode.Unauthorized) { Content = new StringContent("{}") };
        response.Headers.Server.ParseAdd("OctoPrint");
        return response;
    }));
    using var octoScanner = new NetworkDiscoveryService(octoProbe, octoHttp,
        _ => Task.FromResult<IReadOnlyList<BambuNetworkCandidate>>([]));
    var octoCandidate = await octoScanner.IdentifyPrinterAsync("192.168.2.3");
    Check(octoCandidate is { Protocol: "octoprint", RequiresCredentials: true } && octoCandidate.RequiredCredentials.SequenceEqual(["apiKey"]), "detecção OctoPrint aceita 401 com fingerprint de servidor e exige API Key");

    var prusaProbe = new FakePrinterPortConnectProbe(new HashSet<int> { 5000 });
    using var prusaHttp = new HttpClient(new PrinterDiscoveryHttpHandler(request =>
        request.RequestUri?.AbsolutePath == "/server/info"
            ? new HttpResponseMessage(HttpStatusCode.NotFound)
            : new HttpResponseMessage(HttpStatusCode.OK) { Content = new StringContent("{\"server\":\"PrusaLink\"}") }));
    using var prusaScanner = new NetworkDiscoveryService(prusaProbe, prusaHttp,
        _ => Task.FromResult<IReadOnlyList<BambuNetworkCandidate>>([]));
    var prusaCandidate = await prusaScanner.IdentifyPrinterAsync("192.168.2.4");
    Check(prusaCandidate is { Protocol: "prusalink", Manufacturer: "Prusa", RequiresCredentials: true } && prusaCandidate.RequiredCredentials.SequenceEqual(["username", "password"]), "detecção PrusaLink mantém fabricante e campos de credencial atuais");

    var bambuProbe = new FakePrinterPortConnectProbe(new HashSet<int> { 8883 });
    using var unusedHttp = new HttpClient(new PrinterDiscoveryHttpHandler(_ => new HttpResponseMessage(HttpStatusCode.NotFound)));
    using var bambuScanner = new NetworkDiscoveryService(bambuProbe, unusedHttp,
        _ => Task.FromResult<IReadOnlyList<BambuNetworkCandidate>>([]));
    var bambuCandidate = await bambuScanner.IdentifyPrinterAsync("192.168.2.5");
    Check(bambuCandidate is null, "porta 8883 aberta sem resposta SSDP nao classifica outro servico como Bambu");

    Check(PrinterDestinationPolicy.IsAllowed("octoprint", "10.12.1.5", 80) &&
        PrinterDestinationPolicy.IsAllowed("moonraker", "100.64.20.1", 7125) &&
        PrinterDestinationPolicy.IsAllowed("prusalink", "169.254.1.8", 5000) &&
        !PrinterDestinationPolicy.IsAllowed("octoprint", "8.8.8.8", 80) &&
        !PrinterDestinationPolicy.IsAllowed("octoprint", "127.0.0.1", 80) &&
        !PrinterDestinationPolicy.IsAllowed("octoprint", "169.254.169.254", 80) &&
        !PrinterDestinationPolicy.IsAllowed("octoprint", "10.12.1.5", 8883) &&
        !PrinterDestinationPolicy.IsAllowed("octoprint", "printer.local", 80),
        "politica de destino permite LAN e VPN privada e rejeita endereco externo, hostname e porta incompatível");

    var rejectedDestinationRequests = 0;
    using var rejectedDestinationHttp = new HttpClient(new PrinterDiscoveryHttpHandler(_ =>
    {
        rejectedDestinationRequests++;
        return new HttpResponseMessage(HttpStatusCode.OK) { Content = new StringContent("{}") };
    }));
    using var rejectedDestinationAdapter = new HttpPrinterAdapterService(rejectedDestinationHttp);
    var publicPrinterRejected = false;
    try
    {
        await rejectedDestinationAdapter.ConnectAsync(new NetworkPrinterDescriptor("octoprint", "8.8.8.8", 80),
            new Dictionary<string, string?> { ["apiKey"] = "must-not-leave-agent" });
    }
    catch (InvalidDataException) { publicPrinterRejected = true; }
    Check(publicPrinterRejected && rejectedDestinationRequests == 0,
        "adapter HTTP rejeita destino externo antes de enviar credencial ou iniciar request");

    var subnetProbe = new FakePrinterPortConnectProbe(new HashSet<int> { 7125 }, host => host == "192.168.2.2");
    using var subnetHttp = new HttpClient(new PrinterDiscoveryHttpHandler(request =>
        request.RequestUri?.AbsolutePath == "/server/info"
            ? new HttpResponseMessage(HttpStatusCode.OK) { Content = new StringContent("{\"result\":{\"hostname\":\"Klipper-Test\"}}") }
            : new HttpResponseMessage(HttpStatusCode.NotFound)));
    using var subnetScanner = new NetworkDiscoveryService(subnetProbe, subnetHttp,
        _ => Task.FromResult<IReadOnlyList<BambuNetworkCandidate>>([]));
    var discoveredOnLan = await subnetScanner.ScanAsync([new LocalIpv4Network("fixture", "192.168.2.1", "255.255.255.252")]);
    Check(discoveredOnLan.Printers.Single().Ip == "192.168.2.2" && subnetProbe.Attempts.All(attempt => attempt.Host != "192.168.2.1"), "scan em lotes ignora o próprio PC e descobre impressora na sub-rede fixture");

    using var mockScanner = new NetworkDiscoveryService(new FakePrinterPortConnectProbe(new HashSet<int>()), new HttpClient(new PrinterDiscoveryHttpHandler(_ => new HttpResponseMessage(HttpStatusCode.NotFound))),
        _ => Task.FromResult<IReadOnlyList<BambuNetworkCandidate>>([]));
    var mockResult = await mockScanner.ScanAsync([], environment: new Dictionary<string, string?>
    {
        ["FILA_AGENT_ENVIRONMENT"] = "DEVELOPMENT",
        ["FILA_AGENT_DEV_MOCK_BAMBU"] = "true"
    });
    Check(mockResult.Printers.Single() is { Mock: true, Ip: "192.168.2.250", RequiresCredentials: false }, "mock Bambu só entra quando DEVELOPMENT e variável nova de mock estão habilitados");

    var bambuUploadEvents = new List<string>();
    var bambuMqttFactory = new FakeBambuMqttClientFactory(events: bambuUploadEvents);
    var bambuUploader = new FakeBambuFtpsUploader(bambuUploadEvents);
    var bambuAdapter = new BambuPrinterAdapterService(bambuMqttFactory, bambuUploader,
        new Dictionary<string, string?> { ["FILA_AGENT_ENVIRONMENT"] = "PRODUCTION" });
    var bambuDescriptor = new BambuPrinterDescriptor("192.168.2.50", "PFTESTP1S0001", Name: "P1S fixture", BambuRemoteDirectory: "/cache");
    var bambuConnection = await bambuAdapter.ConnectAsync(bambuDescriptor, "LAN-SECRET-FIXTURE");
    var bambuMqtt = bambuMqttFactory.Clients.Single();
    Check(bambuMqtt.Options is { Ip: "192.168.2.50", Port: 8883, Serial: "PFTESTP1S0001", AccessCode: "LAN-SECRET-FIXTURE", KeepAlive: var keepAlive } && keepAlive == TimeSpan.FromSeconds(60) && bambuMqtt.IsConnected,
        "Bambu C# autentica MQTT com IP, porta, serial, LAN Access Code e keepalive atuais");
    Check(bambuMqtt.Subscriptions.SequenceEqual([("device/PFTESTP1S0001/report", 0)]) && bambuMqtt.Options!.ClientId.StartsWith("fila-agent-", StringComparison.Ordinal),
        "Bambu C# assina o tópico report em QoS 0 e usa client ID da nova marca");
    bambuMqtt.Emit("{\"print\":{\"command\":\"push_status\",\"msg\":1,\"gcode_state\":\"RUNNING\"}}");
    Check(bambuConnection.LastStatus is null, "Bambu ignora delta recebido antes do snapshot completo");
    bambuMqtt.OnPushAll = () => bambuMqtt.Emit("{\"print\":{\"command\":\"push_status\",\"msg\":0,\"bed_temper\":60}}");
    var bambuStatus = await bambuAdapter.GetStatusAsync(bambuConnection);
    Check(bambuStatus is { State: "RUNNING" }, "Bambu aguarda status com estado quando o primeiro pushall e incompleto");
    Check(bambuMqtt.Published[^1] is { Topic: "device/PFTESTP1S0001/request", Qos: 0 } && bambuMqtt.Published[^1].Payload.Contains("\"pushall\"", StringComparison.Ordinal),
        "Bambu C# solicita pushall no tópico request em QoS 0");
    Check(bambuStatus is { Connected: true, Protocol: "bambu", State: "RUNNING", Progress: 34, RemainingMinutes: 18, ActualPrintSeconds: 72, ActualFilamentGrams: 4.2, ActualFilamentMillimeters: 1340, CurrentLayer: 12, TotalLayers: 90, NozzleTemperature: 211, NozzleTargetTemperature: 220, BedTemperature: 61, BedTargetTemperature: 65, File: "fixture.3mf" } && bambuConnection.LastStatus == bambuStatus,
        "Bambu C# normaliza status, métricas e temperaturas e mantém o último evento de telemetria");
    bambuMqtt.OnPushAll = () => bambuMqtt.Emit("{\"print\":{\"command\":\"push_status\",\"msg\":1,\"bed_temper\":50}}");
    var refreshedBambuStatus = await bambuAdapter.GetStatusAsync(bambuConnection);
    Check(refreshedBambuStatus is { State: "RUNNING", BedTemperature: 61 }, "consulta Bambu aguarda full quando delta de base anterior chega antes da resposta");
    bambuMqtt.OnPushAll = null;
    using (var cancelBambuQuery = new CancellationTokenSource())
    {
        bambuMqtt.OnPushAll = () => { cancelBambuQuery.Cancel(); throw new OperationCanceledException("LAN-SECRET-FIXTURE", new Exception("LAN-SECRET-FIXTURE"), cancelBambuQuery.Token); };
        var queryCancelled = false;
        try { await bambuAdapter.GetStatusAsync(bambuConnection, cancelBambuQuery.Token); }
        catch (OperationCanceledException error) { queryCancelled = error.CancellationToken == cancelBambuQuery.Token && error.InnerException is null && !error.ToString().Contains("LAN-SECRET-FIXTURE", StringComparison.Ordinal); }
        Check(queryCancelled, "consulta Bambu preserva cancelamento durante publicacao MQTT");
        bambuMqtt.OnPushAll = null;
    }
    bambuMqtt.OnPushAll = () => throw new OperationCanceledException("LAN-SECRET-FIXTURE");
    var unexpectedCancelRedacted = false;
    try { await bambuAdapter.GetStatusAsync(bambuConnection); }
    catch (InvalidOperationException error) { unexpectedCancelRedacted = !error.ToString().Contains("LAN-SECRET-FIXTURE", StringComparison.Ordinal); }
    Check(unexpectedCancelRedacted, "cancelamento MQTT nao solicitado permanece erro redigido");
    bambuMqtt.OnPushAll = null;
    bambuMqtt.Emit("{\"print\":{\"command\":\"push_status\",\"msg\":0,\"gcode_state\":\"RUNNING\",\"mc_percent\":25,\"bed_temper\":60,\"ams\":{\"tray\":[{\"id\":1,\"color\":\"red\"},{\"id\":2,\"color\":\"green\"}],\"system\":{\"enabled\":true,\"mode\":\"AMS\"}}}}");
    var fullBambuStatus = bambuConnection.LastStatus;
    bambuMqtt.Emit("{\"print\":{\"command\":\"push_status\",\"msg\":0,\"bed_temper\":59}}");
    Check(bambuConnection.LastStatus == fullBambuStatus, "Bambu preserva o ultimo status observado quando chega um relatorio completo sem estado");
    bambuMqtt.Emit("{\"print\":{\"command\":\"push_status\",\"msg\":1,\"gcode_state\":\"FINISH\"}}");
    Check(bambuConnection.LastStatus == fullBambuStatus, "Bambu nao mescla delta com base anterior apos novo snapshot incompleto");
    bambuMqtt.Emit("{\"print\":{\"command\":\"push_status\",\"msg\":0,\"gcode_state\":\"RUNNING\",\"mc_percent\":25,\"bed_temper\":60,\"ams\":{\"tray\":[{\"id\":1,\"color\":\"red\"},{\"id\":2,\"color\":\"green\"}],\"system\":{\"enabled\":true,\"mode\":\"AMS\"}}}}");
    fullBambuStatus = bambuConnection.LastStatus;
    bambuMqtt.Emit("{\"info\":{\"command\":\"get_version\",\"module\":[]}}");
    Check(bambuConnection.LastStatus == fullBambuStatus && fullBambuStatus is { State: "RUNNING", Progress: 25, BedTemperature: 60 },
        "Bambu ignores info package without print object and preserves telemetry snapshot");
    bambuMqtt.Emit("{\"print\":{\"command\":\"push_status\",\"msg\":1,\"bed_temper\":61,\"ams\":{\"tray\":[{\"id\":2,\"color\":\"blue\"}],\"system\":{\"enabled\":false}}}}");
    var mergedBambuStatus = bambuConnection.LastStatus;
    Check(mergedBambuStatus is { State: "RUNNING", Progress: 25, RemainingMinutes: null, BedTemperature: 61 } &&
        mergedBambuStatus.Raw.GetProperty("print").GetProperty("ams").GetProperty("tray").GetArrayLength() == 1 &&
        mergedBambuStatus.Raw.GetProperty("print").GetProperty("ams").GetProperty("tray")[0].GetProperty("color").GetString() == "blue" &&
        mergedBambuStatus.Raw.GetProperty("print").GetProperty("ams").GetProperty("system").GetProperty("enabled").GetBoolean() == false,
        "Bambu mescla delta com snapshot sem perder campos e objetos aninhados não alterados");
    Check(mergedBambuStatus.Raw.GetProperty("print").GetProperty("ams").GetProperty("system").GetProperty("mode").GetString() == "AMS",
        "Bambu preserves nested properties omitted from a delta");
    bambuMqtt.Emit("{\"print\":{\"command\":\"push_status\",\"msg\":2,\"bed_temper\":60}}");
    Check(bambuConnection.LastStatus == mergedBambuStatus, "Bambu ignora tipo de mensagem push_status desconhecido");
    bambuMqtt.Emit("{\"print\":{\"command\":\"push_status\",\"msg\":1,\"gcode_state\":\"FINISH\"}}");
    Check(bambuConnection.LastStatus == mergedBambuStatus, "Bambu descarta deltas até receber novo snapshot após tipo desconhecido");
    bambuMqtt.Emit("{\"print\":{\"command\":\"project_file\",\"gcode_state\":\"FINISH\"}}");
    Check(bambuConnection.LastStatus?.State == "RUNNING", "Bambu ignora resposta de comando que contem estado anterior");
    bambuMqtt.Emit("{\"print\":{\"command\":\"push_status\",\"gcode_state\":\"PAUSE\"}}");
    Check(bambuConnection.LastStatus?.State == "PAUSE", "Bambu aceita telemetria push_status com estado");
    bambuMqtt.Emit("{\"print\":{\"command\":\"push_status\",\"msg\":0,\"print_status\":\"PAUSE\"}}");
    Check(bambuConnection.LastStatus?.State == "PAUSE", "Bambu aceita print_status textual como estado alternativo");
    bambuMqtt.Emit("{\"print\":{\"command\":\"push_status\",\"msg\":0,\"gcode_state\":\"  \",\"print_status\":\"RUNNING\"}}");
    Check(bambuConnection.LastStatus?.State == "RUNNING", "Bambu usa estado alternativo quando gcode_state esta vazio");
    bambuMqtt.Emit("{\"print\":{\"command\":\"push_status\",\"msg\":0,\"gcode_state\":42,\"print_status\":\"PAUSE\"}}");
    Check(bambuConnection.LastStatus?.State == "PAUSE", "Bambu usa estado alternativo quando gcode_state nao e texto");
    bambuMqtt.Emit("{\"print\":{\"command\":\"push_status\",\"msg\":0,\"gcode_state\":\"RUNNING\",\"print_status\":\"PAUSE\"}}");
    Check(bambuConnection.LastStatus?.State == "RUNNING", "Bambu preserva prioridade de gcode_state valido");
    var beforeConflictingDelta = bambuConnection.LastStatus;
    bambuMqtt.Emit("{\"print\":{\"command\":\"push_status\",\"msg\":1,\"print_status\":\"FINISH\"}}");
    Check(bambuConnection.LastStatus == beforeConflictingDelta, "Bambu nao publica estado herdado diante de delta alternativo conflitante");
    bambuMqtt.Emit("{\"print\":{\"command\":\"push_status\",\"msg\":1,\"gcode_state\":\"FINISH\"}}");
    Check(bambuConnection.LastStatus == beforeConflictingDelta, "Bambu descarta deltas apos conflito ate novo full");
    bambuMqtt.Emit("{\"print\":{\"command\":\"push_status\",\"msg\":0,\"gcode_state\":\"RUNNING\"}}");
    bambuMqtt.Emit("{\"print\":{\"command\":\"push_status\",\"msg\":1,\"bed_temper\":62}}");
    Check(bambuConnection.LastStatus is { State: "RUNNING", BedTemperature: 62 }, "Bambu retoma deltas normais apos novo full");
    bambuMqtt.Emit("{\"print\":{\"command\":\"push_status\",\"msg\":0,\"gcode_state\":\"FINISH\"}}");
    var beforeReverseConflict = bambuConnection.LastStatus;
    bambuMqtt.Emit("{\"print\":{\"command\":\"push_status\",\"msg\":1,\"print_status\":\"RUNNING\"}}");
    Check(bambuConnection.LastStatus == beforeReverseConflict, "Bambu nao republica terminal herdado em conflito inverso");
    bambuMqtt.Emit("{\"print\":{\"command\":\"push_status\",\"msg\":0,\"print_status\":\"RUNNING\"}}");
    bambuMqtt.Emit("{\"print\":{\"command\":\"push_status\",\"msg\":1,\"print_status\":\"PAUSE\"}}");
    Check(bambuConnection.LastStatus?.State == "PAUSE", "Bambu preserva deltas da base com estado alternativo");
    bambuMqtt.Emit("{\"print\":{\"command\":\"push_status\",\"msg\":1,\"gcode_state\":\"RUNNING\"}}");
    Check(bambuConnection.LastStatus?.State == "RUNNING", "Bambu aceita gcode_state atualizado sobre base alternativa");
    foreach (var invalidState in new[] { "null", "42", "false", "\"  \"" })
    {
        bambuMqtt.Emit("{\"print\":{\"command\":\"push_status\",\"msg\":0,\"gcode_state\":\"RUNNING\",\"print_status\":\"FINISH\"}}");
        var beforeInvalidDelta = bambuConnection.LastStatus;
        bambuMqtt.Emit($"{{\"print\":{{\"command\":\"push_status\",\"msg\":1,\"gcode_state\":{invalidState}}}}}");
        Check(bambuConnection.LastStatus == beforeInvalidDelta, "Bambu nao promove estado herdado apos delta explicitamente invalido");
    }
    bambuMqtt.Emit("{\"print\":{\"command\":\"push_status\",\"msg\":0,\"gcode_state\":\"RUNNING\"}}");
    bambuMqtt.Emit("{\"print\":{\"command\":\"push_status\",\"msg\":1,\"gcode_state\":null,\"print_status\":\"PAUSE\"}}");
    Check(bambuConnection.LastStatus?.State == "PAUSE", "Bambu aceita alternativa valida explicitamente recebida com primario invalido");
    bambuMqtt.Emit("{\"print\":{\"command\":\"push_status\",\"msg\":0,\"gcode_state\":\"FINISH\"}}");
    var beforeInvalidAlternate = bambuConnection.LastStatus;
    bambuMqtt.Emit("{\"print\":{\"command\":\"push_status\",\"msg\":1,\"print_status\":null}}");
    Check(bambuConnection.LastStatus == beforeInvalidAlternate, "Bambu nao republica terminal quando alternativa recebida e invalida");
    var lastValidBambuStatus = bambuConnection.LastStatus;
    bambuMqtt.Emit("{\"print\":{\"command\":\"push_status\",\"msg\":0,\"gcode_state\":false,\"print_status\":\"  \"}}");
    Check(bambuConnection.LastStatus == lastValidBambuStatus, "Bambu ignora snapshot com ambos estados invalidos");
    await bambuAdapter.PauseAsync(bambuConnection);
    await bambuAdapter.ResumeAsync(bambuConnection);
    await bambuAdapter.CancelAsync(bambuConnection);
    var bambuControlPayloads = bambuMqtt.Published.TakeLast(3).Select(message => JsonDocument.Parse(message.Payload).RootElement.GetProperty("print").GetProperty("command").GetString()).ToArray();
    Check(bambuControlPayloads.SequenceEqual(["pause", "resume", "stop"]) && bambuMqtt.Published.TakeLast(3).All(message => message.Qos == 1),
        "Bambu C# preserva pause/resume/stop com QoS 1");

    var bambuFilePath = Path.Combine(tempRoot, "peca teste.3mf");
    await File.WriteAllTextAsync(bambuFilePath, "fixture 3mf");
    using var bambuProfileDocument = JsonDocument.Parse("{\"plateIndex\":2,\"useAms\":false,\"ams_mapping\":[{\"ams\":0,\"tray\":1}],\"timelapse\":true,\"flowCalibration\":false,\"bedLeveling\":true,\"layerInspect\":false,\"vibrationCalibration\":true}");
    bambuUploadEvents.Clear();
    bambuMqtt.OnStartPublish = () =>
    {
        using var request = JsonDocument.Parse(bambuMqtt.Published[^1].Payload);
        var sequenceId = request.RootElement.GetProperty("print").GetProperty("sequence_id").GetString();
        bambuMqtt.Emit($"{{\"print\":{{\"command\":\"project_file\",\"sequence_id\":\"{sequenceId}\",\"result\":\"success\"}}}}");
    };
    var bambuPrint = await bambuAdapter.StartPrintAsync(bambuConnection, new BambuPrintJob(
        new BambuPrintFile(bambuFilePath, "peça teste.3mf", "3mf"),
        Title: "Peça de teste",
        PrintProfile: bambuProfileDocument.RootElement));
    var bambuProjectMessage = JsonDocument.Parse(bambuMqtt.Published[^1].Payload);
    var bambuPrintPayload = bambuProjectMessage.RootElement.GetProperty("print");
    var bambuUpload = bambuUploader.Uploads.Single();
    Check(bambuUpload is { Ip: "192.168.2.50", Serial: "PFTESTP1S0001", Port: 990, AccessCode: "LAN-SECRET-FIXTURE", LocalPath: var uploadedPath, RemotePath: "/cache/pe_a_teste.gcode.3mf" } && uploadedPath == Path.GetFullPath(bambuFilePath) && bambuUploadEvents.SequenceEqual(["upload", "publish"]),
        "Bambu C# valida a identidade serial também no FTPS antes de iniciar impressão");
    Check(bambuPrint is { Success: true, Started: false, StartConfirmation: "unconfirmed", Uploaded: true, Command: "project_file", RemotePath: "/cache/pe_a_teste.gcode.3mf" } && bambuPrintPayload.GetProperty("url").GetString() == "ftp:///cache/pe_a_teste.gcode.3mf" && bambuPrintPayload.GetProperty("param").GetString() == "Metadata/plate_2.gcode" && bambuPrintPayload.GetProperty("subtask_name").GetString() == "Peça de teste",
        "Bambu C# conserva o payload project_file, plate e nome da tarefa atuais");
    Check(!bambuPrintPayload.GetProperty("use_ams").GetBoolean() && bambuPrintPayload.GetProperty("ams_mapping").GetArrayLength() == 1 && bambuPrintPayload.GetProperty("timelapse").GetBoolean() && !bambuPrintPayload.GetProperty("flow_cali").GetBoolean() && bambuPrintPayload.GetProperty("bed_leveling").GetBoolean() && !bambuPrintPayload.GetProperty("layer_inspect").GetBoolean() && bambuPrintPayload.GetProperty("vibration_cali").GetBoolean() && !bambuProjectMessage.RootElement.GetRawText().Contains("LAN-SECRET-FIXTURE", StringComparison.Ordinal),
        "Bambu C# mantém opções de AMS/calibração e nunca envia o Access Code no payload MQTT");
    bambuMqtt.OnStartPublish = () =>
    {
        using var request = JsonDocument.Parse(bambuMqtt.Published[^1].Payload);
        bambuMqtt.Emit("{\"print\":{\"command\":\"project_file\",\"sequence_id\":\"stale-id\",\"result\":\"FAIL\"}}");
        bambuMqtt.Emit("{\"print\":{\"command\":\"project_file\",\"result\":\"FAIL\"}}");
    };
    var bambuUnmatchedStart = await bambuAdapter.StartPrintAsync(bambuConnection, new BambuPrintJob(
        new BambuPrintFile(bambuFilePath, "peca teste.3mf", "3mf"), Title: "Peça sem ACK correlacionado"));
    Check(bambuUnmatchedStart is { Success: true, Started: false, StartConfirmation: "unconfirmed" },
        "Bambu mantém início incerto para FAIL antigo ou sem sequence_id correspondente");

    bambuMqtt.OnStartPublish = () =>
    {
        using var request = JsonDocument.Parse(bambuMqtt.Published[^1].Payload);
        var sequenceId = request.RootElement.GetProperty("print").GetProperty("sequence_id").GetString();
        bambuMqtt.Emit($"{{\"print\":{{\"command\":\"project_file\",\"sequence_id\":\"{sequenceId}\",\"result\":\"FAIL\"}}}}");
    };
    var bambuExplicitStartFailure = string.Empty;
    try
    {
        await bambuAdapter.StartPrintAsync(bambuConnection, new BambuPrintJob(
            new BambuPrintFile(bambuFilePath, "peca teste.3mf", "3mf"), Title: "Peça de teste"));
    }
    catch (InvalidOperationException error) { bambuExplicitStartFailure = error.Message; }
    Check(bambuExplicitStartFailure.Contains("Bambu rejeitou", StringComparison.Ordinal),
        "Bambu só transforma FAIL de project_file com sequence_id correspondente em falha explícita");
    await bambuAdapter.DisconnectAsync(bambuConnection);
    Check(!bambuConnection.Connected && !bambuMqtt.IsConnected && bambuMqtt.Disposed,
        "Bambu C# remove o listener e fecha a sessão MQTT ao desconectar");

    var bambuFailureFactory = new FakeBambuMqttClientFactory(connectError: new IOException("connection failed with secret LAN-SECRET-FAIL"));
    var bambuFailureAdapter = new BambuPrinterAdapterService(bambuFailureFactory, bambuUploader,
        new Dictionary<string, string?> { ["FILA_AGENT_ENVIRONMENT"] = "PRODUCTION" });
    var bambuFailureMessage = string.Empty;
    try { await bambuFailureAdapter.ConnectAsync(bambuDescriptor, "LAN-SECRET-FAIL"); }
    catch (InvalidOperationException error) { bambuFailureMessage = error.Message; }
    Check(bambuFailureFactory.Clients.Single().Disposed && bambuFailureMessage.Contains("***", StringComparison.Ordinal) && !bambuFailureMessage.Contains("LAN-SECRET-FAIL", StringComparison.Ordinal),
        "falha de autenticação Bambu fecha MQTT e remove o Access Code da mensagem de erro");

    var mockBambuAdapter = new BambuPrinterAdapterService(new FakeBambuMqttClientFactory(), bambuUploader,
        new Dictionary<string, string?> { ["FILA_AGENT_ENVIRONMENT"] = "DEVELOPMENT", ["FILA_AGENT_DEV_MOCK_BAMBU"] = "true" });
    var mockBambuConnection = await mockBambuAdapter.ConnectAsync(bambuDescriptor with { Mock = true }, "MOCK-ONLY-SECRET");
    await mockBambuAdapter.PauseAsync(mockBambuConnection);
    Check(mockBambuConnection.Mock && mockBambuConnection.LastStatus is null && (await mockBambuAdapter.GetStatusAsync(mockBambuConnection)).State == "PAUSE",
        "mock Bambu só substitui MQTT quando ambiente e flag de desenvolvimento estão habilitados");

    var reconnectDirectory = Path.Combine(tempRoot, "printer-reconnect");
    using var reconnectCredentialStore = new AgentPrinterCredentialStore(reconnectDirectory, protector, credentialUser);
    var reconnectPrinter = new PrinterCredentialIdentity("bambu", "10.70.0.40", 8883, "RECONNECT-SERIAL");
    await reconnectCredentialStore.SaveAsync(reconnectPrinter,
        new Dictionary<string, string?> { ["accessCode"] = "RECONNECT-LAN-CODE", ["serial"] = "RECONNECT-SERIAL" });
    var reconnectApiHandler = new PrinterAdapterHttpHandler(request => request.Uri.AbsolutePath switch
    {
        "/api/agents/printers/reconnect" => JsonResponse("{\"printers\":[{\"id\":\"printer-9\",\"protocol\":\"bambu\",\"connectionType\":\"network\",\"name\":\"P1S fixture\",\"manufacturer\":\"Bambu Lab\",\"model\":\"P1S\",\"serial\":\"RECONNECT-SERIAL\",\"ip\":\"10.70.0.40\",\"port\":8883}] }"),
        _ => JsonResponse("{}")
    });
    using (var reconnectHttp = new HttpClient(reconnectApiHandler))
    using (var reconnectCloud = new AgentCloudClient(new Uri("https://api.fixture/"), reconnectHttp))
    {
        var reconnectMqttFactory = new FakeBambuMqttClientFactory();
        var reconnectBambuAdapter = new BambuPrinterAdapterService(reconnectMqttFactory, bambuUploader,
            new Dictionary<string, string?> { ["FILA_AGENT_ENVIRONMENT"] = "PRODUCTION" });
        await using (var connectionManager = new AgentPrinterConnectionManager(reconnectCloud, reconnectCredentialStore, bambu: reconnectBambuAdapter))
        {
            var restored = await connectionManager.RestoreRegisteredPrintersAsync(credentials);
            var mqttSession = reconnectMqttFactory.Clients.Single();
            Check(restored is { Requested: 1, Connected: 1 } && connectionManager.ActiveConnectionCount == 1 &&
                mqttSession.Options?.AccessCode == "RECONNECT-LAN-CODE" && reconnectApiHandler.Requests.Single().GetHeader("x-agent-secret") == credentials.AgentSecret,
                "runtime C# restaura impressora registrada e usa Access Code local cifrado, sem recebê-lo da API");

            using var reconnectPrinterJson = JsonDocument.Parse("{\"protocol\":\"bambu\",\"connectionType\":\"network\",\"serial\":\"RECONNECT-SERIAL\",\"ip\":\"10.70.0.40\",\"port\":8883}");
            var reused = await connectionManager.ConnectAsync(credentials, AgentPrinterDescriptor.FromJson(reconnectPrinterJson.RootElement));
            Check(reused.Reused && reconnectMqttFactory.Clients.Count == 1,
                "conexao C# ativa por serial e reutilizada sem abrir uma segunda sessao MQTT");
            Check(await connectionManager.DisconnectAsync(AgentPrinterDescriptor.FromJson(reconnectPrinterJson.RootElement)) &&
                connectionManager.ActiveConnectionCount == 0 && mqttSession.Disposed,
                "runtime C# fecha a sessao MQTT restaurada ao desconectar");
        }

        await reconnectCredentialStore.ClearAsync(reconnectPrinter);
        var noCredentialFactory = new FakeBambuMqttClientFactory();
        var noCredentialAdapter = new BambuPrinterAdapterService(noCredentialFactory, bambuUploader,
            new Dictionary<string, string?> { ["FILA_AGENT_ENVIRONMENT"] = "PRODUCTION" });
        await using var noCredentialManager = new AgentPrinterConnectionManager(reconnectCloud, reconnectCredentialStore, bambu: noCredentialAdapter);
        var withoutCode = await noCredentialManager.RestoreRegisteredPrintersAsync(credentials);
        Check(withoutCode is { Requested: 1, Connected: 0 } && noCredentialFactory.Clients.Count == 0 &&
            withoutCode.Outcomes.Single().Error?.Contains("Access Code", StringComparison.OrdinalIgnoreCase) == true,
            "reconexao Bambu sem segredo salvo falha com clareza e nao tenta descobrir nem adivinhar o LAN Access Code");
    }

    var marlinFactory = new FakeMarlinSerialChannelFactory();
    var marlin = new MarlinSerialAdapterService(marlinFactory, startupDelay: TimeSpan.Zero,
        commandTimeout: TimeSpan.FromSeconds(1), printLineTimeout: TimeSpan.FromSeconds(1), pausePollInterval: TimeSpan.FromMilliseconds(5));
    var marlinConnection = await marlin.ConnectAsync(new MarlinPrinterDescriptor("COM9", 250000, "Ender de teste", "Maker"));
    Check(marlinConnection.Firmware.Contains("Marlin 2.1.2", StringComparison.Ordinal) && marlinFactory.Channels[0].Commands.SequenceEqual(["M115"]), "Marlin C# conecta na baud rate configurada e consulta firmware com M115");
    var marlinStatus = await marlin.GetStatusAsync(marlinConnection);
    Check(marlinStatus.State == "CONNECTED" && marlinStatus.NozzleTemperature == 210 && marlinStatus.NozzleTargetTemperature == 220 && marlinStatus.BedTemperature == 60 && marlinStatus.BedTargetTemperature == 65, "Marlin C# consulta e normaliza temperaturas por M105");
    Check(marlinStatus.X == 1 && marlinStatus.Y == 2 && marlinStatus.Z == 3 && marlinStatus.Lines.Any(line => line.Contains("X:1", StringComparison.Ordinal)), "Marlin C# lê posição por M114 e mantém linhas de diagnóstico");

    var marlinGcodePath = Path.Combine(tempRoot, "marlin-test.gcode");
    await File.WriteAllTextAsync(marlinGcodePath, "; comment only\nG28 ; home\n\n  M104 S210  \nM140 S60\n");
    var marlinStart = await marlin.StartPrintAsync(marlinConnection, marlinGcodePath);
    var marlinChannel = marlinFactory.Channels[0];
    await marlinChannel.FirstPrintCommandStarted.Task.WaitAsync(TimeSpan.FromSeconds(2));
    await marlin.PauseAsync(marlinConnection);
    marlinChannel.ReleaseFirstPrintCommand();
    await Task.Delay(40);
    Check(marlinStart is { Started: true, Background: true, TotalCommands: 3 } && !marlinChannel.Commands.Contains("M104 S210"), "Marlin C# filtra comentários, começa em background e segura o G-code enquanto pausado");
    await marlin.ResumeAsync(marlinConnection);
    await marlinConnection.ActivePrintCompletion!.WaitAsync(TimeSpan.FromSeconds(2));
    var completedMarlin = await marlin.GetStatusAsync(marlinConnection);
    var streamedCommands = marlinChannel.Commands.Where(command => command is "G28" or "M104 S210" or "M140 S60").ToArray();
    Check(completedMarlin.ActivePrint is { Status: "completed", Progress: 100, SentCommands: 3 } && streamedCommands.SequenceEqual(["G28", "M104 S210", "M140 S60"]), "Marlin C# retoma o streaming, confirma cada comando e conclui com progresso integral");
    await marlin.PauseAsync(marlinConnection);
    await marlin.ResumeAsync(marlinConnection);
    await marlin.CancelAsync(marlinConnection);
    Check(marlinChannel.Commands.TakeLast(3).SequenceEqual(["M25", "M24", "M524"]), "Marlin C# usa M25/M24/M524 quando não há streaming local ativo");

    var invalidMarlinFile = Path.Combine(tempRoot, "not-gcode.3mf");
    await File.WriteAllTextAsync(invalidMarlinFile, "fixture");
    var invalidMarlinFormatRejected = false;
    try { await marlin.StartPrintAsync(marlinConnection, invalidMarlinFile); }
    catch (InvalidOperationException) { invalidMarlinFormatRejected = true; }
    Check(invalidMarlinFormatRejected, "Marlin C# rejeita entrada 3MF sem G-code fatiado");

    var cancelConnection = await marlin.ConnectAsync(new MarlinPrinterDescriptor("COM10"));
    var cancelChannel = marlinFactory.Channels[1];
    await marlin.StartPrintAsync(cancelConnection, marlinGcodePath);
    await cancelChannel.FirstPrintCommandStarted.Task.WaitAsync(TimeSpan.FromSeconds(2));
    var marlinCancel = await marlin.CancelAsync(cancelConnection);
    cancelChannel.ReleaseFirstPrintCommand();
    await cancelConnection.ActivePrintCompletion!.WaitAsync(TimeSpan.FromSeconds(2));
    var cancelledMarlin = await marlin.GetStatusAsync(cancelConnection);
    Check(marlinCancel.Cancelled && cancelChannel.RawCommands.Contains("M410") && cancelledMarlin.ActivePrint?.Status == "cancelled" && !cancelChannel.Commands.Contains("M104 S210"), "Marlin C# interrompe streaming ativo com parada rápida M410");
    await marlin.DisconnectAsync(marlinConnection);
    await marlin.DisconnectAsync(cancelConnection);
    Check(!marlinConnection.Connected && !marlinFactory.Channels[0].IsOpen, "Marlin C# fecha a porta serial ao desconectar");

    var gcodePath = Path.Combine(tempRoot, "fila test.gcode");
    await File.WriteAllTextAsync(gcodePath, "; fixture G-code\nG28\nM104 S210\n");

    var octoHandler = new PrinterAdapterHttpHandler(request => request.Uri.AbsolutePath switch
    {
        "/api/version" => JsonResponse("{\"api\":\"1.1\"}"),
        "/api/job" when request.Method == HttpMethod.Get => JsonResponse("{\"state\":\"Printing\",\"progress\":{\"completion\":57.5,\"printTimeLeft\":90,\"printTime\":30},\"job\":{\"file\":{\"name\":\"fila test.gcode\"},\"filamentUsed\":12,\"filamentUsedMm\":1200}}"),
        "/api/printer" => JsonResponse("{\"temperature\":{\"tool0\":{\"actual\":210,\"target\":220},\"bed\":{\"actual\":60,\"target\":65}}}"),
        "/api/files/local" => JsonResponse("{\"effectivePrint\":true}"),
        _ => JsonResponse("{\"ok\":true}")
    });
    using (var octoAdapterHttp = new HttpClient(octoHandler))
    using (var octo = new HttpPrinterAdapterService(octoAdapterHttp))
    {
        var octoConnection = await octo.ConnectAsync(new NetworkPrinterDescriptor("octoprint", "192.168.2.20"),
            new Dictionary<string, string?> { ["apiKey"] = "octo-test-key" });
        Check(octoConnection.Connected && octoConnection.VersionOrInfo.GetProperty("api").GetString() == "1.1" && octoHandler.Requests.Last().GetHeader("X-Api-Key") == "octo-test-key", "OctoPrint C# conecta pela rota e API Key atuais");
        var octoStatus = await octo.GetStatusAsync(octoConnection);
        Check(octoStatus.State == "Printing" && octoStatus.Progress == 57.5 && octoStatus.RemainingMinutes == 2 && octoStatus.NozzleTemperature == 210 && octoStatus.File == "fila test.gcode", "OctoPrint C# normaliza status, progresso, temperatura e arquivo");
        var octoStart = await octo.StartPrintAsync(octoConnection, gcodePath);
        var octoUpload = octoHandler.Requests.Last();
        Check(!octoStart.Started && octoStart.StartConfirmation == "unconfirmed" && octoUpload.Method == HttpMethod.Post && octoUpload.Uri.AbsolutePath == "/api/files/local" && octoUpload.GetHeader("X-Api-Key") == "octo-test-key" && octoUpload.Body.Contains("select", StringComparison.Ordinal) && octoUpload.Body.Contains("print", StringComparison.Ordinal) && octoUpload.Body.Contains("M104 S210", StringComparison.Ordinal), "OctoPrint envia G-code sem tratar effectivePrint como confirmação física");
        await octo.PauseAsync(octoConnection);
        Check(octoHandler.Requests.Last() is { Method: var pauseMethod, Uri.AbsolutePath: "/api/job" } && pauseMethod == HttpMethod.Post && octoHandler.Requests.Last().Body.Contains("\"action\":\"pause\"", StringComparison.Ordinal), "OctoPrint C# pausa com payload compatível");
        await octo.ResumeAsync(octoConnection);
        Check(octoHandler.Requests.Last().Body.Contains("\"action\":\"resume\"", StringComparison.Ordinal), "OctoPrint C# retoma com payload compatível");
        await octo.CancelAsync(octoConnection);
        Check(octoHandler.Requests.Last().Body.Contains("\"command\":\"cancel\"", StringComparison.Ordinal), "OctoPrint C# cancela com payload compatível");
    }

    foreach (var octoBody in new[] { "{\"effectivePrint\":false}", "{}" })
    {
        var unconfirmedHandler = new PrinterAdapterHttpHandler(request => request.Uri.AbsolutePath == "/api/version" ? JsonResponse("{}") : JsonResponse(octoBody));
        using var unconfirmedHttp = new HttpClient(unconfirmedHandler);
        using var unconfirmedOcto = new HttpPrinterAdapterService(unconfirmedHttp);
        var connection = await unconfirmedOcto.ConnectAsync(new NetworkPrinterDescriptor("octoprint", "192.168.2.20"));
        var result = await unconfirmedOcto.StartPrintAsync(connection, gcodePath);
        Check(!result.Started && result.StartConfirmation == "unconfirmed" && unconfirmedHandler.Requests.Count == 2,
            "OctoPrint nao confirma impressao quando effectivePrint e falso ou ausente e nao repete upload");
    }

    foreach (var protocol in new[] { "octoprint", "moonraker", "prusalink" })
    {
        foreach (var failure in new[] { "disconnect", "cancelled", "server-error", "timeout-status", "invalid-json" })
        {
            var transportHandler = new PrinterAdapterHttpHandler(request => request.Method == HttpMethod.Get
                ? JsonResponse("{}")
                : failure switch
                {
                    "disconnect" => throw new HttpRequestException("response lost after upload"),
                    "cancelled" => throw new OperationCanceledException("cancelled after upload"),
                    "server-error" => new HttpResponseMessage(HttpStatusCode.InternalServerError),
                    "timeout-status" => new HttpResponseMessage(HttpStatusCode.RequestTimeout),
                    _ => JsonResponse("{invalid")
                });
            using var transportHttp = new HttpClient(transportHandler);
            using var transportAdapter = new HttpPrinterAdapterService(transportHttp);
            var connection = await transportAdapter.ConnectAsync(new NetworkPrinterDescriptor(protocol, "192.168.2.20"));
            var result = await transportAdapter.StartPrintAsync(connection, gcodePath);
            Check(result.Success && !result.Started && result.StartConfirmation == "unconfirmed" &&
                transportHandler.Requests.Count(request => request.Method != HttpMethod.Get) == 1,
                $"{protocol} preserva inicio incerto apos {failure} sem repetir ordem fisica");
        }
    }

    var moonHandler = new PrinterAdapterHttpHandler(request => request.Uri.AbsolutePath switch
    {
        "/server/info" => JsonResponse("{\"result\":{\"hostname\":\"Klipper-Lab\"}}"),
        "/printer/objects/query" => JsonResponse("{\"result\":{\"status\":{\"print_stats\":{\"state\":\"printing\",\"print_duration\":123,\"filament_used\":2.5,\"filament_used_mm\":840,\"filename\":\"fila test.gcode\"},\"display_status\":{\"progress\":0.42},\"extruder\":{\"temperature\":210,\"target\":220},\"heater_bed\":{\"temperature\":60,\"target\":65}}}}"),
        _ => JsonResponse("{\"result\":{\"ok\":true}}")
    });
    using (var moonHttp = new HttpClient(moonHandler))
    using (var moon = new HttpPrinterAdapterService(moonHttp))
    {
        var moonConnection = await moon.ConnectAsync(new NetworkPrinterDescriptor("moonraker", "192.168.2.21"),
            new Dictionary<string, string?> { ["apiKey"] = "moon-test-key" });
        Check(moonHandler.Requests.Last().Uri.AbsolutePath == "/server/info" && moonHandler.Requests.Last().GetHeader("X-Api-Key") == "moon-test-key" && moonHandler.Requests.Last().GetHeader("Authorization") is null, "Moonraker C# conecta com chave comum em X-Api-Key");
        var moonStatus = await moon.GetStatusAsync(moonConnection);
        Check(moonStatus.State == "printing" && moonStatus.Progress == 42 && moonStatus.ActualPrintSeconds == 123 && moonStatus.ActualFilamentGrams is null && moonStatus.ActualFilamentMillimeters == 2.5 && moonStatus.BedTargetTemperature == 65, "Moonraker preserva filament_used em milimetros sem inventar gramas");
        var moonStart = await moon.StartPrintAsync(moonConnection, gcodePath, checksum: "sha256-fixture");
        Check(!moonStart.Started && moonStart.StartConfirmation == "unconfirmed", "Moonraker nao confirma inicio quando resposta de upload nao informa print_started");
        var moonUpload = moonHandler.Requests.Last();
        Check(moonUpload.Uri.AbsolutePath == "/server/files/upload" && moonUpload.GetHeader("X-Api-Key") == "moon-test-key" && moonUpload.GetHeader("Authorization") is null && moonUpload.Body.Contains("checksum", StringComparison.Ordinal) && moonUpload.Body.Contains("sha256-fixture", StringComparison.Ordinal) && moonUpload.Body.Contains("M104 S210", StringComparison.Ordinal), "Moonraker C# envia arquivo e checksum com X-Api-Key");
        Check(!moonUpload.Body.Contains("name=path", StringComparison.Ordinal) && !moonUpload.Body.Contains("name=\"path\"", StringComparison.Ordinal) &&
            moonUpload.Body.Contains("filename=\"fila test.gcode\"", StringComparison.Ordinal) &&
            moonUpload.Body.Contains("name=root\r\n\r\ngcodes\r\n", StringComparison.Ordinal) &&
            moonUpload.Body.Contains("name=print\r\n\r\ntrue\r\n", StringComparison.Ordinal),
            "Moonraker C# envia nome no arquivo e imprime na raiz gcodes sem criar pasta com nome do arquivo");
        await moon.PauseAsync(moonConnection);
        Check(moonHandler.Requests.Last().Uri.AbsolutePath == "/printer/print/pause" && moonHandler.Requests.Last().Method == HttpMethod.Post, "Moonraker C# envia comando de pausa atual");
        await moon.ResumeAsync(moonConnection);
        Check(moonHandler.Requests.Last().Uri.AbsolutePath == "/printer/print/resume", "Moonraker C# envia comando de retomada atual");
        await moon.CancelAsync(moonConnection);
        Check(moonHandler.Requests.Last().Uri.AbsolutePath == "/printer/print/cancel", "Moonraker C# envia comando de cancelamento atual");
        Check(moonHandler.Requests.Count == 6 && moonHandler.Requests.All(request =>
            request.GetHeader("X-Api-Key") == "moon-test-key" && request.GetHeader("Authorization") is null),
            "Moonraker C# usa API key na conexao, status, upload e controles sem repetir requisicoes");

        const string moonJwt = "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJNb29ucmFrZXIiLCJ0b2tlbl90eXBlIjoiYXV0aCJ9.Zml4dHVyZS1zaWduYXR1cmU";
        var jwtRequestOffset = moonHandler.Requests.Count;
        var moonJwtConnection = await moon.ConnectAsync(new NetworkPrinterDescriptor("moonraker", "192.168.2.21"),
            new Dictionary<string, string?> { ["apiKey"] = moonJwt });
        await moon.GetStatusAsync(moonJwtConnection);
        await moon.StartPrintAsync(moonJwtConnection, gcodePath);
        await moon.PauseAsync(moonJwtConnection);
        await moon.ResumeAsync(moonJwtConnection);
        await moon.CancelAsync(moonJwtConnection);
        var jwtRequests = moonHandler.Requests.Skip(jwtRequestOffset).ToArray();
        Check(moonJwtConnection.ApiKey == moonJwt && jwtRequests.Length == 6 && jwtRequests.All(request =>
            request.GetHeader("Authorization") == "Bearer " + moonJwt && request.GetHeader("X-Api-Key") is null),
            "Moonraker C# preserva JWT armazenado como Bearer na conexao, status, upload e controles sem reenvio");

        foreach (var dottedKey in new[] { "moon.test.key", "eyJbroken.payload.signature" })
        {
            var keyConnection = await moon.ConnectAsync(new NetworkPrinterDescriptor("moonraker", "192.168.2.21"),
                new Dictionary<string, string?> { ["apiKey"] = dottedKey });
            await moon.PauseAsync(keyConnection);
            Check(moonHandler.Requests.Last().GetHeader("X-Api-Key") == dottedKey &&
                moonHandler.Requests.Last().GetHeader("Authorization") is null,
                "Moonraker C# nao confunde chave com pontos ou prefixo JWT invalido com token Bearer");
        }
    }

    foreach (var moonCredential in new[] { "moon-test-key", "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJNb29ucmFrZXIiLCJ0b2tlbl90eXBlIjoiYXV0aCJ9.Zml4dHVyZS1zaWduYXR1cmU" })
    {
        var moonRejectedHandler = new PrinterAdapterHttpHandler(request => request.Uri.AbsolutePath == "/server/info"
            ? JsonResponse("{\"result\":{\"hostname\":\"Klipper-Lab\"}}")
            : new HttpResponseMessage(HttpStatusCode.Unauthorized));
        using var moonRejectedHttp = new HttpClient(moonRejectedHandler);
        using var moonRejected = new HttpPrinterAdapterService(moonRejectedHttp);
        var connection = await moonRejected.ConnectAsync(new NetworkPrinterDescriptor("moonraker", "192.168.2.21"),
            new Dictionary<string, string?> { ["apiKey"] = moonCredential });
        var rejected = false;
        try { await moonRejected.StartPrintAsync(connection, gcodePath); }
        catch (HttpRequestException error) when (error.StatusCode == HttpStatusCode.Unauthorized) { rejected = true; }
        Check(rejected && moonRejectedHandler.Requests.Count == 2 &&
            moonRejectedHandler.Requests.Count(request => request.Uri.AbsolutePath == "/server/files/upload") == 1,
            "Moonraker C# nao reenvia upload nem alterna autenticacao apos HTTP 401 com chave ou JWT");
    }

    foreach (var (body, expectedStarted) in new[]
    {
        ("{\"print_started\":true,\"print_queued\":false}", true),
        ("{\"print_started\":false,\"print_queued\":true}", false),
        ("{\"print_started\":false,\"print_queued\":false}", false)
    })
    {
        var responseHandler = new PrinterAdapterHttpHandler(request => request.Uri.AbsolutePath == "/server/info"
            ? JsonResponse("{\"result\":{}}") : JsonResponse(body));
        using var responseHttp = new HttpClient(responseHandler);
        using var responseAdapter = new HttpPrinterAdapterService(responseHttp);
        var connection = await responseAdapter.ConnectAsync(new NetworkPrinterDescriptor("moonraker", "192.168.2.21"));
        var result = await responseAdapter.StartPrintAsync(connection, gcodePath);
        Check(result.Started == expectedStarted && result.StartConfirmation == (expectedStarted ? null : "unconfirmed") &&
            responseHandler.Requests.Count(request => request.Uri.AbsolutePath == "/server/files/upload") == 1,
            "Moonraker distingue inicio confirmado de fila ou upload sem inicio, sem reenviar");
    }

    var prusaHandler = new PrinterAdapterHttpHandler(request => request.Uri.AbsolutePath switch
    {
        "/api/version" => JsonResponse("{\"text\":\"PrusaLink\"}"),
        "/api/printer" => JsonResponse("{\"state\":\"PRINTING\",\"temp_nozzle\":210,\"target_nozzle\":220,\"temp_bed\":60,\"target_bed\":65}"),
        "/api/job" => JsonResponse("{\"id\":72,\"progress\":45,\"time_remaining\":80,\"time_printed\":123,\"file\":{\"name\":\"fila test.gcode\"}}"),
        _ => JsonResponse("{\"ok\":true}")
    });
    using (var prusaAdapterHttp = new HttpClient(prusaHandler))
    using (var prusa = new HttpPrinterAdapterService(prusaAdapterHttp))
    {
        var prusaConnection = await prusa.ConnectAsync(new NetworkPrinterDescriptor("prusalink", "192.168.2.22"),
            new Dictionary<string, string?> { ["username"] = "maker", ["password"] = "prusa-test-pass" });
        var prusaAuth = "Basic " + Convert.ToBase64String(Encoding.UTF8.GetBytes("maker:prusa-test-pass"));
        Check(prusaHandler.Requests.Last().Uri.AbsolutePath == "/api/version" && prusaHandler.Requests.Last().GetHeader("Authorization") == prusaAuth, "PrusaLink C# conecta com Basic Auth atual");
        var prusaStatus = await prusa.GetStatusAsync(prusaConnection);
        Check(prusaStatus.State == "PRINTING" && prusaStatus.Progress == 45 && prusaStatus.RemainingMinutes == 2 && prusaStatus.NozzleTemperature == 210 && prusaStatus.File == "fila test.gcode", "PrusaLink C# normaliza status, tempo, temperatura e job");
        var prusaStart = await prusa.StartPrintAsync(prusaConnection, gcodePath);
        var prusaUpload = prusaHandler.Requests.Last();
        Check(!prusaStart.Started && prusaStart.StartConfirmation == "unconfirmed" && prusaUpload.Method == HttpMethod.Put && prusaUpload.Uri.AbsolutePath == "/api/v1/files/local/fila%20test.gcode" && prusaUpload.GetHeader("Authorization") == prusaAuth && prusaUpload.GetHeader("Print-After-Upload") == "?1" && prusaUpload.Body.Contains("M104 S210", StringComparison.Ordinal), "PrusaLink envia arquivo sem afirmar inicio nao confirmado");
        await prusa.PauseAsync(prusaConnection);
        Check(prusaHandler.Requests.Last() is { Method: var prusaPauseMethod, Uri.AbsolutePath: "/api/v1/job/72/pause" } && prusaPauseMethod == HttpMethod.Put, "PrusaLink C# pausa pelo job ativo autenticado");
        await prusa.ResumeAsync(prusaConnection);
        Check(prusaHandler.Requests.Last().Uri.AbsolutePath == "/api/v1/job/72/resume", "PrusaLink C# retoma pelo job ativo");
        await prusa.CancelAsync(prusaConnection);
        Check(prusaHandler.Requests.Last() is { Method: var prusaCancelMethod, Uri.AbsolutePath: "/api/v1/job/72" } && prusaCancelMethod == HttpMethod.Delete, "PrusaLink C# cancela pelo job ativo");
    }

    var rotationStore = new AgentCredentialStore(Path.Combine(tempRoot, "rotation"), protector);
    await rotationStore.SaveAsync(credentials);
    var rotationHandler = new PrinterAdapterHttpHandler(request => request.Uri.AbsolutePath switch
    {
        "/api/agents/credential/rotate" => JsonResponse("{\"agentSecret\":\"new-agent-secret\",\"credentialVersion\":2}"),
        "/api/agents/credential/rotate/confirm" => JsonResponse("{\"credentialVersion\":2}"),
        _ => JsonResponse("{\"ok\":true}")
    });
    using (var rotationHttp = new HttpClient(rotationHandler))
    using (var rotationApi = new AgentCloudClient(new Uri("https://api.example.test"), rotationHttp))
    {
        var result = await new AgentCredentialRotationService(rotationApi, rotationStore).RecoverAndRotateAsync(credentials);
        Check(!result.Deferred && result.Credentials.AgentSecret == "new-agent-secret" && result.Credentials.CredentialVersion == 2 && result.Credentials.PendingCredentialVersion is null, "rotação C# grava o segredo novo antes de confirmar e limpa o estado pendente após sucesso");
        Check((await rotationStore.LoadAsync()) == result.Credentials && rotationHandler.Requests.Select(request => request.Uri.AbsolutePath).SequenceEqual(["/api/agents/credential/rotate", "/api/agents/credential/rotate/confirm"]) && rotationHandler.Requests.Last().GetHeader("x-agent-secret") == "new-agent-secret", "rotação C# persiste credenciais confirmadas e autentica a confirmação com o segredo novo");
    }

    var recoveredPending = credentials with { AgentSecret = "secret-pending-restart", PendingCredentialVersion = 3 };
    await rotationStore.SaveAsync(recoveredPending);
    var recoveryHandler = new PrinterAdapterHttpHandler(request => request.Uri.AbsolutePath switch
    {
        "/api/agents/credential/rotate/confirm" => JsonResponse("{\"credentialVersion\":3}"),
        "/api/agents/credential/rotate" => JsonResponse("{\"rotated\":false}"),
        _ => JsonResponse("{\"ok\":true}")
    });
    using (var recoveryHttp = new HttpClient(recoveryHandler))
    using (var recoveryApi = new AgentCloudClient(new Uri("https://api.example.test"), recoveryHttp))
    {
        var recovered = await new AgentCredentialRotationService(recoveryApi, rotationStore).RecoverAndRotateAsync(recoveredPending);
        Check(!recovered.Deferred && recovered.Credentials.AgentSecret == "secret-pending-restart" && recovered.Credentials.CredentialVersion == 3 && recovered.Credentials.PendingCredentialVersion is null, "rotação C# recupera confirmação pendente após reinício antes de iniciar nova rotação");
        Check(recoveryHandler.Requests.Select(request => request.Uri.AbsolutePath).SequenceEqual(["/api/agents/credential/rotate/confirm", "/api/agents/credential/rotate"]), "recuperação C# confirma a credencial pendente antes de consultar nova rotação");
    }

    var startupDirectory = Path.Combine(tempRoot, "startup-pairing");
    var startupCredentialStore = new AgentCredentialStore(startupDirectory, protector);
    using var startupPrinterCredentialStore = new AgentPrinterCredentialStore(startupDirectory, protector, credentialUser);
    await startupCredentialStore.SavePendingPairingCodeAsync("ab12-cd34");
    await startupPrinterCredentialStore.SaveAsync(new PrinterCredentialIdentity("bambu", "10.70.0.88", 8883, "STARTUP-SERIAL"),
        new Dictionary<string, string?> { ["accessCode"] = "STARTUP-LAN-CODE", ["serial"] = "STARTUP-SERIAL" });
    var startupHandler = new PrinterAdapterHttpHandler(request => request.Uri.AbsolutePath switch
    {
        "/api/agents/pair" => JsonResponse("{\"agentId\":\"agent-startup\",\"agentSecret\":\"secret-startup\",\"tenantId\":\"tenant-startup\",\"tenantName\":\"Empresa teste\",\"machineName\":\"PC-TESTE\"}"),
        "/api/agents/verify" => JsonResponse("{\"status\":\"ok\"}"),
        "/api/agents/credential/rotate" => JsonResponse("{\"rotated\":false}"),
        "/api/agents/printers/reconnect" => JsonResponse("{\"printers\":[{\"id\":\"printer-startup\",\"protocol\":\"bambu\",\"connectionType\":\"network\",\"name\":\"P1S de teste\",\"manufacturer\":\"Bambu Lab\",\"model\":\"P1S\",\"serial\":\"STARTUP-SERIAL\",\"ip\":\"10.70.0.88\",\"port\":8883}] }"),
        _ => JsonResponse("{}")
    });
    using (var startupHttp = new HttpClient(startupHandler))
    using (var startupCloud = new AgentCloudClient(new Uri("https://api.example.test"), startupHttp))
    {
        var startupMqttFactory = new FakeBambuMqttClientFactory();
        var startupBambuAdapter = new BambuPrinterAdapterService(startupMqttFactory, bambuUploader,
            new Dictionary<string, string?> { ["FILA_AGENT_ENVIRONMENT"] = "PRODUCTION" });
        await using var startupPrinterManager = new AgentPrinterConnectionManager(startupCloud, startupPrinterCredentialStore, bambu: startupBambuAdapter);
        var startupService = new AgentRuntimeStartupService(startupCloud, startupCredentialStore, startupPrinterManager,
            "PC-TESTE", "win32", "x64", "0.1.25");
        var startup = await startupService.InitializeAsync();
        var startupMqtt = startupMqttFactory.Clients.Single();
        var pairedCredential = await startupCredentialStore.LoadAsync();
        using var pairBody = JsonDocument.Parse(startupHandler.Requests.Single(request => request.Uri.AbsolutePath == "/api/agents/pair").Body);
        Check(startup.State == AgentStartupState.Ready && startup.PairedThisRun && pairedCredential?.AgentId == "agent-startup" &&
            pairBody.RootElement.GetProperty("code").GetString() == "AB12-CD34" && pairBody.RootElement.GetProperty("version").GetString() == "0.1.25",
            "inicialização C# consome pareamento pendente, envia contrato atual e persiste credenciais protegidas");
        Check(startup.PrinterReconnect is { Requested: 1, Connected: 1 } && startupPrinterManager.ActiveConnectionCount == 1 &&
            startupMqtt.Options?.AccessCode == "STARTUP-LAN-CODE" &&
            startupHandler.Requests.Select(request => request.Uri.AbsolutePath).SequenceEqual([
                "/api/agents/pair", "/api/agents/verify", "/api/agents/credential/rotate", "/api/agents/printers/reconnect"]) &&
            startupHandler.Requests.Last().GetHeader("x-agent-secret") == "secret-startup",
            "startup C# valida credencial e reconecta a impressora registrada usando o segredo local sem expô-lo à API");
    }

    var rejectedDirectory = Path.Combine(tempRoot, "startup-rejected");
    var rejectedCredentialStore = new AgentCredentialStore(rejectedDirectory, protector);
    await rejectedCredentialStore.SaveAsync(credentials);
    using var rejectedPrinterCredentialStore = new AgentPrinterCredentialStore(rejectedDirectory, protector, credentialUser);
    var rejectedHandler = new PrinterAdapterHttpHandler(_ => new HttpResponseMessage(HttpStatusCode.Unauthorized)
    {
        Content = new StringContent("{\"error\":\"Agent invalido\"}", Encoding.UTF8, "application/json")
    });
    using (var rejectedHttp = new HttpClient(rejectedHandler))
    using (var rejectedCloud = new AgentCloudClient(new Uri("https://api.example.test"), rejectedHttp))
    {
        await using var rejectedPrinterManager = new AgentPrinterConnectionManager(rejectedCloud, rejectedPrinterCredentialStore);
        var rejectedStartup = new AgentRuntimeStartupService(rejectedCloud, rejectedCredentialStore, rejectedPrinterManager,
            "PC-TESTE", "win32", "x64", "0.1.25");
        var rejected = await rejectedStartup.InitializeAsync();
        Check(rejected.State == AgentStartupState.AwaitingPairing && rejected.CredentialsRejected &&
            await rejectedCredentialStore.LoadAsync() is null && rejectedHandler.Requests.Select(request => request.Uri.AbsolutePath).SequenceEqual(["/api/agents/verify"]),
            "startup C# limpa somente credencial recusada e retorna ao estado de pareamento sem chamar outras rotas");
    }

    var missingRouteDirectory = Path.Combine(tempRoot, "startup-missing-route");
    var missingRouteStore = new AgentCredentialStore(missingRouteDirectory, protector);
    await missingRouteStore.SaveAsync(credentials);
    using var missingRoutePrinterStore = new AgentPrinterCredentialStore(missingRouteDirectory, protector, credentialUser);
    var missingRouteHandler = new PrinterAdapterHttpHandler(_ => new HttpResponseMessage(HttpStatusCode.NotFound)
    {
        Content = new StringContent("not found", Encoding.UTF8, "text/plain")
    });
    using (var missingRouteHttp = new HttpClient(missingRouteHandler))
    using (var missingRouteCloud = new AgentCloudClient(new Uri("https://api.example.test"), missingRouteHttp))
    {
        await using var missingRouteManager = new AgentPrinterConnectionManager(missingRouteCloud, missingRoutePrinterStore);
        var missingRouteStartup = new AgentRuntimeStartupService(missingRouteCloud, missingRouteStore, missingRouteManager,
            "PC-TESTE", "win32", "x64", "0.1.25");
        try { await missingRouteStartup.InitializeAsync(); }
        catch (AgentApiException error) when (error.StatusCode == HttpStatusCode.NotFound) { }
        Check(await missingRouteStore.LoadAsync() == credentials,
            "startup preserva credencial quando proxy ou rota responde 404 generico");
    }

    var moonMonitorDirectory = Path.Combine(tempRoot, "moonraker-monitors");
    var moonMonitorDatabase = Path.Combine(moonMonitorDirectory, "operations.sqlite");
    using (var moonOperations = new AgentLocalOperationsStore(moonMonitorDatabase))
    using (var moonCredentials = new AgentPrinterCredentialStore(moonMonitorDirectory, protector, credentialUser))
    {
        var moonPrinter = new AgentPrinterDescriptor("moonraker", "network", Ip: "192.168.2.71", Port: 7125);
        await moonCredentials.SaveAsync(moonPrinter.CredentialIdentity, new Dictionary<string, string?> { ["apiKey"] = "MOON-FIXTURE" });
        var moonBytes = Encoding.UTF8.GetBytes("; moon monitor fixture\nG1 X1\n");
        var moonHash = Convert.ToHexString(System.Security.Cryptography.SHA256.HashData(moonBytes)).ToLowerInvariant();
        var moonHistory = "[]";
        var moonHistoryById = "{}";
        var moonHistoryStatus = HttpStatusCode.OK;
        var historyReads = 0;
        var blockMoonHistoryRequest = 0;
        var moonHistoryBlockTimedOut = 0;
        var moonHistoryRequestStarted = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        using var releaseMoonHistoryRequest = new ManualResetEventSlim();
        var remoteNames = new List<string>();
        var moonCloudHandler = new PrinterAdapterHttpHandler(request => request.Uri.AbsolutePath == "/api/agents/print-file"
            ? new HttpResponseMessage(HttpStatusCode.OK) { Content = new ByteArrayContent(moonBytes) }
            : JsonResponse("{\"ok\":true}"));
        var moonDeviceHandler = new PrinterAdapterHttpHandler(request =>
        {
            if (request.Uri.AbsolutePath == "/server/info") return JsonResponse("{\"result\":{}}");
            if (request.Uri.AbsolutePath == "/server/files/upload")
            {
                var disposition = request.Body.Split("\r\n").First(line => line.Contains("filename=", StringComparison.Ordinal));
                remoteNames.Add(disposition[(disposition.IndexOf("filename=", StringComparison.Ordinal) + 9)..].Split(';')[0].Trim().Trim('"'));
                return JsonResponse("{\"print_started\":true}");
            }
            if (request.Uri.AbsolutePath.StartsWith("/server/history/", StringComparison.Ordinal))
            {
                Interlocked.Increment(ref historyReads);
                if (Interlocked.Exchange(ref blockMoonHistoryRequest, 0) == 1)
                {
                    moonHistoryRequestStarted.TrySetResult();
                    if (!releaseMoonHistoryRequest.Wait(TimeSpan.FromSeconds(10)))
                        Interlocked.Exchange(ref moonHistoryBlockTimedOut, 1);
                }
                if (moonHistoryStatus != HttpStatusCode.OK) return new HttpResponseMessage(moonHistoryStatus);
                if (request.Uri.AbsolutePath == "/server/history/job") return JsonResponse("{\"result\":{\"job\":" + moonHistoryById + "}}");
                using var rows = JsonDocument.Parse(moonHistory);
                return JsonResponse("{\"result\":{\"count\":" + rows.RootElement.GetArrayLength() + ",\"jobs\":" + moonHistory + "}}");
            }
            return JsonResponse("{\"result\":{\"status\":{\"print_stats\":{\"state\":\"complete\",\"filename\":\"source.gcode\",\"print_duration\":999,\"filament_used\":999}}}}");
        });
        using var moonApiHttp = new HttpClient(moonCloudHandler);
        using var moonCloud = new AgentCloudClient(new Uri("https://api.example.test"), moonApiHttp);
        using var moonDeviceHttp = new HttpClient(moonDeviceHandler);
        await using var moonManager = new AgentPrinterConnectionManager(moonCloud, moonCredentials, http: new HttpPrinterAdapterService(moonDeviceHttp));
        var moonFiles = new AgentPrintFileCache(moonCloud, Path.Combine(moonMonitorDirectory, "cache"));
        using var moonCommands = new AgentPrinterCommandHandler(moonCloud, moonOperations, moonManager, moonFiles);
        async Task<AgentProductionJobMonitor> StartMoonCommand(string id, string job)
        {
            var command = JsonSerializer.SerializeToElement(new { command = new { id, type = "start_print", payload = new
            {
                printJobId = job, agentPrinterId = "moon-printer", printer = moonPrinter, job = new { id = job, validationStatus = "validated", printFile = new
                { name = "source.gcode", format = "gcode", storageKey = "fixture/moon", hash = moonHash, sizeBytes = moonBytes.Length } }
            } } });
            await moonCommands.TryDispatchPendingAsync(credentials, command);
            return moonOperations.ListPendingProductionJobMonitors().Single(item => item.PrintJobId == job);
        }
        string HistoryJob(string id, string file, string state = "completed") => JsonSerializer.Serialize(new
        { job_id = id, filename = file, status = state, start_time = 100d, end_time = state == "in_progress" ? (double?)null : 130d, print_duration = 30d, filament_used = 12.5d });
        async Task WaitForMoon(Func<bool> predicate)
        {
            for (var attempt = 0; attempt < 200 && !predicate(); attempt++) await Task.Delay(10);
            Check(predicate(), "fixture Moonraker alcanca condicao de polling esperada");
        }
        ProductionJobMonitorService MoonMonitor(AgentLocalOperationsStore state) => new(moonCloud, state, moonManager, moonFiles,
            pollInterval: TimeSpan.FromMilliseconds(20), stablePollInterval: TimeSpan.FromMilliseconds(20), maxPolls: 2, retryInterval: TimeSpan.FromMilliseconds(20));
        var firstMoon = await StartMoonCommand("moon-attempt-1", "moon-job");
        var secondMoon = await StartMoonCommand("moon-attempt-2", "moon-job");
        Check(remoteNames.Count == 2 && remoteNames[0] != remoteNames[1] && remoteNames.All(name => name.EndsWith(".gcode", StringComparison.Ordinal)) &&
            secondMoon.MoonrakerFileName == remoteNames[1], "Moonraker usa nome remoto exclusivo por tentativa e persiste antes de iniciar monitor");
        await moonCommands.TryDispatchPendingAsync(credentials, JsonSerializer.SerializeToElement(new { command = new { id = "moon-attempt-2", type = "start_print" } }));
        Check(remoteNames.Count == 2, "Moonraker deduplica comando sem reenviar upload fisico");
        var pinPath = Path.Combine(moonMonitorDirectory, "cache", moonHash + ".gcode.pin");
        async Task AssertMoonPending(string history, string reason, HttpStatusCode status = HttpStatusCode.OK)
        {
            moonHistory = history;
            moonHistoryStatus = status;
            var readOffset = Volatile.Read(ref historyReads);
            var service = MoonMonitor(moonOperations);
            using var cancel = new CancellationTokenSource();
            service.Start(credentials, secondMoon, cancel.Token);
            await WaitForMoon(() => Volatile.Read(ref historyReads) > readOffset || !moonOperations.ListPendingProductionJobMonitors().Any());
            cancel.Cancel();
            await service.StopAsync();
            Check(moonOperations.ListPendingProductionJobMonitors().Any(item => item.PrintJobId == "moon-job") && File.Exists(pinPath) &&
                !moonCloudHandler.Requests.Any(request => request.Uri.AbsolutePath.EndsWith("/metrics", StringComparison.Ordinal)), reason);
        }
        await AssertMoonPending("[" + HistoryJob("old", "source.gcode") + "]", "Moonraker ignora terminal anterior sem liberar pin ou emitir metricas");
        await AssertMoonPending("[" + HistoryJob("a", secondMoon.MoonrakerFileName!) + "," + HistoryJob("b", secondMoon.MoonrakerFileName!) + "]", "Moonraker preserva pendencia quando dois jobs correspondem ao mesmo nome remoto");
        await AssertMoonPending("[]", "Moonraker preserva pendencia sem candidato no historico");
        await AssertMoonPending("[{\"filename\":\"" + secondMoon.MoonrakerFileName + "\",\"status\":\"completed\"}]", "Moonraker rejeita historico sem identidade obrigatoria");
        await AssertMoonPending("[]", "Moonraker nao conclui quando History API retorna 404", HttpStatusCode.NotFound);
        moonHistoryStatus = HttpStatusCode.OK;
        moonHistory = "[" + HistoryJob("quick-job", secondMoon.MoonrakerFileName!) + "]";
        moonHistoryById = HistoryJob("quick-job", secondMoon.MoonrakerFileName!);
        var quickMonitor = MoonMonitor(moonOperations);
        using (var quickCancel = new CancellationTokenSource())
        {
            quickMonitor.Start(credentials, secondMoon, quickCancel.Token);
            await WaitForMoon(() => !moonOperations.ListPendingProductionJobMonitors().Any(item => item.PrintJobId == "moon-job"));
            quickCancel.Cancel();
            await quickMonitor.StopAsync();
        }
        var quickMetric = moonCloudHandler.Requests.Single(request => request.Uri.AbsolutePath.EndsWith("/moon-job/metrics", StringComparison.Ordinal));
        Check(!File.Exists(pinPath) && quickMetric.Body.Contains("\"commandId\":\"" + secondMoon.CommandId + "\"", StringComparison.Ordinal) &&
            quickMetric.Body.Contains("\"actualPrintSeconds\":30", StringComparison.Ordinal) &&
            quickMetric.Body.Contains("\"actualFilamentMillimeters\":12.5", StringComparison.Ordinal) && !quickMetric.Body.Contains("999", StringComparison.Ordinal),
            "Moonraker conclui job rapido pelo historico correlacionado usando metricas da execucao correta");
        var shutdownMoon = await StartMoonCommand("moon-shutdown", "moon-shutdown-job");
        moonHistory = "[" + HistoryJob("shutdown-history", shutdownMoon.MoonrakerFileName!, "klippy_shutdown") + "]";
        moonHistoryById = HistoryJob("shutdown-history", shutdownMoon.MoonrakerFileName!, "klippy_shutdown");
        var shutdownMonitor = MoonMonitor(moonOperations);
        using (var shutdownCancel = new CancellationTokenSource())
        {
            shutdownMonitor.Start(credentials, shutdownMoon, shutdownCancel.Token);
            await WaitForMoon(() => !moonOperations.ListPendingProductionJobMonitors().Any(item => item.PrintJobId == "moon-shutdown-job"));
            shutdownCancel.Cancel();
            await shutdownMonitor.StopAsync();
        }
        var shutdownMetric = moonCloudHandler.Requests.Single(request => request.Uri.AbsolutePath.EndsWith("/moon-shutdown-job/metrics", StringComparison.Ordinal));
        Check(shutdownMetric.Body.Contains("\"status\":\"failed\"", StringComparison.Ordinal),
            "Moonraker conclui estado terminal klippy_shutdown como falha");
        var restartMoon = await StartMoonCommand("moon-restart", "moon-restart-job");
        moonHistory = "[" + HistoryJob("persisted-history", restartMoon.MoonrakerFileName!, "in_progress") + "]";
        moonHistoryById = HistoryJob("persisted-history", restartMoon.MoonrakerFileName!, "in_progress");
        var beforeRestart = MoonMonitor(moonOperations);
        using (var cancel = new CancellationTokenSource())
        {
            Interlocked.Exchange(ref blockMoonHistoryRequest, 1);
            beforeRestart.Start(credentials, restartMoon, cancel.Token);
            await moonHistoryRequestStarted.Task.WaitAsync(TimeSpan.FromSeconds(5));
            var pauseDuringHistory = moonManager.PauseAsync(credentials, moonPrinter);
            var pauseCompletedWithoutHistoryLock = await Task.WhenAny(pauseDuringHistory, Task.Delay(250)) == pauseDuringHistory;
            var historyWasStillBlocked = Volatile.Read(ref moonHistoryBlockTimedOut) == 0;
            releaseMoonHistoryRequest.Set();
            await pauseDuringHistory;
            Check(historyWasStillBlocked && pauseCompletedWithoutHistoryLock,
                "Moonraker permite comando de pausa enquanto consulta o historico paginado");
            await WaitForMoon(() => moonOperations.ListPendingProductionJobMonitors().Single().MoonrakerHistoryJobId == "persisted-history");
            cancel.Cancel();
            await beforeRestart.StopAsync();
        }
        using (var reopened = new AgentLocalOperationsStore(moonMonitorDatabase))
        {
            Check(reopened.ListPendingProductionJobMonitors().Single().MoonrakerHistoryJobId == "persisted-history", "Moonraker persiste history job_id em SQLite para retomada");
            moonHistoryById = HistoryJob("persisted-history", restartMoon.MoonrakerFileName!);
            moonHistory = "[" + HistoryJob("unrelated", "another.gcode") + "]";
            var afterRestart = MoonMonitor(reopened);
            using var cancel = new CancellationTokenSource();
            afterRestart.StartPending(credentials, cancel.Token);
            await WaitForMoon(() => !reopened.ListPendingProductionJobMonitors().Any());
            cancel.Cancel();
            await afterRestart.StopAsync();
            Check(moonDeviceHandler.Requests.Any(request => request.Uri.AbsolutePath == "/server/history/job" && request.Uri.Query.Contains("persisted-history", StringComparison.Ordinal)) && remoteNames.Count == 4,
                "Moonraker retoma ID persistido sem adotar outra impressao e sem reenviar comando");
        }
        var legacyMoon = new AgentProductionJobMonitor("moon-legacy", "legacy-command", moonPrinter, DateTimeOffset.UtcNow);
        moonOperations.QueueProductionJobMonitor(legacyMoon);
        var legacyService = MoonMonitor(moonOperations);
        using (var cancel = new CancellationTokenSource())
        {
            legacyService.StartPending(credentials, cancel.Token);
            await Task.Delay(60);
            cancel.Cancel();
            await legacyService.StopAsync();
        }
        Check(moonOperations.ListPendingProductionJobMonitors().Single().PrintJobId == "moon-legacy" &&
            !moonCloudHandler.Requests.Any(request => request.Uri.AbsolutePath.EndsWith("/moon-legacy/metrics", StringComparison.Ordinal)),
            "Moonraker legado sem nome remoto exclusivo permanece pendente sem concluir terminal anterior");
    }

    var printerCommandDirectory = Path.Combine(tempRoot, "printer-commands");
    var printerCommandCredentialStore = new AgentPrinterCredentialStore(printerCommandDirectory, protector, credentialUser);
    using var printerCommandOperations = new AgentLocalOperationsStore(Path.Combine(printerCommandDirectory, "operations.sqlite"));
    var printerCommandMqttFactory = new FakeBambuMqttClientFactory();
    var printerCommandBambu = new BambuPrinterAdapterService(printerCommandMqttFactory, bambuUploader,
        new Dictionary<string, string?> { ["FILA_AGENT_ENVIRONMENT"] = "PRODUCTION" });
    var printerCommandPrintFileBytes = Encoding.UTF8.GetBytes("; authenticated local print fixture\nG28\nG1 X1 Y1 F1200\n");
    var printerCommandPrintFileHash = Convert.ToHexString(System.Security.Cryptography.SHA256.HashData(printerCommandPrintFileBytes)).ToLowerInvariant();
    var failPauseCompletion = true;
    string? pendingPrinterCommandJson = null;
    var printerCommandState = "Printing";
    var printerCommandFileName = "fila test.gcode";
    var printerCommandOmitFileName = false;
    var confirmOctoPrintStart = false;
    CancellationTokenSource? cancelOctoPrintAfterUpload = null;
    HttpResponseMessage RespondToOctoPrintUpload(PrinterAdapterRequest request)
    {
        cancelOctoPrintAfterUpload?.Cancel();
        cancelOctoPrintAfterUpload = null;
        if (confirmOctoPrintStart)
        {
            const string filenameMarker = "filename=";
            var filenameStart = request.Body.IndexOf(filenameMarker, StringComparison.Ordinal) + filenameMarker.Length;
            var filenameEnd = request.Body.IndexOfAny([';', '\r', '\n', '"'], filenameStart);
            if (filenameStart >= filenameMarker.Length && filenameEnd > filenameStart)
            {
                printerCommandFileName = request.Body[filenameStart..filenameEnd].Trim('"');
            }
        }
        return JsonResponse("{\"effectivePrint\":true}");
    }
    var printerCommandApiHandler = new PrinterAdapterHttpHandler(request =>
    {
        if (request.Uri.AbsolutePath == "/api/agents/commands/pending")
        {
            var pending = pendingPrinterCommandJson ?? "{\"command\":null}";
            pendingPrinterCommandJson = null;
            return JsonResponse(pending);
        }
        if (request.Uri.AbsolutePath == "/api/agents/print-file" && request.Method == HttpMethod.Get)
            return new HttpResponseMessage(HttpStatusCode.OK) { Content = new ByteArrayContent(printerCommandPrintFileBytes) };
        if (request.Uri.AbsolutePath == "/api/agents/commands/printer-pause/complete" && failPauseCompletion)
            return new HttpResponseMessage(HttpStatusCode.ServiceUnavailable) { Content = new StringContent("{\"error\":\"fixture outage\"}") };
        return JsonResponse("{\"ok\":true}");
    });
    var printerCommandDeviceHandler = new PrinterAdapterHttpHandler(request => request.Uri.AbsolutePath switch
    {
        "/api/version" => JsonResponse("{\"api\":\"1.1\"}"),
        "/api/job" when request.Method == HttpMethod.Get => JsonResponse(printerCommandOmitFileName
            ? $"{{\"state\":\"{printerCommandState}\",\"progress\":{{\"completion\":57.5,\"printTimeLeft\":90,\"printTime\":30}}}}"
            : $"{{\"state\":\"{printerCommandState}\",\"progress\":{{\"completion\":57.5,\"printTimeLeft\":90,\"printTime\":30}},\"job\":{{\"file\":{{\"name\":\"{printerCommandFileName}\"}}}}}}"),
        "/api/printer" => JsonResponse("{\"temperature\":{\"tool0\":{\"actual\":210,\"target\":220},\"bed\":{\"actual\":60,\"target\":65}}}"),
        "/api/files/local" => RespondToOctoPrintUpload(request),
        _ => JsonResponse("{\"ok\":true}")
    });
    using (var printerCommandApiHttp = new HttpClient(printerCommandApiHandler))
    using (var printerCommandCloud = new AgentCloudClient(new Uri("https://api.example.test"), printerCommandApiHttp))
    using (var printerCommandDeviceHttp = new HttpClient(printerCommandDeviceHandler))
    {
        var printerCommandHttpAdapter = new HttpPrinterAdapterService(printerCommandDeviceHttp);
        await using var printerCommandManager = new AgentPrinterConnectionManager(printerCommandCloud, printerCommandCredentialStore,
            http: printerCommandHttpAdapter, bambu: printerCommandBambu);
        var printerCommandCacheDirectory = Path.Combine(printerCommandDirectory, "print-cache");
        var printerCommandFiles = new AgentPrintFileCache(printerCommandCloud, printerCommandCacheDirectory);
        var printerCommandMonitors = new ProductionJobMonitorService(printerCommandCloud, printerCommandOperations,
            printerCommandManager, printerCommandFiles, pollInterval: TimeSpan.FromSeconds(1),
            stablePollInterval: TimeSpan.FromSeconds(1), maxPolls: 1_000);
        var resumedMonitorPrinter = new AgentPrinterDescriptor("octoprint", "network", Name: "Octo teste", Ip: "10.70.0.90", Port: 5000);
        await printerCommandCredentialStore.SaveAsync(resumedMonitorPrinter.CredentialIdentity,
            new Dictionary<string, string?> { ["apiKey"] = "OCTO-LOCAL-SECRET" });
        printerCommandOperations.QueueProductionJobMonitor(new AgentProductionJobMonitor(
            "print-job-resume", "printer-resume-monitor", resumedMonitorPrinter, DateTimeOffset.UtcNow.AddMinutes(-1),
            OctoPrintFileName: "different-octoprint-file.gcode"));
        printerCommandMonitors.StartPending(credentials);
        using var printerNetworkDiscovery = new NetworkDiscoveryService(new FakePrinterPortConnectProbe([]),
            ssdpDiscovery: _ => Task.FromResult<IReadOnlyList<BambuNetworkCandidate>>([
                new BambuNetworkCandidate("network", "bambu", "Bambu Lab", "Bambu Lab", "Bambu de teste", "A1", "BAMBU-TEST-001",
                    "10.70.0.91", 8883, true, ["serial", "accessCode"])
            ]));
        var printerUsbDiscovery = new UsbDiscoveryService(
            new FakeSerialPortCatalog([new SerialPortCandidate("COM7", "Marlin USB de teste")]),
            new FakeMarlinFirmwareProbe((_, _) => "FIRMWARE_NAME:Marlin 2.1.2"));
        using var printerCommands = new AgentPrinterCommandHandler(printerCommandCloud, printerCommandOperations, printerCommandManager,
            printerCommandFiles, printerNetworkDiscovery, printerUsbDiscovery,
            onPrintJobStarted: (agent, monitor, token) => printerCommandMonitors.Start(agent, monitor, token),
            octoPrintStartConfirmationTimeout: TimeSpan.FromMilliseconds(30),
            octoPrintStartConfirmationPollInterval: TimeSpan.FromMilliseconds(1));
        var printerCommandSlicing = new ProductionJobSlicingCommandHandler(printerCommandCloud, printerCommandOperations,
            new ProductionJobSlicingService(printerCommandCloud, printerCommandFiles));
        var printerCommandPolling = new AgentCommandPollingService(printerCommandCloud, printerCommandOperations,
            printerCommands, printerCommandSlicing);
        async Task<AgentCommandDispatchResult> DispatchPrinterCommand(string json)
        {
            using var document = JsonDocument.Parse(json);
            return await printerCommands.TryDispatchPendingAsync(credentials, document.RootElement);
        }

        const string octoPrinter = "\"printer\":{\"protocol\":\"octoprint\",\"connectionType\":\"network\",\"name\":\"Octo teste\",\"ip\":\"10.70.0.90\",\"port\":5000}";
        var connected = await DispatchPrinterCommand("{\"command\":{\"id\":\"printer-connect\",\"type\":\"connect_printer\",\"payload\":{" + octoPrinter + ",\"options\":{\"apiKey\":\"OCTO-LOCAL-SECRET\"}}}}");
        var commandPrinterCredentialContents = await File.ReadAllTextAsync(Path.Combine(printerCommandDirectory, "printer-credentials.json"));
        var connectCompletion = printerCommandApiHandler.Requests.Single(request => request.Uri.AbsolutePath == "/api/agents/commands/printer-connect/complete");
        Check(connected is { Handled: true, Status: "completed", Result: { } connectedResult } && connectedResult.GetProperty("success").GetBoolean() &&
            !commandPrinterCredentialContents.Contains("OCTO-LOCAL-SECRET", StringComparison.Ordinal) && !connectCompletion.Body.Contains("OCTO-LOCAL-SECRET", StringComparison.Ordinal),
            "dispatcher C# conecta OctoPrint, cifra a API Key localmente e nao a devolve na conclusao da API");

        var status = await DispatchPrinterCommand("{\"command\":{\"id\":\"printer-status\",\"type\":\"printer_status\",\"payload\":{" + octoPrinter + "}}}");
        var statusResult = status.Result!.Value.GetProperty("status");
        Check(statusResult.GetProperty("state").GetString() == "Printing" && statusResult.GetProperty("progress").GetDouble() == 57.5 &&
            printerCommandDeviceHandler.Requests.Where(request => request.Uri.AbsolutePath is "/api/job" or "/api/printer").All(request => request.GetHeader("X-Api-Key") == "OCTO-LOCAL-SECRET"),
            "dispatcher C# restaura sessao OctoPrint pelas credenciais locais e consulta status normalizado com autenticacao");

        pendingPrinterCommandJson = "{\"command\":{\"id\":\"printer-discovery\",\"type\":\"discover_printers\",\"payload\":{}}}";
        var discovery = await printerCommandPolling.PollOnceAsync(credentials);
        var emptyPoll = await printerCommandPolling.PollOnceAsync(credentials);
        var discoveredPrinters = discovery.Result!.Value.GetProperty("printers");
        var discoveryProgress = printerCommandApiHandler.Requests.LastOrDefault(request =>
            request.Uri.AbsolutePath == "/api/agents/commands/printer-discovery/progress");
        Check(discovery.Result.Value.GetProperty("success").GetBoolean() && discoveredPrinters.GetArrayLength() == 2 &&
            discoveredPrinters[0].GetProperty("protocol").GetString() == "bambu" &&
            discoveredPrinters[1].GetProperty("protocol").GetString() == "marlin" &&
            discoveredPrinters[1].GetProperty("port").GetString() == "COM7" &&
            discovery.Result.Value.GetProperty("diagnostics").GetProperty("warnings").ValueKind == JsonValueKind.Array &&
            discoveryProgress is not null && discoveryProgress.Body.Contains("\"type\":\"discovery\"", StringComparison.Ordinal) &&
            discoveryProgress.Body.Contains("BAMBU-TEST-001", StringComparison.Ordinal) &&
            discoveryProgress.Body.Contains("\"baudRate\":115200", StringComparison.Ordinal) &&
            printerCommandApiHandler.Requests.Any(request => request.Uri.AbsolutePath == "/api/agents/commands/printer-discovery/complete") &&
            !emptyPoll.Handled && emptyPoll.Status == "empty",
            "poll C# descobre Bambu via SSDP e Marlin USB, publica firmware e baud rate e volta ao estado vazio");

        var pauseJson = "{\"command\":{\"id\":\"printer-pause\",\"type\":\"printer_pause\",\"payload\":{" + octoPrinter + "}}}";
        var pause = await DispatchPrinterCommand(pauseJson);
        Check(pause.Result!.Value.GetProperty("success").GetBoolean() && printerCommandOperations.GetPendingCounts().Completions == 1 &&
            printerCommandApiHandler.Requests.Any(request => request.Uri.AbsolutePath == "/api/agents/commands/printer-pause/complete" && request.GetHeader("x-agent-secret") == credentials.AgentSecret),
            "dispatcher C# persiste conclusao de pausa na outbox quando a API falha sem perder o comando executado");
        failPauseCompletion = false;
        await printerCommands.FlushPendingCompletionsAsync(credentials);
        await DispatchPrinterCommand("{\"command\":{\"id\":\"printer-resume\",\"type\":\"printer_resume\",\"payload\":{" + octoPrinter + "}}}");
        await DispatchPrinterCommand("{\"command\":{\"id\":\"printer-cancel\",\"type\":\"printer_cancel\",\"payload\":{" + octoPrinter + "}}}");
        var deviceControlRequests = printerCommandDeviceHandler.Requests.Where(request => request.Uri.AbsolutePath == "/api/job" && request.Method == HttpMethod.Post).ToArray();
        var duplicatePause = await DispatchPrinterCommand(pauseJson);
        Check(deviceControlRequests.Length == 3 && deviceControlRequests.Select(request => request.Body).Any(body => body.Contains("\"action\":\"pause\"", StringComparison.Ordinal)) &&
            deviceControlRequests.Select(request => request.Body).Any(body => body.Contains("\"action\":\"resume\"", StringComparison.Ordinal)) &&
            deviceControlRequests.Select(request => request.Body).Any(body => body.Contains("\"command\":\"cancel\"", StringComparison.Ordinal)) &&
            duplicatePause.Status == "completed" && printerCommandOperations.GetPendingCounts().Completions == 0,
            "dispatcher C# pausa, retoma e cancela com payload OctoPrint atual e nao repete comando concluido");

        var startPrintJson = "{\"command\":{\"id\":\"printer-start-print\",\"type\":\"start_print\",\"payload\":{\"agentPrinterId\":\"octo-printer\",\"printJobId\":\"print-job-33\"," + octoPrinter + ",\"job\":{\"id\":\"print-job-33\",\"title\":\"fixture job\",\"validationStatus\":\"validated\",\"printFile\":{\"name\":\"fixture.gcode\",\"format\":\"gcode\",\"storageKey\":\"tenant/storage/print/33\",\"hash\":\"" + printerCommandPrintFileHash + "\",\"sizeBytes\":" + printerCommandPrintFileBytes.Length + "}}}}}";
        var startPrint = await DispatchPrinterCommand(startPrintJson);
        var uploadedPrint = printerCommandDeviceHandler.Requests.Single(request => request.Uri.AbsolutePath == "/api/files/local" && request.Method == HttpMethod.Post);
        var downloadedPrint = printerCommandApiHandler.Requests.Single(request => request.Uri.AbsolutePath == "/api/agents/print-file");
        var cachedPrintPath = Path.Combine(printerCommandCacheDirectory, printerCommandPrintFileHash + ".gcode");
        var octoStartResultJson = startPrint.Result?.GetRawText() ?? "missing";
        Check(startPrint.Result!.Value.GetProperty("success").GetBoolean() &&
            startPrint.Result.Value.GetProperty("result").GetProperty("startConfirmation").GetString() == "unconfirmed" &&
            uploadedPrint.Body.Contains("G28", StringComparison.Ordinal) && uploadedPrint.Body.Contains("filename=pf-", StringComparison.Ordinal) &&
            uploadedPrint.GetHeader("X-Api-Key") == "OCTO-LOCAL-SECRET",
            $"dispatcher C# inicia impressao OctoPrint so com Production Job validado, arquivo local e API Key salva (result={octoStartResultJson}; remoteFile={uploadedPrint.Body.Contains("filename=pf-", StringComparison.Ordinal)})");
        Check(downloadedPrint.GetHeader("x-agent-id") == credentials.AgentId && downloadedPrint.GetHeader("x-agent-secret") == credentials.AgentSecret &&
            downloadedPrint.Uri.Query.Contains("tenant%2Fstorage%2Fprint%2F33", StringComparison.OrdinalIgnoreCase) &&
            File.Exists(cachedPrintPath) && File.Exists(cachedPrintPath + ".pin") &&
            !printerCommandOperations.ListPendingProductionJobMonitors().Any(monitor => monitor.PrintJobId == "print-job-33"),
            "start_print incerto mantém arquivo pinado sem criar monitor que conclua trabalho anterior");
        var verifiedOctoPrintFileName = startPrint.Result!.Value.GetProperty("result").GetProperty("file").GetString();
        var verifiedMonitor = new AgentProductionJobMonitor("print-job-33", "printer-start-print", resumedMonitorPrinter, DateTimeOffset.UtcNow,
            OctoPrintFileName: verifiedOctoPrintFileName);
        printerCommandOperations.QueueProductionJobMonitor(verifiedMonitor);
        printerCommandMonitors.Start(credentials, verifiedMonitor);
        var duplicateStartPrint = await DispatchPrinterCommand(startPrintJson);
        Check(duplicateStartPrint.Status == "completed" &&
            printerCommandDeviceHandler.Requests.Count(request => request.Uri.AbsolutePath == "/api/files/local") == 1 &&
            printerCommandApiHandler.Requests.Count(request => request.Uri.AbsolutePath == "/api/agents/print-file") == 1,
            "comando start_print duplicado retorna resultado persistido sem baixar nem enviar o arquivo novamente");

        var invalidStartPrint = await DispatchPrinterCommand(startPrintJson.Replace("validated", "needs_validation", StringComparison.Ordinal)
            .Replace("printer-start-print", "printer-start-invalid", StringComparison.Ordinal));
        Check(invalidStartPrint.Result?.GetProperty("success").GetBoolean() == false &&
            printerCommandDeviceHandler.Requests.Count(request => request.Uri.AbsolutePath == "/api/files/local") == 1,
            "start_print C# rejeita receita nao validada antes de qualquer envio a impressora");

        confirmOctoPrintStart = true;
        var correlatedStartJson = startPrintJson.Replace("printer-start-print", "printer-start-correlated", StringComparison.Ordinal)
            .Replace("print-job-33", "print-job-34", StringComparison.Ordinal);
        using (var correlatedStartDocument = JsonDocument.Parse(correlatedStartJson))
        using (var correlatedStartCommands = new AgentPrinterCommandHandler(printerCommandCloud, printerCommandOperations,
            printerCommandManager, printerCommandFiles, octoPrintStartConfirmationTimeout: TimeSpan.FromSeconds(1),
            octoPrintStartConfirmationPollInterval: TimeSpan.FromMilliseconds(1)))
        {
            var correlatedStart = await correlatedStartCommands.TryDispatchPendingAsync(credentials, correlatedStartDocument.RootElement);
            var correlatedUpload = printerCommandDeviceHandler.Requests.Last(request => request.Uri.AbsolutePath == "/api/files/local");
            var correlatedResultJson = correlatedStart.Result?.GetRawText() ?? "missing";
            var correlatedFileName = correlatedStart.Result!.Value.GetProperty("result").GetProperty("file").GetString();
            var correlatedStatus = (HttpPrinterStatus)await printerCommandManager.GetStatusAsync(credentials, resumedMonitorPrinter);
            Check(correlatedStart.Result!.Value.GetProperty("success").GetBoolean() &&
                correlatedStart.Result.Value.GetProperty("result").GetProperty("started").GetBoolean() &&
                correlatedUpload.Body.Contains("filename=pf-", StringComparison.Ordinal) &&
                printerCommandOperations.ListPendingProductionJobMonitors().Any(monitor => monitor.PrintJobId == "print-job-34" &&
                    monitor.OctoPrintFileName == correlatedFileName),
                $"OctoPrint confirma o inicio por arquivo remoto exclusivo e estado ativo correspondente (result={correlatedResultJson}; state={correlatedStatus.State}; file={correlatedStatus.File})");
            printerCommandOperations.AcknowledgeProductionJobMonitor("print-job-34");
            await printerCommandFiles.UnpinAsync(Path.Combine(printerCommandCacheDirectory, printerCommandPrintFileHash + ".gcode"));
        }
        confirmOctoPrintStart = false;
        printerCommandFileName = "fila test.gcode";

        using (var cancelledStartCancellation = new CancellationTokenSource())
        using (var cancelledStartDocument = JsonDocument.Parse(startPrintJson.Replace("printer-start-print", "printer-start-cancelled-after-upload", StringComparison.Ordinal)
            .Replace("print-job-33", "print-job-35", StringComparison.Ordinal)))
        using (var cancelledStartCommands = new AgentPrinterCommandHandler(printerCommandCloud, printerCommandOperations,
            printerCommandManager, printerCommandFiles, octoPrintStartConfirmationTimeout: TimeSpan.FromSeconds(1),
            octoPrintStartConfirmationPollInterval: TimeSpan.FromMilliseconds(1)))
        {
            cancelOctoPrintAfterUpload = cancelledStartCancellation;
            var cancelledStart = await cancelledStartCommands.TryDispatchPendingAsync(credentials, cancelledStartDocument.RootElement,
                cancelledStartCancellation.Token);
            var cancelledResult = cancelledStart.Result!.Value;
            Check(cancelledResult.GetProperty("success").GetBoolean() &&
                cancelledResult.GetProperty("result").GetProperty("startConfirmation").GetString() == "unconfirmed" &&
                !printerCommandOperations.ListPendingProductionJobMonitors().Any(monitor => monitor.PrintJobId == "print-job-35"),
                "cancelamento durante espera apos upload OctoPrint preserva inicio incerto sem reenvio ou monitor terminal");
            await printerCommandFiles.UnpinAsync(Path.Combine(printerCommandCacheDirectory, printerCommandPrintFileHash + ".gcode"));
        }

        const string bambuPrinterJson = "\"printer\":{\"protocol\":\"bambu\",\"connectionType\":\"network\",\"name\":\"Bambu fixture\",\"ip\":\"10.70.0.91\",\"port\":8883,\"serial\":\"BAMBU-COMMAND-001\"}";
        await DispatchPrinterCommand("{\"command\":{\"id\":\"bambu-connect-fixture\",\"type\":\"connect_printer\",\"payload\":{" + bambuPrinterJson + ",\"options\":{\"accessCode\":\"BAMBU-TEST-CODE\"}}}}");
        var bambuStartJson = "{\"command\":{\"id\":\"bambu-start-fixture\",\"type\":\"start_print\",\"payload\":{\"agentPrinterId\":\"bambu-printer\",\"printJobId\":\"bambu-job-fixture\"," + bambuPrinterJson + ",\"job\":{\"id\":\"bambu-job-fixture\",\"validationStatus\":\"validated\",\"printFile\":{\"name\":\"fixture.gcode.3mf\",\"format\":\"3mf\",\"slicingArtifactStorageKey\":\"fixture-artifact\",\"storageKey\":\"tenant/storage/bambu/fixture\",\"hash\":\"" + printerCommandPrintFileHash + "\",\"sizeBytes\":" + printerCommandPrintFileBytes.Length + "}}}}}";
        var bambuUploadsBefore = bambuUploader.Uploads.Count;
        var bambuStartCommand = await DispatchPrinterCommand(bambuStartJson);
        var bambuCommandResult = bambuStartCommand.Result!.Value.GetProperty("result");
        var bambuCachedPath = Path.Combine(printerCommandCacheDirectory, printerCommandPrintFileHash + ".3mf");
        Check(bambuStartCommand.Result.Value.GetProperty("success").GetBoolean() &&
            !bambuCommandResult.GetProperty("started").GetBoolean() && bambuCommandResult.GetProperty("startConfirmation").GetString() == "unconfirmed" &&
            File.Exists(bambuCachedPath + ".pin") &&
            !printerCommandOperations.ListPendingProductionJobMonitors().Any(monitor => monitor.PrintJobId == "bambu-job-fixture"),
            "inicio Bambu sem confirmacao permanece incerto com arquivo fixado e sem monitor que conclua job anterior");
        await DispatchPrinterCommand(bambuStartJson);
        Check(bambuUploader.Uploads.Count == bambuUploadsBefore + 1,
            "comando Bambu incerto duplicado nao reenvia arquivo nem ordem fisica");
        using (var reopenedOperations = new AgentLocalOperationsStore(Path.Combine(printerCommandDirectory, "operations.sqlite")))
        {
            var persistedUnconfirmed = reopenedOperations.Begin(new AgentCommand("bambu-start-fixture", "start_print"));
            Check(persistedUnconfirmed.Status == "completed" &&
                persistedUnconfirmed.Result?.GetProperty("result").GetProperty("startConfirmation").GetString() == "unconfirmed" &&
                !reopenedOperations.ListPendingProductionJobMonitors().Any(monitor => monitor.PrintJobId == "bambu-job-fixture") &&
                File.Exists(bambuCachedPath + ".pin"),
                "reinicio preserva resultado Bambu incerto e nao cria monitor ou reenvio");
        }
        var transportBambuClient = printerCommandMqttFactory.Clients.Last();
        transportBambuClient.StartPublishError = new IOException("MQTT acknowledgment lost after delivery");
        var lostBambuStartJson = bambuStartJson.Replace("bambu-start-fixture", "bambu-start-response-lost", StringComparison.Ordinal)
            .Replace("bambu-job-fixture", "bambu-job-response-lost", StringComparison.Ordinal);
        var lostBambuStart = await DispatchPrinterCommand(lostBambuStartJson);
        Check(lostBambuStart.Result!.Value.GetProperty("success").GetBoolean() &&
            lostBambuStart.Result.Value.GetProperty("result").GetProperty("startConfirmation").GetString() == "unconfirmed" &&
            File.Exists(bambuCachedPath + ".pin") &&
            !printerCommandOperations.ListPendingProductionJobMonitors().Any(monitor => monitor.PrintJobId == "bambu-job-response-lost"),
            "perda de resposta MQTT preserva pin e resultado incerto sem monitor de conclusao");
        var lostBambuPublishCount = transportBambuClient.Published.Count;
        await DispatchPrinterCommand(lostBambuStartJson);
        Check(transportBambuClient.Published.Count == lostBambuPublishCount,
            "redelivery apos perda de resposta MQTT retorna resultado salvo sem repetir inicio");
        transportBambuClient.StartPublishError = null;
        using (var shutdownCancellation = new CancellationTokenSource())
        {
            transportBambuClient.OnStartPublish = shutdownCancellation.Cancel;
            var shutdownStartJson = bambuStartJson.Replace("bambu-start-fixture", "bambu-start-shutdown", StringComparison.Ordinal)
                .Replace("bambu-job-fixture", "bambu-job-shutdown", StringComparison.Ordinal);
            using var shutdownDocument = JsonDocument.Parse(shutdownStartJson);
            var shutdownStart = await printerCommands.TryDispatchPendingAsync(credentials, shutdownDocument.RootElement, shutdownCancellation.Token);
            using var reopenedOperations = new AgentLocalOperationsStore(Path.Combine(printerCommandDirectory, "operations.sqlite"));
            var persistedShutdown = reopenedOperations.Begin(new AgentCommand("bambu-start-shutdown", "start_print"));
            Check(shutdownCancellation.IsCancellationRequested && shutdownStart.Result!.Value.GetProperty("success").GetBoolean() &&
                persistedShutdown.Result?.GetProperty("result").GetProperty("startConfirmation").GetString() == "unconfirmed" &&
                reopenedOperations.ListPendingCompletions().Any(item => item.CommandId == "bambu-start-shutdown") &&
                File.Exists(bambuCachedPath + ".pin"),
                "shutdown apos envio MQTT persiste incerteza e pin com conclusao na outbox apesar do token cancelado");
            transportBambuClient.OnStartPublish = null;
            var shutdownPublishCount = transportBambuClient.Published.Count;
            await DispatchPrinterCommand(shutdownStartJson);
            Check(transportBambuClient.Published.Count == shutdownPublishCount &&
                !printerCommandOperations.ListPendingCompletions().Any(item => item.CommandId == "bambu-start-shutdown"),
                "apos shutdown entrega conclusao persistida sem repetir comando fisico");
        }
        await printerCommandManager.DisconnectAsync(new AgentPrinterDescriptor("bambu", "network", Ip: "10.70.0.91", Serial: "BAMBU-COMMAND-001"));

        await printerCommandFiles.PinAsync(cachedPrintPath, "print-job-33", new PrinterPinMetadata(Protocol: "octoprint", Ip: "10.70.0.90", Port: 5000));
        printerCommandFileName = "different-octoprint-file.gcode";
        printerCommandState = "Finished";
        for (var attempt = 0; attempt < 200 && printerCommandOperations.ListPendingProductionJobMonitors().Any(item => item.PrintJobId == "print-job-33"); attempt++)
            await Task.Delay(10);
        Check(printerCommandOperations.ListPendingProductionJobMonitors().Any(item => item.PrintJobId == "print-job-33") &&
            File.Exists(cachedPrintPath + ".pin") &&
            !printerCommandApiHandler.Requests.Any(request => request.Uri.AbsolutePath.EndsWith("/print-job-33/metrics", StringComparison.Ordinal)),
            $"estado terminal OctoPrint de outro arquivo nao conclui o Production Job nem libera o cache (pending={string.Join(',', printerCommandOperations.ListPendingProductionJobMonitors().Select(item => item.PrintJobId))}; pin={File.Exists(cachedPrintPath + ".pin")}; metrics={string.Join(',', printerCommandApiHandler.Requests.Where(request => request.Uri.AbsolutePath.EndsWith("/metrics", StringComparison.Ordinal)).Select(request => request.Uri.AbsolutePath))})");

        printerCommandFileName = verifiedOctoPrintFileName!;
        for (var attempt = 0; attempt < 1_000 && printerCommandOperations.ListPendingProductionJobMonitors().Count > 0; attempt++)
            await Task.Delay(10);
        var completionMetricRequests = printerCommandApiHandler.Requests
            .Where(request => request.Uri.AbsolutePath.EndsWith("/metrics", StringComparison.Ordinal))
            .ToArray();
        var pendingProductionJobMonitorCount = printerCommandOperations.ListPendingProductionJobMonitors().Count;
        var printPinRemains = File.Exists(cachedPrintPath + ".pin");
        var startPrintCompletionMetric = completionMetricRequests.Any(request => request.Uri.AbsolutePath.EndsWith("/print-job-33/metrics", StringComparison.Ordinal) &&
            request.Body.Contains("agent-printer-start-print-completion", StringComparison.Ordinal) &&
            request.Body.Contains("\"actualPrintSeconds\":30", StringComparison.Ordinal));
        Check(pendingProductionJobMonitorCount == 0 && !printPinRemains && completionMetricRequests.Length == 2 && startPrintCompletionMetric,
            $"monitor C# retoma Production Job salvo, detecta fim, envia métricas e libera cache pinado (pending={pendingProductionJobMonitorCount}, pin={printPinRemains}, metrics={completionMetricRequests.Length}, startMetric={startPrintCompletionMetric}; {string.Join(" | ", completionMetricRequests.Select(request => request.Uri.AbsolutePath + " " + request.Body))})");

        printerCommandState = "Finished";
        printerCommandOmitFileName = true;
        var legacyOctoMonitor = new AgentProductionJobMonitor("print-job-legacy-octo", "legacy-octo-command",
            resumedMonitorPrinter, DateTimeOffset.UtcNow.AddMinutes(-1));
        printerCommandOperations.QueueProductionJobMonitor(legacyOctoMonitor);
        var legacyOctoMonitorService = new ProductionJobMonitorService(printerCommandCloud, printerCommandOperations,
            printerCommandManager, printerCommandFiles, pollInterval: TimeSpan.FromMilliseconds(1),
            stablePollInterval: TimeSpan.FromMilliseconds(1), maxPolls: 1);
        using var legacyOctoMonitorCancellation = new CancellationTokenSource();
        var jobStatusRequestCountBeforeLegacyPoll = printerCommandDeviceHandler.Requests.Count(request => request.Uri.AbsolutePath == "/api/job");
        legacyOctoMonitorService.Start(credentials, legacyOctoMonitor, legacyOctoMonitorCancellation.Token);
        for (var attempt = 0; attempt < 100 && printerCommandDeviceHandler.Requests.Count(request => request.Uri.AbsolutePath == "/api/job") == jobStatusRequestCountBeforeLegacyPoll; attempt++)
            await Task.Delay(10);
        legacyOctoMonitorCancellation.Cancel();
        await legacyOctoMonitorService.StopAsync();
        Check(printerCommandDeviceHandler.Requests.Count(request => request.Uri.AbsolutePath == "/api/job") > jobStatusRequestCountBeforeLegacyPoll &&
            printerCommandOperations.ListPendingProductionJobMonitors().Any(item => item.PrintJobId == "print-job-legacy-octo") &&
            !printerCommandApiHandler.Requests.Any(request => request.Uri.AbsolutePath.EndsWith("/print-job-legacy-octo/metrics", StringComparison.Ordinal)),
            "monitor OctoPrint legado sem arquivo permanece pendente quando status terminal omite identidade");
        printerCommandOperations.AcknowledgeProductionJobMonitor("print-job-legacy-octo");
        printerCommandOmitFileName = false;

        printerCommandFileName = "retry.gcode";
        printerCommandState = "Printing";
        var retryMonitor = new ProductionJobMonitorService(printerCommandCloud, printerCommandOperations,
            printerCommandManager, printerCommandFiles, pollInterval: TimeSpan.FromMilliseconds(20),
            stablePollInterval: TimeSpan.FromMilliseconds(20), maxPolls: 1, retryInterval: TimeSpan.FromMilliseconds(30));
        var retryItem = new AgentProductionJobMonitor("print-job-retry", "retry-command", resumedMonitorPrinter, DateTimeOffset.UtcNow,
            OctoPrintFileName: "retry.gcode");
        printerCommandOperations.QueueProductionJobMonitor(retryItem);
        retryMonitor.StartPending(credentials);
        await Task.Delay(100);
        Check(printerCommandOperations.ListPendingProductionJobMonitors().Any(item => item.PrintJobId == "print-job-retry") && retryMonitor.ActiveMonitorCount == 1,
            "monitor esgotado permanece ativo para nova tentativa sem iniciar impressao novamente");
        printerCommandState = "Finished";
        for (var attempt = 0; attempt < 200 && printerCommandOperations.ListPendingProductionJobMonitors().Any(item => item.PrintJobId == "print-job-retry"); attempt++)
            await Task.Delay(10);
        Check(!printerCommandOperations.ListPendingProductionJobMonitors().Any(item => item.PrintJobId == "print-job-retry") &&
            printerCommandApiHandler.Requests.Count(request => request.Uri.AbsolutePath.EndsWith("/print-job-retry/metrics", StringComparison.Ordinal)) == 1,
            "monitor retenta e confirma conclusao apos recuperacao sem reiniciar o Agent");

        var disconnected = await DispatchPrinterCommand("{\"command\":{\"id\":\"printer-disconnect\",\"type\":\"disconnect_printer\",\"payload\":{" + octoPrinter + "}}}");
        Check(disconnected.Result!.Value.GetProperty("result").GetProperty("disconnected").GetBoolean() &&
            !disconnected.Result.Value.GetProperty("result").GetProperty("alreadyDisconnected").GetBoolean() && printerCommandManager.ActiveConnectionCount == 0,
            "dispatcher C# desconecta sessao e reporta estado compativel com o contrato atual");
    }
}
finally
{
    try { Directory.Delete(tempRoot, true); } catch { }
}

var apiHandler = new ContractHandler();
using (var apiHttp = new HttpClient(apiHandler))
using (var api = new AgentCloudClient(new Uri("https://api.example.test"), apiHttp))
{
    var paired = await api.PairAsync("a1b2-c3d4", "PC-TESTE", "win32", "x64", "0.1.25");
    Check(paired.AgentId == "agent-42" && paired.AgentSecret == "secret-from-api", "pareamento C# interpreta resposta atual da API");
    Check(apiHandler.LastRequest?.RequestUri?.AbsolutePath == "/api/agents/pair", "pareamento usa rota atual sem alterar o backend");
    using var body = JsonDocument.Parse(apiHandler.LastBody!);
    Check(body.RootElement.GetProperty("code").GetString() == "A1B2-C3D4" && body.RootElement.GetProperty("version").GetString() == "0.1.25", "pareamento envia codigo normalizado e versao");

    await api.VerifyAsync(paired);
    Check(apiHandler.LastRequest?.RequestUri?.AbsolutePath == "/api/agents/verify" && apiHandler.LastRequest.Headers.Contains("x-agent-id") && apiHandler.LastRequest.Headers.Contains("x-agent-secret"), "verificacao usa os cabecalhos de credencial existentes");

    await api.SendHeartbeatAsync(paired, new { version = "0.1.25", connected = true });
    Check(apiHandler.LastRequest?.RequestUri?.AbsolutePath == "/api/agents/heartbeat" && apiHandler.LastRequest.Headers.Contains("x-agent-id") && apiHandler.LastBody?.Contains("\"connected\":true", StringComparison.Ordinal) == true, "heartbeat C# usa rota autenticada e payload JSON atual");
    await api.GetPendingCommandAsync(paired);
    Check(apiHandler.LastRequest?.RequestUri?.AbsolutePath == "/api/agents/commands/pending" && apiHandler.LastRequest.Method == HttpMethod.Get, "consulta de comandos pendentes C# usa rota atual");
    await api.GetRegisteredPrintersForReconnectAsync(paired);
    Check(apiHandler.LastRequest?.RequestUri?.AbsolutePath == "/api/agents/printers/reconnect" && apiHandler.LastRequest.Method == HttpMethod.Get, "reconexão de impressoras registradas C# usa rota atual");
    var rotation = await api.RotateCredentialAsync(paired);
    Check(apiHandler.LastRequest?.RequestUri?.AbsolutePath == "/api/agents/credential/rotate" && rotation.GetProperty("credentialVersion").GetInt32() == 2, "rotação C# usa a rota atual e interpreta a versão pendente");
    var pendingCredentials = paired with { AgentSecret = rotation.GetProperty("agentSecret").GetString()!, PendingCredentialVersion = 2 };
    var confirmedRotation = await api.ConfirmCredentialRotationAsync(pendingCredentials);
    Check(apiHandler.LastRequest?.RequestUri?.AbsolutePath == "/api/agents/credential/rotate/confirm" && apiHandler.LastRequest.Headers.GetValues("x-agent-secret").Single() == "rotated-test-secret" && confirmedRotation.GetProperty("credentialVersion").GetInt32() == 2, "confirmação C# usa o segredo novo e finaliza a versão pendente");

    await api.CompleteCommandAsync(paired, "command/42", success: false, new { success = false, error = "fixture" });
    Check(apiHandler.LastRequest?.RequestUri?.AbsolutePath == "/api/agents/commands/command%2F42/complete", "conclusão C# codifica o ID do comando na rota");
    using (var completion = JsonDocument.Parse(apiHandler.LastBody!))
        Check(!completion.RootElement.GetProperty("success").GetBoolean() && completion.RootElement.GetProperty("result").GetProperty("error").GetString() == "fixture", "conclusão C# preserva resultado e indicador de falha do comando");

    await api.ReportCommandProgressAsync(paired, "command-43", new { stage = "slicing", percent = 50 });
    Check(apiHandler.LastRequest?.RequestUri?.AbsolutePath == "/api/agents/commands/command-43/progress" && apiHandler.LastBody?.Contains("\"percent\":50", StringComparison.Ordinal) == true, "progresso de comando C# usa payload atual");
    var requestCountBeforeEmptyEvents = apiHandler.RequestCount;
    var emptyEvents = await api.SyncEventsAsync(paired, Array.Empty<object>());
    Check(emptyEvents.GetProperty("accepted").GetInt32() == 0 && apiHandler.RequestCount == requestCountBeforeEmptyEvents, "sincronização vazia de eventos não cria chamada de rede");
    await api.SyncEventsAsync(paired, [new { type = "printer.status", state = "idle" }]);
    Check(apiHandler.LastRequest?.RequestUri?.AbsolutePath == "/api/agents/sync-events" && apiHandler.LastBody?.Contains("printer.status", StringComparison.Ordinal) == true, "eventos C# são enviados em lote pela rota atual");

    var uploadPath = Path.Combine(Path.GetTempPath(), "fila-agent-cloud-test-" + Guid.NewGuid().ToString("N") + ".gcode");
    await File.WriteAllTextAsync(uploadPath, "; sliced artifact fixture\nG28\nM104 S210\n");
    try
    {
        var artifactInfo = new FileInfo(uploadPath);
        var artifact = new OrcaSliceArtifact("gcode", uploadPath, new string('a', 64), artifactInfo.Length,
            new OrcaProfile("bambu-p1s-pla-basic", "2.4.2", ["machine.json"], ["filament.json"]), "", "");
        await api.UploadSlicedPrintArtifactAsync(paired, "print job/42", artifact, "idempotency-fixture",
            new PrintJobEstimate(EstimatedPrintSeconds: 900, EstimatedFilamentGrams: 12.5, EstimatedFilamentMillimeters: 420));
        var artifactRequest = apiHandler.LastRequest ?? throw new InvalidOperationException("Request de slicing ausente.");
        Check(artifactRequest.RequestUri?.AbsolutePath == "/api/agents/print-jobs/print%20job%2F42/slicing-artifact" && artifactRequest.Method == HttpMethod.Post, "upload C# de G-code usa rota de Production Job codificada");
        Check(artifactRequest.Headers.GetValues("x-agent-file-name").Single() == Path.GetFileName(uploadPath) && artifactRequest.Headers.GetValues("x-agent-file-format").Single() == "gcode" && artifactRequest.Headers.GetValues("x-agent-idempotency-key").Single() == "idempotency-fixture" && !artifactRequest.Headers.Contains("x-printflow-file-name"), "upload C# envia somente metadados atuais do Agent");
        Check(artifactRequest.Headers.GetValues("x-agent-slicer-profile-id").Single() == "bambu-p1s-pla-basic" && artifactRequest.Headers.GetValues("x-agent-estimated-print-seconds").Single() == "900" && !artifactRequest.Headers.Contains("x-printflow-estimated-print-seconds") && apiHandler.LastBody?.Contains("M104 S210", StringComparison.Ordinal) == true, "upload C# transmite perfil, métricas e bytes do G-code fatiado sem aliases legados");
    }
    finally { try { File.Delete(uploadPath); } catch { } }
}

var runtimeLoopRoot = Path.Combine(tempRoot, "runtime-loop");
try
{
var runtimeLoopProtector = new ReversibleTestProtector();
var runtimeLoopCredentialUser = new PrinterCredentialUserContext("fixture-host", "fixture-user", @"C:\fixture");
var runtimeLoopCredentials = new AgentCredentialStore(runtimeLoopRoot, runtimeLoopProtector);
using var runtimeLoopPrinterCredentials = new AgentPrinterCredentialStore(runtimeLoopRoot, runtimeLoopProtector, runtimeLoopCredentialUser);
using var runtimeLoopOperations = new AgentLocalOperationsStore(Path.Combine(runtimeLoopRoot, "agent-operations.sqlite"));
runtimeLoopOperations.QueueProductionMetric("runtime-metric", new { status = "completed", idempotencyKey = "runtime-loop-metric" });
runtimeLoopOperations.QueueEvent("runtime.ready", new { version = "0.1.25" });
var heartbeatSeen = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
var pendingPollSeen = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
var pendingPollAfterModeSeen = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
var pendingPollAfterRealtimeEventSeen = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
var pendingPollCount = 0;
var queuedFixture = 0;
var queuedDrained = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
var runtimeMetricSeen = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
var runtimeEventSeen = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
var cloudPairSeen = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
HttpResponseMessage MarkCloudPair()
{
    cloudPairSeen.TrySetResult();
    return JsonResponse("{\"agentId\":\"agent-loop\",\"agentSecret\":\"secret-loop\",\"tenantId\":\"tenant-loop\",\"tenantName\":\"Teste\",\"machineName\":\"PC-LOOP\"}");
}
HttpResponseMessage MarkHeartbeat()
{
    heartbeatSeen.TrySetResult();
    return JsonResponse("{\"ok\":true}");
}
HttpResponseMessage MarkPendingPoll()
{
    pendingPollSeen.TrySetResult();
    var count = Interlocked.Increment(ref pendingPollCount);
    if (count >= 2) pendingPollAfterModeSeen.TrySetResult();
    if (count >= 3) pendingPollAfterRealtimeEventSeen.TrySetResult();
    var next = Interlocked.Increment(ref queuedFixture);
    if (next == 101 || next == 102)
        return JsonResponse($"{{\"command\":{{\"id\":\"queued-{next}\",\"type\":\"printer_status\",\"payload\":{{}}}}}}");
    if (next == 103) queuedDrained.TrySetResult();
    return JsonResponse("{\"command\":null}");
}
HttpResponseMessage MarkRuntimeMetric()
{
    runtimeMetricSeen.TrySetResult();
    return JsonResponse("{\"ok\":true}");
}
HttpResponseMessage MarkRuntimeEvent()
{
    runtimeEventSeen.TrySetResult();
    return JsonResponse("{\"accepted\":1}");
}
var runtimeLoopHandler = new PrinterAdapterHttpHandler(request => request.Uri.AbsolutePath switch
{
    "/api/agents/pair" => MarkCloudPair(),
    "/api/agents/verify" => JsonResponse("{\"ok\":true}"),
    "/api/agents/credential/rotate" => JsonResponse("{\"ok\":true}"),
    "/api/agents/printers/reconnect" => JsonResponse("{\"printers\":[]}"),
    "/api/agents/heartbeat" => MarkHeartbeat(),
    "/api/agents/commands/pending" => MarkPendingPoll(),
    "/api/agents/print-jobs/runtime-metric/metrics" => MarkRuntimeMetric(),
    "/api/agents/sync-events" => MarkRuntimeEvent(),
    _ => JsonResponse("{\"ok\":true}")
});
using (var runtimeLoopHttp = new HttpClient(runtimeLoopHandler))
using (var runtimeLoopCloud = new AgentCloudClient(new Uri("https://api.example.test"), runtimeLoopHttp))
{
    await using var runtimeLoopPrinterManager = new AgentPrinterConnectionManager(runtimeLoopCloud, runtimeLoopPrinterCredentials);
    var runtimeLoopCache = new AgentPrintFileCache(runtimeLoopCloud, Path.Combine(runtimeLoopRoot, "cache"));
    using var runtimeLoopPrinterCommands = new AgentPrinterCommandHandler(runtimeLoopCloud, runtimeLoopOperations,
        runtimeLoopPrinterManager, runtimeLoopCache);
    var runtimeLoopSlicing = new ProductionJobSlicingCommandHandler(runtimeLoopCloud, runtimeLoopOperations,
        new ProductionJobSlicingService(runtimeLoopCloud, runtimeLoopCache,
            environment: new Dictionary<string, string?>()));
    var runtimeLoopPolling = new AgentCommandPollingService(runtimeLoopCloud, runtimeLoopOperations,
        runtimeLoopPrinterCommands, runtimeLoopSlicing);
    var runtimeLoopStartup = new AgentRuntimeStartupService(runtimeLoopCloud, runtimeLoopCredentials,
        runtimeLoopPrinterManager, "PC-LOOP", "win32", "x64", "0.1.25");
    var runtimeLoopRealtime = new TestRealtimeNotificationClient();
    var runtimeLoopStatus = new AgentRuntimeStatusState();
    var runtimeLoopPort = GetFreePort();
    var runtimeLoopLocalServer = new AgentLocalServer(runtimeLoopPort, [], runtimeLoopCredentials,
        () => runtimeLoopStatus.Snapshot);
    var runtimeLoop = new AgentRuntimeLoop(runtimeLoopStartup, runtimeLoopCredentials, runtimeLoopCloud,
        runtimeLoopPolling, runtimeLoopLocalServer, runtimeLoopStatus,
        () => new { version = "0.1.25", machineName = "PC-LOOP", connected = true },
        heartbeatInterval: TimeSpan.FromMilliseconds(50),
        commandPollInterval: TimeSpan.FromSeconds(10),
        commandPollMaxInterval: TimeSpan.FromSeconds(10),
        retryInitialInterval: TimeSpan.FromMilliseconds(30),
        retryMaxInterval: TimeSpan.FromMilliseconds(1000),
        realtimeNotifications: runtimeLoopRealtime,
        webSocketCommandPollInterval: TimeSpan.FromSeconds(30),
        sseCommandPollInterval: TimeSpan.FromSeconds(30));
    using var runtimeLoopCancellation = new CancellationTokenSource();
    var runtimeLoopTask = Task.Run(() => runtimeLoop.RunAsync(runtimeLoopCancellation.Token));
    using var localPairingHttp = new HttpClient();
    await Task.Delay(500);
    using var localPairingResponse = await localPairingHttp.PostAsync(
        $"http://127.0.0.1:{runtimeLoopPort}/pair",
        new StringContent("{\"code\":\"AB12-CD34\"}", Encoding.UTF8, "application/json"));
    Check(localPairingResponse.StatusCode == HttpStatusCode.Accepted,
        "runtime C# aceita pareamento local pela porta loopback sem iniciar Node");
    await cloudPairSeen.Task.WaitAsync(TimeSpan.FromMilliseconds(250));
    Check(cloudPairSeen.Task.IsCompleted,
        "runtime C# consome codigo de pareamento sem backoff exponencial quando nao ha credencial");
    await Task.WhenAll(heartbeatSeen.Task.WaitAsync(TimeSpan.FromSeconds(3)),
        pendingPollSeen.Task.WaitAsync(TimeSpan.FromSeconds(3)),
        runtimeMetricSeen.Task.WaitAsync(TimeSpan.FromSeconds(3)),
        runtimeEventSeen.Task.WaitAsync(TimeSpan.FromSeconds(3)));
    await runtimeLoopRealtime.Started.Task.WaitAsync(TimeSpan.FromSeconds(3));
    runtimeLoopRealtime.SetMode("websocket");
    await pendingPollAfterModeSeen.Task.WaitAsync(TimeSpan.FromSeconds(1));
    runtimeLoopRealtime.NotifyCommandAvailable();
    await pendingPollAfterRealtimeEventSeen.Task.WaitAsync(TimeSpan.FromSeconds(1));
    Interlocked.Exchange(ref queuedFixture, 100);
    runtimeLoopRealtime.NotifyCommandAvailable();
    await queuedDrained.Task.WaitAsync(TimeSpan.FromSeconds(5));
    Check(runtimeLoopHandler.Requests.Count(request => request.Uri.AbsolutePath.EndsWith("/complete", StringComparison.Ordinal)) >= 2,
        "realtime drena comandos acumulados sem esperar polling longo");
    for (var attempt = 0; attempt < 30 && !runtimeLoopStatus.Snapshot.CloudConnected; attempt++)
        await Task.Delay(10);
    var runtimeLoopHealth = await localPairingHttp.GetStringAsync($"http://127.0.0.1:{runtimeLoopPort}/healthz");
    using var runtimeLoopHealthDocument = JsonDocument.Parse(runtimeLoopHealth);
    var runtimeLoopPaths = runtimeLoopHandler.Requests.Select(request => request.Uri.AbsolutePath).ToArray();
    Check(runtimeLoopHealthDocument.RootElement.GetProperty("paired").GetBoolean() &&
        runtimeLoopHealthDocument.RootElement.GetProperty("cloudConnected").GetBoolean() &&
        runtimeLoopHealthDocument.RootElement.GetProperty("realtimeMode").GetString() == "websocket" &&
        runtimeLoopPaths.Contains("/api/agents/pair") && runtimeLoopPaths.Contains("/api/agents/verify") &&
        runtimeLoopPaths.Contains("/api/agents/printers/reconnect") && runtimeLoopPaths.Contains("/api/agents/heartbeat") &&
        runtimeLoopPaths.Contains("/api/agents/commands/pending") &&
        runtimeLoopPaths.Contains("/api/agents/print-jobs/runtime-metric/metrics") &&
        runtimeLoopPaths.Contains("/api/agents/sync-events") &&
        runtimeLoopOperations.ListPendingEvents().Count == 0 &&
        runtimeLoopOperations.GetPendingCounts().Metrics == 0,
        "runtime C# persiste pareamento, confirma health local, mantém heartbeat/polling e sincroniza eventos e métricas");
    runtimeLoopCancellation.Cancel();
    await runtimeLoopTask.WaitAsync(TimeSpan.FromSeconds(3));
}
var compositionRoot = Path.Combine(tempRoot, "runtime-composition");
var compositionPort = GetFreePort();
var compositionConfiguration = new AgentConfiguration("DEVELOPMENT", new Uri("http://127.0.0.1:3333"),
    new Uri("ws://127.0.0.1:3333"), [], compositionPort, compositionRoot,
    Path.Combine(compositionRoot, "logs"), "9.8.7");
await using (var composition = new AgentRuntimeComposition(compositionConfiguration, dataProtector: new ReversibleTestProtector()))
using (var compositionCancellation = new CancellationTokenSource())
using (var compositionHttp = new HttpClient())
{
    var compositionTask = composition.RunAsync(compositionCancellation.Token);
    var healthText = await compositionHttp.GetStringAsync($"http://127.0.0.1:{compositionPort}/healthz").WaitAsync(TimeSpan.FromSeconds(3));
    using var healthDocument = JsonDocument.Parse(healthText);
    Check(healthDocument.RootElement.GetProperty("ok").GetBoolean() &&
        !healthDocument.RootElement.GetProperty("paired").GetBoolean() &&
        healthDocument.RootElement.GetProperty("version").GetString() == "9.8.7" &&
        Directory.Exists(Path.Combine(compositionRoot, "temp")) &&
        Directory.Exists(Path.Combine(compositionRoot, "cache", "files")),
        "composicao de runtime inicia /healthz em C#, usa versao do pacote e prepara diretórios locais sem pareamento");
    compositionCancellation.Cancel();
    await compositionTask.WaitAsync(TimeSpan.FromSeconds(3));
}
}
finally
{
    try { if (Directory.Exists(runtimeLoopRoot)) Directory.Delete(runtimeLoopRoot, recursive: true); } catch { }
}

Console.WriteLine($"C# runtime contract checks passed: {assertions}");
return 0;
}
catch (Exception error)
{
    Console.Error.WriteLine($"C# runtime contract checks failed after {assertions} assertions: {error}");
    return 1;
}

static int GetFreePort()
{
    using var listener = new TcpListener(IPAddress.Loopback, 0);
    listener.Start();
    return ((IPEndPoint)listener.LocalEndpoint).Port;
}

static async Task<string> ReadHttpHeadersAsync(Stream stream, CancellationToken cancellationToken)
{
    using var headers = new MemoryStream();
    var oneByte = new byte[1];
    var matched = 0;
    var terminator = new byte[] { 13, 10, 13, 10 };
    while (headers.Length < 16 * 1024)
    {
        if (await stream.ReadAsync(oneByte, cancellationToken) == 0)
            throw new EndOfStreamException("Conexao terminou antes dos cabecalhos HTTP.");
        headers.WriteByte(oneByte[0]);
        matched = oneByte[0] == terminator[matched] ? matched + 1 : oneByte[0] == terminator[0] ? 1 : 0;
        if (matched == terminator.Length) return Encoding.ASCII.GetString(headers.ToArray());
    }
    throw new InvalidDataException("Cabecalhos HTTP excederam limite de teste.");
}

static string ReadHttpHeader(string request, string name)
{
    foreach (var line in request.Split("\r\n", StringSplitOptions.RemoveEmptyEntries).Skip(1))
    {
        var separator = line.IndexOf(':');
        if (separator > 0 && string.Equals(line[..separator], name, StringComparison.OrdinalIgnoreCase))
            return line[(separator + 1)..].Trim();
    }
    return string.Empty;
}

static async Task WriteWebSocketTextFrameAsync(Stream stream, string message, CancellationToken cancellationToken)
{
    var payload = Encoding.UTF8.GetBytes(message);
    if (payload.Length >= 126) throw new ArgumentOutOfRangeException(nameof(message), "Quadro de teste deve usar tamanho curto.");
    var frame = new byte[payload.Length + 2];
    frame[0] = 0x81;
    frame[1] = checked((byte)payload.Length);
    payload.CopyTo(frame, 2);
    await stream.WriteAsync(frame, cancellationToken);
}

static async Task RunOrcaPlateTemperatureLiveAsync(string executable, string engineVersion, Action<bool, string> check)
{
    var root = Directory.CreateTempSubdirectory("fila-orca-plate-temperature-live-").FullName;
    Console.WriteLine("Orca plate temperature live evidence: " + root);
    const string mesh = "<mesh><vertices><vertex x=\"0\" y=\"0\" z=\"0\"/><vertex x=\"10\" y=\"0\" z=\"0\"/><vertex x=\"0\" y=\"10\" z=\"0\"/><vertex x=\"0\" y=\"0\" z=\"10\"/></vertices><triangles><triangle v1=\"0\" v2=\"2\" v3=\"1\"/><triangle v1=\"0\" v2=\"1\" v3=\"3\"/><triangle v1=\"0\" v2=\"3\" v3=\"2\"/><triangle v1=\"1\" v2=\"2\" v3=\"3\"/></triangles></mesh>";
    string Model(string resources, string build) =>
        $"<model unit=\"millimeter\" xmlns=\"http://schemas.microsoft.com/3dmanufacturing/core/2015/02\"><metadata name=\"Application\">OrcaSlicer-{engineVersion}</metadata><metadata name=\"BambuStudio:3mfVersion\">1</metadata><resources>{resources}</resources><build>{build}</build></model>";
    static void Package(string path, string model, string? project = null, string? plates = null)
    {
        using var archive = ZipFile.Open(path, ZipArchiveMode.Create);
        var entries = new Dictionary<string, string>
        {
            ["[Content_Types].xml"] = "<Types xmlns=\"http://schemas.openxmlformats.org/package/2006/content-types\"><Default Extension=\"rels\" ContentType=\"application/vnd.openxmlformats-package.relationships+xml\"/><Default Extension=\"model\" ContentType=\"application/vnd.ms-package.3dmanufacturing-3dmodel+xml\"/><Default Extension=\"config\" ContentType=\"application/xml\"/></Types>",
            ["_rels/.rels"] = "<Relationships xmlns=\"http://schemas.openxmlformats.org/package/2006/relationships\"><Relationship Target=\"/3D/3dmodel.model\" Id=\"rel0\" Type=\"http://schemas.microsoft.com/3dmanufacturing/2013/01/3dmodel\"/></Relationships>",
            ["3D/3dmodel.model"] = model
        };
        if (project is not null) entries["Metadata/project_settings.config"] = project;
        if (plates is not null) entries["Metadata/model_settings.config"] = plates;
        foreach (var (name, value) in entries)
        {
            using var writer = new StreamWriter(archive.CreateEntry(name).Open());
            writer.Write(value);
        }
    }
    var seed = Path.Combine(root, "seed.3mf");
    Package(seed, Model("<object id=\"1\" type=\"model\">" + mesh + "</object>", "<item objectid=\"1\"/>")
        .Replace("<metadata name=\"BambuStudio:3mfVersion\">1</metadata>", string.Empty, StringComparison.Ordinal)
        .Replace($"<metadata name=\"Application\">OrcaSlicer-{engineVersion}</metadata>", string.Empty, StringComparison.Ordinal));
    var service = new OrcaSlicerService();
    var profile = OrcaSlicerService.ResolveOfficialProfile("Bambu Lab", "A1 mini", executable, engineVersion);
    var seedArtifact = await service.SliceAsync(executable, seed, Path.Combine(root, "seed", "output.gcode.3mf"), profile,
        exportGcode3mf: true, timeout: TimeSpan.FromMinutes(2));
    Dictionary<string, JsonElement> settings;
    using (var archive = ZipFile.OpenRead(seedArtifact.OutputPath))
    using (var reader = new StreamReader(archive.GetEntry("Metadata/project_settings.config")!.Open()))
        settings = JsonSerializer.Deserialize<Dictionary<string, JsonElement>>(await reader.ReadToEndAsync())!;
    settings["curr_bed_type"] = JsonSerializer.SerializeToElement("Textured PEI Plate");
    settings["textured_plate_temp"] = JsonSerializer.SerializeToElement(new[] { "60" });
    settings["textured_plate_temp_initial_layer"] = JsonSerializer.SerializeToElement(new[] { "60" });
    settings["cool_plate_temp"] = JsonSerializer.SerializeToElement(new[] { "35" });
    settings["cool_plate_temp_initial_layer"] = JsonSerializer.SerializeToElement(new[] { "35" });
    // Orca 2.4.2 PartPlateList uses bed width * (1 + 1/5) for the next plate's origin: 180 * 1.2 = 216.
    var model = Model("<object id=\"1\" type=\"model\">" + mesh + "</object><object id=\"2\" type=\"model\">" + mesh + "</object>",
        "<item objectid=\"1\" transform=\"1 0 0 0 1 0 0 0 1 50 50 0\" printable=\"1\"/><item objectid=\"2\" transform=\"1 0 0 0 1 0 0 0 1 266 50 0\" printable=\"1\"/>");
    var plates = "<config><object id=\"1\"><metadata key=\"extruder\" value=\"1\"/></object><object id=\"2\"><metadata key=\"extruder\" value=\"1\"/></object>" +
        "<plate><metadata key=\"plater_id\" value=\"1\"/><metadata key=\"bed_type\" value=\"Cool Plate\"/><model_instance><metadata key=\"object_id\" value=\"1\"/><metadata key=\"instance_id\" value=\"0\"/></model_instance></plate>" +
        "<plate><metadata key=\"plater_id\" value=\"2\"/><metadata key=\"bed_type\" value=\"Default Plate\"/><model_instance><metadata key=\"object_id\" value=\"2\"/><metadata key=\"instance_id\" value=\"0\"/></model_instance></plate></config>";
    var input = Path.Combine(root, "two-plates.3mf");
    Package(input, model, JsonSerializer.Serialize(settings), plates);
    foreach (var (plate, temperature) in new[] { (1, 35), (2, 60) })
    {
        var recipe = new OrcaPrintRecipe(null, null, null, temperature, null, null, null, null, plate);
        check(Orca3mfRecipeConflictChecker.FindConflicts(input, recipe).Count == 0,
            $"Orca real preflight aceita placa {plate} com mesa {temperature}");
        check(Orca3mfRecipeConflictChecker.FindConflicts(input, recipe with { BedTemperature = temperature == 35 ? 60 : 35 })
            .Any(conflict => conflict.Parameter == "bedTemperature"), $"Orca real preflight rejeita receita da outra placa {plate}");
        var output = Path.Combine(root, "plate-" + plate, "output.gcode.3mf");
        var artifact = await service.SliceAsync(executable, input, output, profile, exportGcode3mf: true,
            useEmbeddedProjectSettings: true, recipe: recipe, timeout: TimeSpan.FromMinutes(2));
        using var archive = ZipFile.OpenRead(artifact.OutputPath);
        using var reader = new StreamReader(archive.GetEntry($"Metadata/plate_{plate}.gcode")!.Open());
        var gcode = await reader.ReadToEndAsync();
        check(artifact.PlateIndex == plate && gcode.Split('\n').Any(line => line.Split(';', 2)[0].Trim() == $"M190 S{temperature}"),
            $"Orca real placa {plate} emite espera de mesa {temperature} no G-code correspondente");
        var metrics = await OrcaGcodeMetricsReader.ReadAsync(artifact.OutputPath, plateIndex: plate);
        check(metrics.EstimatedPrintSeconds > 0 && metrics.EstimatedFilamentMillimeters > 0,
            $"Orca real placa {plate} possui geometria fatiada e metricas positivas");
    }
}

static async Task<int> RunOrcaLiveSmokeAsync(string executablePath, string? applicationBaseDirectory = null)
{
    var environment = applicationBaseDirectory is null
        ? new Dictionary<string, string?>()
        : new Dictionary<string, string?> { ["FILA_AGENT_ORCA_SLICER_PATH"] = @"C:\Program Files\WindowsApps\OrcaSlicer.Store\orca-slicer.exe" };
    var configuredExecutable = OrcaSlicerService.ResolveConfiguredExecutable(environment, applicationBaseDirectory: applicationBaseDirectory);
    if (string.IsNullOrWhiteSpace(executablePath) || !string.Equals(Path.GetFullPath(executablePath), configuredExecutable, StringComparison.OrdinalIgnoreCase))
        throw new InvalidOperationException("O resolver automático não encontrou o OrcaSlicer validado deste PC.");

    var root = Path.Combine(Path.GetTempPath(), "fila-agent-orca-smoke-" + Guid.NewGuid().ToString("N"));
    Directory.CreateDirectory(root);
    var inputPath = Path.Combine(root, "local-test-cube.3mf");
    var outputPath = Path.Combine(root, "sliced", "local-test-cube.gcode");
    await using (var file = File.Create(inputPath))
    using (var archive = new ZipArchive(file, ZipArchiveMode.Create))
    {
        await WriteEntryAsync(archive, "[Content_Types].xml", """
            <?xml version="1.0" encoding="UTF-8"?>
            <Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
              <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml" />
              <Default Extension="model" ContentType="application/vnd.ms-package.3dmanufacturing-3dmodel+xml" />
            </Types>
            """);
        await WriteEntryAsync(archive, "_rels/.rels", """
            <?xml version="1.0" encoding="UTF-8"?>
            <Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
              <Relationship Target="/3D/3dmodel.model" Id="rel0" Type="http://schemas.microsoft.com/3dmanufacturing/2013/01/3dmodel" />
            </Relationships>
            """);
        await WriteEntryAsync(archive, "3D/3dmodel.model", """
            <?xml version="1.0" encoding="UTF-8"?>
            <model unit="millimeter" xml:lang="en-US" xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02">
              <resources>
                <object id="1" type="model" name="Fila Agent local smoke cube">
                  <mesh>
                    <vertices>
                      <vertex x="0" y="0" z="0" /><vertex x="20" y="0" z="0" />
                      <vertex x="20" y="20" z="0" /><vertex x="0" y="20" z="0" />
                      <vertex x="0" y="0" z="20" /><vertex x="20" y="0" z="20" />
                      <vertex x="20" y="20" z="20" /><vertex x="0" y="20" z="20" />
                    </vertices>
                    <triangles>
                      <triangle v1="0" v2="2" v3="1" /><triangle v1="0" v2="3" v3="2" />
                      <triangle v1="4" v2="5" v3="6" /><triangle v1="4" v2="6" v3="7" />
                      <triangle v1="0" v2="1" v3="5" /><triangle v1="0" v2="5" v3="4" />
                      <triangle v1="3" v2="7" v3="6" /><triangle v1="3" v2="6" v3="2" />
                      <triangle v1="0" v2="4" v3="7" /><triangle v1="0" v2="7" v3="3" />
                      <triangle v1="1" v2="2" v3="6" /><triangle v1="1" v2="6" v3="5" />
                    </triangles>
                  </mesh>
                </object>
              </resources>
              <build><item objectid="1" /></build>
            </model>
            """);
    }

    var result = await new OrcaSlicerService().SliceModelAsync(
        Path.GetFullPath(executablePath), inputPath, outputPath, "Bambu Lab", "P1S", timeout: TimeSpan.FromMinutes(5));
    if (result.Metrics.EstimatedPrintSeconds is null || result.Metrics.EstimatedFilamentMillimeters is null)
        throw new InvalidDataException("OrcaSlicer concluiu o fatiamento, mas as métricas de tempo ou filamento não foram lidas.");
    Console.WriteLine($"Local Orca smoke passed: version={result.Profile.Version}, triangles={result.Analysis.TriangleCount}, gcodeBytes={result.Artifact.SizeBytes}, sha256={result.Artifact.Sha256}");
    Console.WriteLine($"model={inputPath}");
    Console.WriteLine($"gcode={result.Artifact.OutputPath}");
    Console.WriteLine($"estimatedSeconds={result.Metrics.EstimatedPrintSeconds?.ToString(CultureInfo.InvariantCulture) ?? "n/a"}; filamentGrams={result.Metrics.EstimatedFilamentGrams?.ToString(CultureInfo.InvariantCulture) ?? "n/a"}; filamentMillimeters={result.Metrics.EstimatedFilamentMillimeters?.ToString(CultureInfo.InvariantCulture) ?? "n/a"}");
    return 0;

    static async Task WriteEntryAsync(ZipArchive archive, string name, string content)
    {
        var entry = archive.CreateEntry(name);
        await using var entryStream = entry.Open();
        await entryStream.WriteAsync(Encoding.UTF8.GetBytes(content));
    }
}

static HttpResponseMessage JsonResponse(string body) => new(HttpStatusCode.OK)
{
    Content = new StringContent(body, Encoding.UTF8, "application/json")
};

sealed class ContractHandler : HttpMessageHandler
{
    public HttpRequestMessage? LastRequest { get; private set; }
    public string? LastBody { get; private set; }
    public int RequestCount { get; private set; }

    protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancellationToken)
    {
        RequestCount++;
        LastRequest = request;
        LastBody = request.Content is null ? null : await request.Content.ReadAsStringAsync(cancellationToken);
        var body = request.RequestUri?.AbsolutePath switch
        {
            "/api/agents/pair" => "{\"agentId\":\"agent-42\",\"agentSecret\":\"secret-from-api\",\"tenantId\":\"tenant-1\",\"tenantName\":\"Conta de teste\",\"machineName\":\"PC-TESTE\"}",
            "/api/agents/credential/rotate" => "{\"agentSecret\":\"rotated-test-secret\",\"credentialVersion\":2}",
            "/api/agents/credential/rotate/confirm" => "{\"credentialVersion\":2}",
            _ => "{\"ok\":true}"
        };
        return new HttpResponseMessage(HttpStatusCode.OK) { Content = new StringContent(body, Encoding.UTF8, "application/json") };
    }
}

sealed class RealtimeSseHandler(string responseBody) : HttpMessageHandler
{
    public string? LastPath { get; private set; }
    public string? LastAgentId { get; private set; }
    public string? LastAgentSecret { get; private set; }
    public string? LastAccept { get; private set; }

    protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancellationToken)
    {
        LastPath = request.RequestUri?.AbsolutePath;
        LastAgentId = request.Headers.TryGetValues("x-agent-id", out var agentIds) ? agentIds.Single() : null;
        LastAgentSecret = request.Headers.TryGetValues("x-agent-secret", out var agentSecrets) ? agentSecrets.Single() : null;
        LastAccept = request.Headers.Accept.SingleOrDefault()?.MediaType;
        return Task.FromResult(new HttpResponseMessage(HttpStatusCode.OK)
        {
            Content = new StringContent(responseBody, Encoding.UTF8, "text/event-stream")
        });
    }
}

sealed class TestRealtimeNotificationClient : IAgentRealtimeNotificationClient
{
    private Action? _commandAvailable;
    private Action<string>? _modeChanged;
    public TaskCompletionSource Started { get; } = new(TaskCreationOptions.RunContinuationsAsynchronously);

    public async Task RunAsync(AgentCredentials credentials, Action commandAvailable, Action<string> modeChanged,
        CancellationToken cancellationToken = default)
    {
        _commandAvailable = commandAvailable;
        _modeChanged = modeChanged;
        Started.TrySetResult();
        try { await Task.Delay(Timeout.InfiniteTimeSpan, cancellationToken); }
        catch (OperationCanceledException) when (cancellationToken.IsCancellationRequested) { }
    }

    public void NotifyCommandAvailable() => _commandAvailable?.Invoke();
    public void SetMode(string mode) => _modeChanged?.Invoke(mode);
}

sealed class PrintFileCloudHandler(byte[] fileBytes) : HttpMessageHandler
{
    public int DownloadCount { get; private set; }
    public int UploadCount { get; private set; }
    public int CompletionCount { get; private set; }
    public bool FailCommandCompletions { get; set; }
    public bool? LastCompletionSuccess { get; private set; }
    public string? LastCompletionBody { get; private set; }
    public long? LastRangeStart { get; private set; }
    public string? LastDownloadQuery { get; private set; }
    public string? LastAgentId { get; private set; }
    public string? LastAgentSecret { get; private set; }
    public string? LastProfileId { get; private set; }
    public string? LastIdempotencyKey { get; private set; }
    public string? LastFileName { get; private set; }
    public string? LastFileFormat { get; private set; }
    public byte[]? LastUploadBytes { get; private set; }

    protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancellationToken)
    {
        LastAgentId = request.Headers.TryGetValues("x-agent-id", out var agentIds) ? agentIds.Single() : null;
        LastAgentSecret = request.Headers.TryGetValues("x-agent-secret", out var agentSecrets) ? agentSecrets.Single() : null;
        if (request.Method == HttpMethod.Get && request.RequestUri?.AbsolutePath == "/api/agents/print-file")
        {
            DownloadCount++;
            LastDownloadQuery = request.RequestUri.Query;
            LastRangeStart = request.Headers.Range?.Ranges.SingleOrDefault()?.From;
            if (LastRangeStart is { } offset)
            {
                if (offset >= fileBytes.LongLength)
                {
                    var unsatisfied = new HttpResponseMessage(HttpStatusCode.RequestedRangeNotSatisfiable);
                    unsatisfied.Content.Headers.ContentRange = new System.Net.Http.Headers.ContentRangeHeaderValue(fileBytes.LongLength);
                    return unsatisfied;
                }
                var remainder = fileBytes.AsMemory(checked((int)offset)).ToArray();
                var partial = new HttpResponseMessage(HttpStatusCode.PartialContent) { Content = new ByteArrayContent(remainder) };
                partial.Content.Headers.ContentRange = new System.Net.Http.Headers.ContentRangeHeaderValue(offset, fileBytes.LongLength - 1, fileBytes.LongLength);
                return partial;
            }
            return new HttpResponseMessage(HttpStatusCode.OK) { Content = new ByteArrayContent(fileBytes) };
        }

        if (request.Method == HttpMethod.Post && request.RequestUri?.AbsolutePath.EndsWith("/slicing-artifact", StringComparison.Ordinal) == true)
        {
            UploadCount++;
            LastFileName = request.Headers.TryGetValues("x-agent-file-name", out var fileNames) ? fileNames.Single() : null;
            LastFileFormat = request.Headers.TryGetValues("x-agent-file-format", out var formats) ? formats.Single() : null;
            LastProfileId = request.Headers.TryGetValues("x-agent-slicer-profile-id", out var profileIds) ? profileIds.Single() : null;
            LastIdempotencyKey = request.Headers.TryGetValues("x-agent-idempotency-key", out var idempotencyKeys) ? idempotencyKeys.Single() : null;
            LastUploadBytes = request.Content is null ? [] : await request.Content.ReadAsByteArrayAsync(cancellationToken);
            return new HttpResponseMessage(HttpStatusCode.OK)
            {
                Content = new StringContent("{\"artifact\":{\"storageKey\":\"gcode/fixture\",\"sha256\":\"fixture-hash\"}}", Encoding.UTF8, "application/json")
            };
        }

        if (request.Method == HttpMethod.Post && request.RequestUri?.AbsolutePath.Contains("/commands/", StringComparison.Ordinal) == true &&
            request.RequestUri.AbsolutePath.EndsWith("/complete", StringComparison.Ordinal))
        {
            CompletionCount++;
            LastCompletionBody = request.Content is null ? null : await request.Content.ReadAsStringAsync(cancellationToken);
            if (LastCompletionBody is not null)
            {
                using var body = JsonDocument.Parse(LastCompletionBody);
                LastCompletionSuccess = body.RootElement.GetProperty("success").GetBoolean();
            }
            return new HttpResponseMessage(FailCommandCompletions ? HttpStatusCode.ServiceUnavailable : HttpStatusCode.OK)
            {
                Content = new StringContent(FailCommandCompletions ? "{\"error\":\"fixture offline\"}" : "{\"ok\":true}", Encoding.UTF8, "application/json")
            };
        }

        return new HttpResponseMessage(HttpStatusCode.NotFound)
        {
            Content = new StringContent("{\"error\":\"fixture route not found\"}", Encoding.UTF8, "application/json")
        };
    }
}

sealed class ReversibleTestProtector : IAgentDataProtector
{
    public byte[] Protect(byte[] plaintext) => Transform(plaintext);
    public byte[] Unprotect(byte[] protectedData) => Transform(protectedData);
    private static byte[] Transform(byte[] value) => value.Select(item => (byte)(item ^ 0x5A)).ToArray();
}

sealed class UnavailableDpapiTestProtector : IAgentDataProtector
{
    public byte[] Protect(byte[] plaintext) => throw new System.Security.Cryptography.CryptographicException("The data protection operation was unsuccessful because the user profile is not loaded.");
    public byte[] Unprotect(byte[] protectedData) => throw new System.Security.Cryptography.CryptographicException("The data protection operation was unsuccessful because the user profile is not loaded.");
}

sealed class FakeOrcaProcessRunner(bool writeOutput, string engineVersion = "2.4.2", bool multiplePlates = false,
    string plateEntryName = "Metadata/plate_1.gcode", string? secondEngineVersion = null) : IExternalProcessRunner
{
    public int InvocationCount { get; private set; }
    public bool? LastUseShellExecute { get; private set; }
    public string[]? LastArguments { get; private set; }
    public bool RequirePinnedInput { get; init; }
    public bool SourceWasPinnedDuringSlice { get; private set; }
    public string? LastOutputDirectory { get; private set; }
    public string? LastOutputSha256 { get; private set; }

    public async Task<OrcaProcessResult> RunAsync(System.Diagnostics.ProcessStartInfo startInfo, TimeSpan timeout, CancellationToken cancellationToken = default)
    {
        InvocationCount++;
        LastUseShellExecute = startInfo.UseShellExecute;
        LastArguments = startInfo.ArgumentList.ToArray();
        SourceWasPinnedDuringSlice = File.Exists(startInfo.ArgumentList[0] + ".pin");
        if (RequirePinnedInput && !SourceWasPinnedDuringSlice) throw new InvalidOperationException("O arquivo de origem não estava fixado durante o slicing.");
        if (writeOutput)
        {
            var args = startInfo.ArgumentList.ToArray();
            var outputDirectory = args[Array.IndexOf(args, "--outputdir") + 1];
            var input = args[0];
            Directory.CreateDirectory(outputDirectory);
            LastOutputDirectory = outputDirectory;
            var generatedGcode = $"; generated by OrcaSlicer {engineVersion}\n; estimated printing time (normal mode) = 1h 2m 3s\n; total filament used [g] = 5.25\n; filament used [mm] = 1234.5\nG28\n";
            var exportIndex = Array.IndexOf(args, "--export-3mf");
            var generatedPath = exportIndex >= 0
                ? Path.Combine(outputDirectory, Path.GetFileName(args[exportIndex + 1]))
                : Path.Combine(outputDirectory, Path.ChangeExtension(Path.GetFileName(input), ".gcode"));
            if (exportIndex >= 0)
            {
                await using var packageStream = File.Create(generatedPath);
                using var package = new ZipArchive(packageStream, ZipArchiveMode.Create);
                var entry = package.CreateEntry(plateEntryName);
                await using (var entryStream = entry.Open())
                    await entryStream.WriteAsync(Encoding.UTF8.GetBytes(generatedGcode), cancellationToken);
                if (multiplePlates)
                {
                    var secondEntry = package.CreateEntry("Metadata/plate_2.gcode");
                    await using var secondEntryStream = secondEntry.Open();
                    await secondEntryStream.WriteAsync(Encoding.UTF8.GetBytes($"; generated by OrcaSlicer {secondEngineVersion ?? engineVersion}\n; total estimated time: 2m\n; total filament used [g] = 9.5\nG28\n"), cancellationToken);
                }
            }
            else
            {
                await File.WriteAllTextAsync(generatedPath, generatedGcode, cancellationToken);
                if (multiplePlates) await File.WriteAllTextAsync(Path.Combine(outputDirectory, "second-plate.gcode"), generatedGcode, cancellationToken);
            }
            LastOutputSha256 = Convert.ToHexString(System.Security.Cryptography.SHA256.HashData(await File.ReadAllBytesAsync(generatedPath, cancellationToken))).ToLowerInvariant();
        }
        return new OrcaProcessResult(0, "slice complete", string.Empty);
    }
}

sealed class FakeSerialPortCatalog(IReadOnlyList<SerialPortCandidate> ports) : ISerialPortCatalog
{
    public IReadOnlyList<SerialPortCandidate> ListPorts() => ports;
}

sealed class FakeMarlinFirmwareProbe(Func<string, int, string?> response) : IMarlinFirmwareProbe
{
    public List<(string Port, int BaudRate)> Attempts { get; } = [];

    public Task<string?> ReadFirmwareAsync(string port, int baudRate, TimeSpan timeout, CancellationToken cancellationToken = default)
    {
        cancellationToken.ThrowIfCancellationRequested();
        Attempts.Add((port, baudRate));
        return Task.FromResult(response(port, baudRate));
    }
}

sealed class FakeMarlinSerialChannelFactory : IMarlinSerialChannelFactory
{
    public List<FakeMarlinSerialChannel> Channels { get; } = [];

    public IMarlinSerialChannel Open(string port, int baudRate)
    {
        var channel = new FakeMarlinSerialChannel(port, baudRate);
        Channels.Add(channel);
        return channel;
    }
}

sealed class FakeMarlinSerialChannel(string port, int baudRate) : IMarlinSerialChannel
{
    private readonly TaskCompletionSource _releaseFirstPrintCommand = new(TaskCreationOptions.RunContinuationsAsynchronously);
    private int _printCommandCount;
    public List<string> Commands { get; } = [];
    public List<string> RawCommands { get; } = [];
    public TaskCompletionSource FirstPrintCommandStarted { get; } = new(TaskCreationOptions.RunContinuationsAsynchronously);
    public bool IsOpen { get; private set; } = true;
    public string Port { get; } = port;
    public int BaudRate { get; } = baudRate;

    public async Task<IReadOnlyList<string>> SendCommandAsync(string command, TimeSpan timeout, CancellationToken cancellationToken = default)
    {
        cancellationToken.ThrowIfCancellationRequested();
        Commands.Add(command);
        if (command is "M105") return ["ok T:210.0 /220.0 B:60.0 /65.0"];
        if (command is "M114") return ["X:1.0 Y:2.0 Z:3.0", "ok"];
        if (command is "M115") return ["FIRMWARE_NAME:Marlin 2.1.2", "ok"];
        var printIndex = Interlocked.Increment(ref _printCommandCount);
        if (printIndex == 1)
        {
            FirstPrintCommandStarted.TrySetResult();
            await _releaseFirstPrintCommand.Task.WaitAsync(timeout, cancellationToken);
        }
        return ["ok"];
    }

    public Task WriteRawCommandAsync(string command, CancellationToken cancellationToken = default)
    {
        cancellationToken.ThrowIfCancellationRequested();
        RawCommands.Add(command);
        return Task.CompletedTask;
    }

    public void ReleaseFirstPrintCommand() => _releaseFirstPrintCommand.TrySetResult();

    public ValueTask DisposeAsync()
    {
        IsOpen = false;
        return ValueTask.CompletedTask;
    }
}

sealed class FakePrinterPortConnectProbe(HashSet<int> openPorts, Func<string, bool>? hostFilter = null) : IPrinterPortConnectProbe
{
    public List<(string Host, int Port, TimeSpan Timeout)> Attempts { get; } = [];

    public Task<bool> IsOpenAsync(string host, int port, TimeSpan timeout, CancellationToken cancellationToken = default)
    {
        cancellationToken.ThrowIfCancellationRequested();
        Attempts.Add((host, port, timeout));
        return Task.FromResult(openPorts.Contains(port) && (hostFilter?.Invoke(host) ?? true));
    }
}

sealed class PrinterDiscoveryHttpHandler(Func<HttpRequestMessage, HttpResponseMessage> respond) : HttpMessageHandler
{
    protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancellationToken)
    {
        cancellationToken.ThrowIfCancellationRequested();
        return Task.FromResult(respond(request));
    }
}

sealed record PrinterAdapterRequest(HttpMethod Method, Uri Uri, IReadOnlyDictionary<string, string> Headers, string Body)
{
    public string? GetHeader(string name) => Headers.TryGetValue(name, out var value) ? value : null;
}

sealed class PrinterAdapterHttpHandler(Func<PrinterAdapterRequest, HttpResponseMessage> respond) : HttpMessageHandler
{
    public ConcurrentQueue<PrinterAdapterRequest> Requests { get; } = new();

    protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancellationToken)
    {
        cancellationToken.ThrowIfCancellationRequested();
        var headers = request.Headers.ToDictionary(header => header.Key, header => string.Join(",", header.Value), StringComparer.OrdinalIgnoreCase);
        if (request.Content is not null)
        {
            foreach (var header in request.Content.Headers) headers[header.Key] = string.Join(",", header.Value);
        }
        var snapshot = new PrinterAdapterRequest(request.Method, request.RequestUri ?? throw new InvalidOperationException("Request URI ausente."), headers,
            request.Content is null ? string.Empty : await request.Content.ReadAsStringAsync(cancellationToken));
        Requests.Enqueue(snapshot);
        return respond(snapshot);
    }
}

sealed class FakeBambuMqttClientFactory(Exception? connectError = null, List<string>? events = null, bool subscriptionAccepted = true) : IBambuMqttClientFactory
{
    public List<FakeBambuMqttClient> Clients { get; } = [];

    public IBambuMqttClient Create()
    {
        var client = new FakeBambuMqttClient(connectError, events, subscriptionAccepted);
        Clients.Add(client);
        return client;
    }
}

sealed class FakeBambuMqttClient(Exception? connectError, List<string>? events, bool subscriptionAccepted = true) : IBambuMqttClient
{
    public Exception? StartPublishError { get; set; }
    public Action? OnStartPublish { get; set; }
    public Action? OnPushAll { get; set; }
    public bool IsConnected { get; private set; }
    public bool Disposed { get; private set; }
    public BambuMqttConnectionOptions? Options { get; private set; }
    public List<(string Topic, int Qos)> Subscriptions { get; } = [];
    public List<(string Topic, string Payload, int Qos)> Published { get; } = [];
    public event Action<BambuMqttMessage>? MessageReceived;
    public event Action? Disconnected;

    public void Emit(string payload) => MessageReceived?.Invoke(new BambuMqttMessage($"device/{Options!.Serial}/report", Encoding.UTF8.GetBytes(payload)));

    public Task ConnectAsync(BambuMqttConnectionOptions options, CancellationToken cancellationToken = default)
    {
        cancellationToken.ThrowIfCancellationRequested();
        Options = options;
        if (connectError is not null) throw connectError;
        IsConnected = true;
        return Task.CompletedTask;
    }

    public Task<bool> SubscribeAsync(string topic, int qos, CancellationToken cancellationToken = default)
    {
        cancellationToken.ThrowIfCancellationRequested();
        Subscriptions.Add((topic, qos));
        return Task.FromResult(subscriptionAccepted);
    }

    public Task PublishAsync(string topic, string payload, int qos, CancellationToken cancellationToken = default)
    {
        cancellationToken.ThrowIfCancellationRequested();
        Published.Add((topic, payload, qos));
        events?.Add("publish");
        using var document = JsonDocument.Parse(payload);
        if (document.RootElement.TryGetProperty("print", out var print) &&
            print.TryGetProperty("command", out var printCommand) && printCommand.GetString() == "project_file")
        {
            OnStartPublish?.Invoke();
            cancellationToken.ThrowIfCancellationRequested();
            if (StartPublishError is not null) throw StartPublishError;
        }
        if (document.RootElement.TryGetProperty("pushing", out var pushing) && pushing.TryGetProperty("command", out var command) && command.GetString() == "pushall")
        {
            OnPushAll?.Invoke();
            const string acknowledgment = "{\"print\":{\"command\":\"project_file\",\"result\":\"success\",\"gcode_state\":\"FINISH\"}}";
            MessageReceived?.Invoke(new BambuMqttMessage($"device/{Options!.Serial}/report", Encoding.UTF8.GetBytes(acknowledgment)));
            const string status = "{\"print\":{\"gcode_state\":\"RUNNING\",\"mc_percent\":34,\"mc_remaining_time\":18,\"print_time\":72,\"filament_used_g\":4.2,\"filament_used_mm\":1340,\"layer_num\":12,\"total_layer_num\":90,\"nozzle_temper\":211,\"nozzle_target_temper\":220,\"bed_temper\":61,\"bed_target_temper\":65,\"subtask_name\":\"fixture.3mf\"}}";
            MessageReceived?.Invoke(new BambuMqttMessage($"device/{Options!.Serial}/report", Encoding.UTF8.GetBytes(status)));
        }
        return Task.CompletedTask;
    }

    public ValueTask DisposeAsync()
    {
        IsConnected = false;
        Disposed = true;
        Disconnected?.Invoke();
        return ValueTask.CompletedTask;
    }
}

sealed record FakeBambuUpload(string Ip, string Serial, int Port, string AccessCode, string LocalPath, string RemotePath);

sealed class FakeBambuFtpsUploader(List<string> events) : IBambuFtpsUploader
{
    public List<FakeBambuUpload> Uploads { get; } = [];

    public Task UploadAsync(string ip, string serial, int port, string accessCode, string localPath, string remotePath, CancellationToken cancellationToken = default)
    {
        cancellationToken.ThrowIfCancellationRequested();
        Uploads.Add(new FakeBambuUpload(ip, serial, port, accessCode, localPath, remotePath));
        events.Add("upload");
        return Task.CompletedTask;
    }
}
