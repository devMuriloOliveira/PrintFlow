using System.Net;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using FilaAgent.Runtime;
using Microsoft.Data.Sqlite;

internal static class AgentMarlinReconciliationChecks
{
    public static async Task RunAsync(Action<bool, string> check)
    {
        var root = Directory.CreateTempSubdirectory("fila-marlin-reconciliation-").FullName;
        var path = Path.Combine(root, "operations.sqlite");
        var serial = new BlockingSerialFactory();
        try
        {
            using var operations = new AgentLocalOperationsStore(path);
            using (var connection = new SqliteConnection(new SqliteConnectionStringBuilder
                { DataSource = path, Mode = SqliteOpenMode.ReadWrite, Pooling = false }.ToString()))
            {
                connection.Open();
                using var command = connection.CreateCommand();
                command.CommandText = "CREATE TRIGGER fixture_monitor_failure BEFORE INSERT ON production_job_monitors BEGIN SELECT RAISE(ABORT, 'fixture monitor failure'); END;";
                command.ExecuteNonQuery();
            }
            var credentials = new AgentCredentials { TenantId = "tenant", AgentId = "agent", AgentSecret = "fixture-secret" };
            var printer = new AgentPrinterDescriptor("marlin", "usb", PortName: "COM5", BaudRate: 115200);
            var bytes = Encoding.UTF8.GetBytes("G1 X1\nG1 X2\n");
            var hash = Convert.ToHexString(SHA256.HashData(bytes)).ToLowerInvariant();
            using var http = new HttpClient(new PrinterAdapterHttpHandler(message =>
                message.Uri.AbsolutePath == "/api/agents/print-file"
                    ? new HttpResponseMessage(HttpStatusCode.OK) { Content = new ByteArrayContent(bytes) }
                    : new HttpResponseMessage(HttpStatusCode.OK) { Content = new StringContent("{\"ok\":true}") }));
            using var cloud = new AgentCloudClient(new Uri("https://api.example.test"), http);
            using var printerCredentials = new AgentPrinterCredentialStore(root, new FixtureProtector(),
                new PrinterCredentialUserContext("fixture-host", "fixture-user", root));
            await using var printers = new AgentPrinterConnectionManager(cloud, printerCredentials,
                marlin: new MarlinSerialAdapterService(serial, startupDelay: TimeSpan.Zero));
            var files = new AgentPrintFileCache(cloud, Path.Combine(root, "cache"));
            using var dispatcher = new AgentPrinterCommandHandler(cloud, operations, printers, files);
            var start = await dispatcher.TryDispatchPendingAsync(credentials, JsonSerializer.SerializeToElement(new
            {
                command = new { id = "marlin-start", type = "start_print", payload = new
                {
                    printJobId = "job", agentPrinterId = "printer",
                    printer = new { protocol = "marlin", connectionType = "usb", port = "COM5", baudRate = 115200 },
                    job = new { id = "job", validationStatus = "validated", printFile = new
                        { name = "fixture.gcode", format = "gcode", storageKey = "fixture/file", hash, sizeBytes = bytes.Length } }
                } }
            }));
            check(start.Result?.GetProperty("code").GetString() == "PRINT_START_UNCONFIRMED",
                "fixture Marlin alcanca stream e falha do monitor pelo contrato wire de porta serial");
            await serial.Channel.Entered.Task.WaitAsync(TimeSpan.FromSeconds(5));
            check(start.Result?.GetProperty("code").GetString() == "PRINT_START_UNCONFIRMED" &&
                operations.ListPendingProductionJobMonitors().Count == 0 && printers.ActivePrintExecutorCount == 1,
                "falha real de monitor Marlin preserva inicio incerto com stream serial ativo apos retorno do comando");
            var request = new AgentPrintStartReconciliationRequest(1, "tenant", "agent", "printer", "job", "marlin-start",
                "verified_stopped", "Operador declarou impressora e fila encerradas", "user", "2026-12-11T12:00:00Z");
            async Task<AgentCommandDispatchResult> Reconcile(string id) => await dispatcher.TryDispatchPendingAsync(credentials,
                JsonSerializer.SerializeToElement(new { command = new { id, type = "reconcile_print_start", payload = request } },
                    new JsonSerializerOptions(JsonSerializerDefaults.Web)));
            var rejected = await Reconcile("while-streaming");
            check(rejected.Result?.GetProperty("success").GetBoolean() == false && operations.GetMaintenanceActivityCounts().UnconfirmedStarts == 1,
                "reconciliacao nao libera inicio Marlin quando stream permanece ativo sem monitor");
            await printers.CancelAsync(credentials, printer);
            check(printers.ActivePrintExecutorCount == 1, "estado cancelled nao oculta tarefa serial ainda bloqueada");
            await printers.DisconnectAsync(printer);
            var disconnected = await Reconcile("after-disconnect");
            check(printers.ActiveConnectionCount == 0 && printers.ActivePrintExecutorCount == 1 &&
                disconnected.Result?.GetProperty("success").GetBoolean() == false && operations.GetMaintenanceActivityCounts().UnconfirmedStarts == 1,
                "remocao da sessao nao permite reconciliar enquanto tarefa serial ainda termina");
            serial.Channel.Release.TrySetResult();
            for (var attempt = 0; attempt < 200 && printers.ActivePrintExecutorCount > 0; attempt++) await Task.Delay(10);
            check(printers.ActivePrintExecutorCount == 0, "contador libera executor somente apos tarefa serial terminar");
            var resolved = await Reconcile("after-stream-ended");
            check(resolved.Result?.GetProperty("code").GetString() == "PRINT_START_RECONCILED" &&
                operations.GetMaintenanceActivityCounts().UnconfirmedStarts == 0,
                "reconciliacao pode registrar declaracao depois que executor serial realmente terminou");
            check(serial.Channel.GcodeCommands == 1 && serial.Channel.RawCommands.SequenceEqual(new[] { "M410" }),
                "reconciliacao nao escreve G-code nem comandos fisicos extras no canal serial");
        }
        finally
        {
            serial.Channel.Release.TrySetResult();
            using var clear = new SqliteConnection(new SqliteConnectionStringBuilder { DataSource = path, Mode = SqliteOpenMode.ReadWriteCreate }.ToString());
            SqliteConnection.ClearPool(clear);
            Directory.Delete(root, recursive: true);
        }
    }

