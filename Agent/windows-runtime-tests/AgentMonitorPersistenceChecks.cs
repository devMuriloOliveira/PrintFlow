using System.Net;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using FilaAgent.Runtime;
using Microsoft.Data.Sqlite;

internal static class AgentMonitorPersistenceChecks
{
    public static async Task RunAsync(Action<bool, string> check)
    {
        await CheckFailureAsync(check, blockResult: false);
        await CheckFailureAsync(check, blockResult: true);
        await CheckFailureAsync(check, blockResult: false, callbackOnly: true);
        await CheckFailureAsync(check, blockResult: false, callbackOnly: true, callbackCancelled: true);
    }

    private static async Task CheckFailureAsync(Action<bool, string> check, bool blockResult, bool callbackOnly = false,
        bool callbackCancelled = false)
    {
        var root = Directory.CreateTempSubdirectory("fila-monitor-persistence-contract-").FullName;
        var databasePath = Path.Combine(root, "operations.sqlite");
        var bytes = Encoding.UTF8.GetBytes("; monitor durability fixture\nG1 X1\n");
        var hash = Convert.ToHexString(SHA256.HashData(bytes)).ToLowerInvariant();
        var credentials = new AgentCredentials { TenantId = "fixture-tenant", AgentId = "fixture-agent", AgentSecret = "fixture-secret" };
        var printer = new AgentPrinterDescriptor("moonraker", "network", Ip: "192.168.3.19", Port: 7125);
        var uploads = 0;
        var callbacks = 0;
        var logs = new List<string>();
        var command = JsonSerializer.SerializeToElement(new
        {
            command = new
            {
                id = "monitor-start", type = "start_print", payload = new
                {
                    printJobId = "monitor-job", agentPrinterId = "fixture-printer", printer,
                    job = new
                    {
                        id = "monitor-job", validationStatus = "validated",
                        printFile = new { name = "fixture.gcode", format = "gcode", storageKey = "fixture/file", hash, sizeBytes = bytes.Length }
                    }
                }
            }
        });
        try
        {
            using var operations = new AgentLocalOperationsStore(databasePath);
            using var printerCredentials = new AgentPrinterCredentialStore(root, new FixtureProtector(),
                new PrinterCredentialUserContext("fixture-host", "fixture-user", root));
            await printerCredentials.SaveAsync(printer.CredentialIdentity, new Dictionary<string, string?> { ["apiKey"] = "fixture-key" });
            using var cloudHttp = new HttpClient(new PrinterAdapterHttpHandler(request =>
                request.Uri.AbsolutePath == "/api/agents/print-file"
                    ? new HttpResponseMessage(HttpStatusCode.OK) { Content = new ByteArrayContent(bytes) }
                    : JsonResponse("{\"ok\":true}")));
            using var cloud = new AgentCloudClient(new Uri("https://api.example.test"), cloudHttp);
            using var deviceHttp = new HttpClient(new PrinterAdapterHttpHandler(request =>
            {
                if (request.Uri.AbsolutePath == "/server/files/upload")
                {
                    uploads++;
                    if (!callbackOnly)
                    {
                        ExecuteFixtureSql(databasePath, """
                            CREATE TRIGGER fixture_monitor_failure BEFORE INSERT ON production_job_monitors
                            BEGIN SELECT RAISE(ABORT, 'fixture monitor write failure'); END;
                            """);
                        if (blockResult)
                            ExecuteFixtureSql(databasePath, """
                                CREATE TRIGGER fixture_result_failure BEFORE UPDATE OF state ON processed_commands
                                WHEN NEW.state='completed' BEGIN SELECT RAISE(ABORT, 'fixture result write failure'); END;
                                """);
                    }
                    return JsonResponse("{\"print_started\":true}");
                }
                return JsonResponse("{\"result\":{}}");
            }));
            await using var printers = new AgentPrinterConnectionManager(cloud, printerCredentials,
                http: new HttpPrinterAdapterService(deviceHttp));
            var cache = new AgentPrintFileCache(cloud, Path.Combine(root, "cache"));
            using var handler = new AgentPrinterCommandHandler(cloud, operations, printers, cache,
                onPrintJobStarted: (_, _, _) =>
                {
                    callbacks++;
                    if (callbackCancelled) throw new OperationCanceledException("fixture callback cancelled");
                    if (callbackOnly) throw new IOException("fixture callback unavailable");
                }, log: logs.Add);

            AgentCommandDispatchResult? result = null;
            var writeFailed = false;
            try { result = await handler.TryDispatchPendingAsync(credentials, command); }
            catch (SqliteException) { writeFailed = true; }
            var pinPath = Path.Combine(root, "cache", hash + ".gcode.pin");
            check(uploads == 1 && File.Exists(pinPath), "falha posterior ao inicio preserva arquivo fixado sem repetir upload");
            if (callbackOnly)
            {
                check(!writeFailed && callbacks == 1 && operations.ListPendingProductionJobMonitors().Count == 1,
                    "falha no callback preserva monitor duravel para retomada");
                check(result?.Result?.GetProperty("result").GetProperty("started").GetBoolean() == true &&
                    operations.GetMaintenanceActivityCounts().PrintJobs == 1,
                    "monitor salvo continua rastreavel quando apenas ativacao em memoria falha");
            }
            else if (blockResult)
            {
                check(writeFailed && callbacks == 0 && operations.Begin(new AgentCommand("monitor-start", "start_print")).Status == "processing",
                    "falhas de monitor e resultado mantem comando processing duravel sem alegar sucesso");
                check(operations.GetMaintenanceActivityCounts().ProcessingCommands == 1,
                    "falha SQLite na conclusao continua bloqueando manutencao pelo comando em processamento");
            }
            else
            {
                var recorded = result?.Result;
                check(!writeFailed && callbacks == 0 && operations.ListPendingProductionJobMonitors().Count == 0,
                    "falha de gravacao de monitor nao ativa monitor em memoria sem evidencia duravel");
                check(recorded?.GetProperty("result").TryGetProperty("startConfirmation", out var confirmation) == true &&
                    confirmation.GetString() == "unconfirmed" && recorded?.GetProperty("code").GetString() == "PRINT_START_UNCONFIRMED",
                    "inicio sem monitor duravel persiste confirmacao incerta em vez de sucesso confirmado");
                check(operations.GetMaintenanceActivityCounts().UnconfirmedStarts == 1,
                    "inicio sem monitor continua bloqueando manutencao depois de entregar conclusao");
            }
            await handler.TryDispatchPendingAsync(credentials, command);
            check(uploads == 1, "reentrega do comando com falha de monitor nunca repete inicio fisico");
            if (blockResult) ExecuteFixtureSql(databasePath, "DROP TRIGGER fixture_result_failure;");
            using var reopened = new AgentLocalOperationsStore(databasePath);
            if (blockResult) reopened.RecoverInterruptedCommands();
            var maintenance = reopened.GetMaintenanceActivityCounts();
            check(callbackOnly ? maintenance.PrintJobs == 1 : maintenance.UnconfirmedStarts == 1,
                "reinicio preserva evidencia de monitor ou inicio incerto para bloquear manutencao");
            check(logs.Any(line => line.Contains("monitor", StringComparison.OrdinalIgnoreCase)),
                "falha de monitor deixa diagnostico local sem depender da nuvem");
        }
        finally
        {
            using var database = new SqliteConnection(new SqliteConnectionStringBuilder
                { DataSource = databasePath, Mode = SqliteOpenMode.ReadWriteCreate }.ToString());
            SqliteConnection.ClearPool(database);
            Directory.Delete(root, recursive: true);
        }
    }

    private static HttpResponseMessage JsonResponse(string json) =>
        new(HttpStatusCode.OK) { Content = new StringContent(json, Encoding.UTF8, "application/json") };

    private static void ExecuteFixtureSql(string databasePath, string sql)
    {
        using var database = new SqliteConnection(new SqliteConnectionStringBuilder
            { DataSource = databasePath, Mode = SqliteOpenMode.ReadWrite, Pooling = false }.ToString());
        database.Open();
        using var command = database.CreateCommand();
        command.CommandText = sql;
        command.ExecuteNonQuery();
    }

    private sealed class FixtureProtector : IAgentDataProtector
    {
        public byte[] Protect(byte[] plaintext) => plaintext.ToArray();
        public byte[] Unprotect(byte[] protectedData) => protectedData.ToArray();
    }
}
