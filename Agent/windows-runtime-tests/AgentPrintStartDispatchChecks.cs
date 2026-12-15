using System.Net;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using FilaAgent.Runtime;
using Microsoft.Data.Sqlite;

internal static class AgentPrintStartDispatchChecks
{
    public static async Task RunAsync(Action<bool, string> check)
    {
        var root = Directory.CreateTempSubdirectory("fila-start-dispatch-").FullName;
        var path = Path.Combine(root, "operations.sqlite");
        var credentials = new AgentCredentials { TenantId = "tenant", AgentId = "agent", AgentSecret = "fixture-secret" };
        var printer = new AgentPrinterDescriptor("moonraker", "network", Ip: "192.168.3.19", Port: 7125);
        var bytes = Encoding.UTF8.GetBytes("; reconciliation fixture\nG1 X1\n");
        var hash = Convert.ToHexString(SHA256.HashData(bytes)).ToLowerInvariant();
        var uploads = 0;
        var identitySeenAtUpload = false;
        var activeExecutor = false;
        var pending = JsonSerializer.SerializeToElement(new { command = (object?)null });
        var request = new AgentPrintStartReconciliationRequest(1, "tenant", "agent", "printer", "job", "start",
            "verified_stopped", "Impressora e fila fisica conferidas pelo operador", "user", "2026-12-11T12:00:00Z");
        JsonElement Start(string id, string? agentPrinterId = "printer") => JsonSerializer.SerializeToElement(new
        {
            command = new { id, type = "start_print", payload = new { printJobId = "job", agentPrinterId, printer,
                job = new { id = "job", validationStatus = "validated", printFile = new
                    { name = "fixture.gcode", format = "gcode", storageKey = "fixture/file", hash, sizeBytes = bytes.Length } } } }
        });
        JsonElement Reconcile(string id, AgentPrintStartReconciliationRequest? value = null) => JsonSerializer.SerializeToElement(new
            { command = new { id, type = "reconcile_print_start", payload = value ?? request } },
            new JsonSerializerOptions(JsonSerializerDefaults.Web));
        try
        {
            using var operations = new AgentLocalOperationsStore(path);
            using var printerCredentials = new AgentPrinterCredentialStore(root, new FixtureProtector(),
                new PrinterCredentialUserContext("fixture-host", "fixture-user", root));
            await printerCredentials.SaveAsync(printer.CredentialIdentity, new Dictionary<string, string?> { ["apiKey"] = "fixture-key" });
            var cloudHandler = new PrinterAdapterHttpHandler(message =>
                message.Uri.AbsolutePath == "/api/agents/print-file"
                    ? new HttpResponseMessage(HttpStatusCode.OK) { Content = new ByteArrayContent(bytes) }
                    : message.Uri.AbsolutePath == "/api/agents/commands/pending"
                        ? JsonResponse(pending.GetRawText()) : JsonResponse("{\"ok\":true}"));
            using var cloudHttp = new HttpClient(cloudHandler);
            using var cloud = new AgentCloudClient(new Uri("https://api.example.test"), cloudHttp);
            var deviceHandler = new PrinterAdapterHttpHandler(message =>
            {
                if (message.Uri.AbsolutePath == "/server/files/upload")
                {
                    uploads++;
                    identitySeenAtUpload = Scalar(path, "SELECT COUNT(*) FROM print_start_identities WHERE start_command_id='start' AND tenant_id='tenant' AND agent_id='agent' AND print_job_id='job' AND agent_printer_id='printer';") == 1;
                    return JsonResponse("{\"print_started\":false}");
                }
                return JsonResponse("{\"result\":{}}");
            });
            using var deviceHttp = new HttpClient(deviceHandler);
            await using var printers = new AgentPrinterConnectionManager(cloud, printerCredentials,
                http: new HttpPrinterAdapterService(deviceHttp));
            var files = new AgentPrintFileCache(cloud, Path.Combine(root, "cache"));
            using var commands = new AgentPrinterCommandHandler(cloud, operations, printers, files,
                hasActivePrintExecutors: () => activeExecutor);
            var slicing = new ProductionJobSlicingCommandHandler(cloud, operations, new ProductionJobSlicingService(cloud, files));
            var polling = new AgentCommandPollingService(cloud, operations, commands, slicing);

            foreach (var invalid in new[] { (credentials with { TenantId = "" }, Start("missing-tenant")),
                         (credentials, Start("missing-printer", null)) })
            {
                var rejected = await commands.TryDispatchPendingAsync(invalid.Item1, invalid.Item2);
                check(rejected.Result?.GetProperty("success").GetBoolean() == false && deviceHandler.Requests.Count == 0 &&
                    !cloudHandler.Requests.Any(item => item.Uri.AbsolutePath == "/api/agents/print-file"),
                    "identidade ausente rejeita inicio antes de download ou requisicao a impressora");
            }
            Sql(path, "CREATE TRIGGER fixture_identity_failure BEFORE INSERT ON print_start_identities BEGIN SELECT RAISE(ABORT, 'fixture identity write failure'); END;");
            var failedWrite = await commands.TryDispatchPendingAsync(credentials, Start("identity-write-failed"));
            check(failedWrite.Result?.GetProperty("success").GetBoolean() == false && deviceHandler.Requests.Count == 0,
                "falha ao salvar identidade impede qualquer envio a impressora");
            Sql(path, "DROP TRIGGER fixture_identity_failure;");

            var started = await commands.TryDispatchPendingAsync(credentials, Start("start"));
            check(uploads == 1 && identitySeenAtUpload && started.Result?.GetProperty("result").GetProperty("startConfirmation").GetString() == "unconfirmed",
                "envio fisico observa identidade duravel completa antes de receber inicio incerto");
            check(operations.GetMaintenanceActivityCounts().UnconfirmedStarts == 1, "inicio incerto pelo dispatcher bloqueia manutencao");
            var deviceRequests = deviceHandler.Requests.Count;

            pending = Reconcile("wrong-job", request with { PrintJobId = "other-job" });
            var wrongJob = await polling.PollOnceAsync(credentials);
            check(wrongJob.Handled && wrongJob.Result?.GetProperty("success").GetBoolean() == false &&
                operations.GetMaintenanceActivityCounts().UnconfirmedStarts == 1, "polling rejeita reconciliacao de outro trabalho");
            activeExecutor = true;
            pending = Reconcile("active-executor");
            var active = await polling.PollOnceAsync(credentials);
            check(active.Result?.GetProperty("success").GetBoolean() == false && operations.GetMaintenanceActivityCounts().UnconfirmedStarts == 1,
                "dispatcher rejeita reconciliacao enquanto executor em memoria esta ativo");
            activeExecutor = false;
            pending = Reconcile("resolve");
            using (var maintenance = new AgentMaintenanceGate(root).TryAcquire())
            {
                check(maintenance is not null, "fixture adquire gate de manutencao");
                var requestsBefore = cloudHandler.Requests.Count;
                var blocked = await polling.PollOnceAsync(credentials);
                check(blocked.Status == "maintenance-blocked" && cloudHandler.Requests.Count == requestsBefore &&
                    operations.GetMaintenanceActivityCounts().UnconfirmedStarts == 1,
                    "gate ocupado impede consultar ou executar reconciliacao");
            }
            var resolved = await polling.PollOnceAsync(credentials);
            check(resolved.Handled && resolved.Result?.GetProperty("code").GetString() == "PRINT_START_RECONCILED" &&
                operations.GetMaintenanceActivityCounts().UnconfirmedStarts == 0,
                "polling consome reconciliacao sem payload printer e libera inicio identificado");
            var replay = await polling.PollOnceAsync(credentials);
            check(replay.Result?.GetProperty("code").GetString() == "PRINT_START_RECONCILED" &&
                Scalar(path, "SELECT COUNT(*) FROM print_start_resolutions;") == 1, "reentrega conserva resolucao unica sem executar novamente");
            pending = Reconcile("resolve-again");
            var repeated = await polling.PollOnceAsync(credentials);
            check(repeated.Result?.GetProperty("result").GetProperty("alreadyResolved").GetBoolean() == true,
                "nova entrega equivalente retorna resolucao idempotente");
            await commands.TryDispatchPendingAsync(credentials, Start("start"));
            check(uploads == 1 && deviceHandler.Requests.Count == deviceRequests &&
                operations.Begin(new AgentCommand("start", "start_print")).Result?.GetProperty("result").GetProperty("startConfirmation").GetString() == "unconfirmed",
                "reconciliacao e replay nunca enviam comando fisico nem alteram resultado original");
            using var reopened = new AgentLocalOperationsStore(path);
            check(reopened.GetMaintenanceActivityCounts().UnconfirmedStarts == 0 &&
                reopened.Begin(new AgentCommand("resolve", "reconcile_print_start")).Result?.GetProperty("code").GetString() == "PRINT_START_RECONCILED",
                "reabertura preserva resolucao e conclusao do comando de reconciliacao");
        }
        finally
        {
            using var clear = new SqliteConnection(new SqliteConnectionStringBuilder { DataSource = path, Mode = SqliteOpenMode.ReadWriteCreate }.ToString());
            SqliteConnection.ClearPool(clear);
            Directory.Delete(root, recursive: true);
        }
    }

    private static HttpResponseMessage JsonResponse(string json) => new(HttpStatusCode.OK)
        { Content = new StringContent(json, Encoding.UTF8, "application/json") };
    private static void Sql(string path, string sql) => Scalar(path, sql);
    private static int Scalar(string path, string sql)
    {
        using var connection = new SqliteConnection(new SqliteConnectionStringBuilder
            { DataSource = path, Mode = SqliteOpenMode.ReadWrite, Pooling = false }.ToString());
        connection.Open();
        using var command = connection.CreateCommand();
        command.CommandText = sql;
        return Convert.ToInt32(command.ExecuteScalar());
    }
    private sealed class FixtureProtector : IAgentDataProtector
    {
        public byte[] Protect(byte[] plaintext) => plaintext.ToArray();
        public byte[] Unprotect(byte[] protectedData) => protectedData.ToArray();
    }
}