    private sealed class BlockingSerialFactory : IMarlinSerialChannelFactory
    {
        public BlockingSerialChannel Channel { get; } = new();
        public IMarlinSerialChannel Open(string port, int baudRate) => Channel;
    }

    private sealed class BlockingSerialChannel : IMarlinSerialChannel
    {
        public bool IsOpen { get; private set; } = true;
        public TaskCompletionSource Entered { get; } = new(TaskCreationOptions.RunContinuationsAsynchronously);
        public TaskCompletionSource Release { get; } = new(TaskCreationOptions.RunContinuationsAsynchronously);
        public int GcodeCommands { get; private set; }
        public List<string> RawCommands { get; } = [];
        public async Task<IReadOnlyList<string>> SendCommandAsync(string command, TimeSpan timeout, CancellationToken cancellationToken = default)
        {
            if (command == "M115") return new[] { "FIRMWARE_NAME:Marlin fixture", "ok" };
            if (!IsOpen) throw new IOException("fixture serial closed");
            if (command.StartsWith("G1", StringComparison.Ordinal))
            {
                GcodeCommands++;
                Entered.TrySetResult();
                // Reproduce a native serial operation that has not returned despite cancellation.
                await Release.Task;
            }
            return new[] { "ok" };
        }
        public Task WriteRawCommandAsync(string command, CancellationToken cancellationToken = default)
        {
            RawCommands.Add(command);
            return Task.CompletedTask;
        }
        public ValueTask DisposeAsync() { IsOpen = false; return ValueTask.CompletedTask; }
    }

    private sealed class FixtureProtector : IAgentDataProtector
    {
        public byte[] Protect(byte[] plaintext) => plaintext.ToArray();
        public byte[] Unprotect(byte[] protectedData) => protectedData.ToArray();
    }
}
