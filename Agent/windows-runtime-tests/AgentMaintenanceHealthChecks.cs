using System.Net;
using System.Net.Sockets;
using System.Text.Json;
using FilaAgent.Runtime;
using Microsoft.Data.Sqlite;

internal static class AgentMaintenanceHealthChecks
{
    public static async Task RunAsync(Action<bool, string> check)
    {
        await CheckActiveWorkAsync(check);
        await CheckUnconfirmedStartAsync(check, interrupted: true);
        await CheckUnconfirmedStartAsync(check, interrupted: false);
        await CheckUnreadableOperationsAsync(check);
    }

    private static async Task CheckActiveWorkAsync(Action<bool, string> check)
    {
        var root = Directory.CreateTempSubdirectory("fila-maintenance-health-contract-").FullName;
        try
        {
            var paths = AgentLocalPaths.FromDataDirectory(root);
            using (var seed = new AgentLocalOperationsStore(paths.Database))
            {
                seed.QueueProductionJobMonitor(new AgentProductionJobMonitor(
                    "maintenance-job", "maintenance-start",
                    new AgentPrinterDescriptor("bambu", "network", Model: "A1 mini", Ip: "192.0.2.1"),
                    DateTimeOffset.UtcNow));
            }

            var port = GetFreePort();
            var configuration = new AgentConfiguration("DEVELOPMENT", new Uri("http://127.0.0.1:1"),
                new Uri("ws://127.0.0.1:1"), [], port, root, paths.Logs, "9.8.7");
            await using var composition = new AgentRuntimeComposition(configuration, dataProtector: new FixtureProtector());
            using var cancellation = new CancellationTokenSource();
            using var http = new HttpClient { Timeout = TimeSpan.FromSeconds(3) };
            var runtime = composition.RunAsync(cancellation.Token);
            try
            {
                var health = await ReadHealthAsync(http, port);
                check(!health.GetProperty("paired").GetBoolean() && !health.GetProperty("cloudConnected").GetBoolean(),
                    "health de manutencao funciona offline e sem credenciais reais");
                check(health.GetProperty("activePrintJobs").GetInt32() == 1,
                    "health conta monitor persistido antes de reconectar impressora ou nuvem");
                CheckBlocked(check, health, "monitor persistido bloqueia update mesmo antes de retomar o monitor em memoria");

                using var operations = new AgentLocalOperationsStore(paths.Database);
                operations.AcknowledgeProductionJobMonitor("maintenance-job");
                health = await ReadHealthAsync(http, port);
                check(health.GetProperty("activePrintJobs").GetInt32() == 0 && !health.GetProperty("updateBlocked").GetBoolean(),
                    "health libera manutencao quando o monitor persistido e removido");

                foreach (var type in new[] { "slice_print_job", "start_print", "printer_cancel" })
                {
                    var commandId = $"maintenance-{type}";
                    check(operations.Begin(new AgentCommand(commandId, type)).Status == "new",
                        $"fixture inicia comando local {type} sem executar efeito fisico");
                    health = await ReadHealthAsync(http, port);
                    CheckBlocked(check, health, $"comando {type} em processamento bloqueia update sem monitor fisico");
                    check(health.GetProperty("activePrintJobs").GetInt32() == 0,
                        $"comando {type} em processamento nao e contado como impressao confirmada");

                    operations.RecordResult(commandId, new { success = false, code = "fixture_no_physical_action" });
                    health = await ReadHealthAsync(http, port);
                    check(!health.GetProperty("updateBlocked").GetBoolean(),
                        $"resultado local do comando {type} libera manutencao mesmo aguardando entrega do resultado");
                }
            }
            finally
            {
                cancellation.Cancel();
                await runtime.WaitAsync(TimeSpan.FromSeconds(3));
            }
        }
        finally
        {
            using var database = new SqliteConnection(new SqliteConnectionStringBuilder
                { DataSource = AgentLocalPaths.FromDataDirectory(root).Database, Mode = SqliteOpenMode.ReadWriteCreate }.ToString());
            SqliteConnection.ClearPool(database);
            Directory.Delete(root, recursive: true);
        }
    }

    private static async Task CheckUnconfirmedStartAsync(Action<bool, string> check, bool interrupted)
    {
        var label = interrupted ? "inicio interrompido recuperado" : "inicio concluido sem confirmacao";
        await WithCompositionAsync(async (configuration, paths) =>
        {
            using var seed = new AgentLocalOperationsStore(paths.Database);
            seed.Begin(new AgentCommand("uncertain-start", "start_print"));
            if (!interrupted)
                seed.RecordResult("uncertain-start", new
                {
                    success = true,
                    code = "PRINT_START_UNCONFIRMED",
                    result = new { started = false, startConfirmation = "unconfirmed" }
                }, "start_print");
            await Task.CompletedTask;
        }, async (http, port, operations) =>
        {
            var health = await ReadHealthAsync(http, port);
            CheckBlocked(check, health, $"{label} bloqueia manutencao sem monitor ativo");
            operations.AcknowledgeCompletion("uncertain-start");
            check(operations.ListPendingCompletions().Count == 0,
                $"fixture confirma entrega de resultado do {label}");
            health = await ReadHealthAsync(http, port);
            CheckBlocked(check, health, $"{label} continua bloqueado depois da entrega do resultado");
        });
    }

    private static async Task CheckUnreadableOperationsAsync(Action<bool, string> check)
    {
        await WithCompositionAsync(null, async (http, port, operations) =>
        {
            var health = await ReadHealthAsync(http, port);
            check(!health.GetProperty("updateBlocked").GetBoolean(),
                "fixture sem trabalho permite manutencao antes da falha de leitura");
            using (var database = new SqliteConnection(new SqliteConnectionStringBuilder
                { DataSource = operations.DatabasePath, Mode = SqliteOpenMode.ReadWrite }.ToString()))
            {
                database.Open();
                using var corruptFixture = database.CreateCommand();
                corruptFixture.CommandText = "DROP TABLE production_job_monitors;";
                corruptFixture.ExecuteNonQuery();
            }
            health = await ReadHealthAsync(http, port);
            CheckBlocked(check, health, "falha na leitura das operacoes locais bloqueia manutencao de forma conservadora");
        });
    }

    private static async Task WithCompositionAsync(Func<AgentConfiguration, AgentLocalPaths, Task>? seed,
        Func<HttpClient, int, AgentLocalOperationsStore, Task> assertions)
    {
        var root = Directory.CreateTempSubdirectory("fila-maintenance-unsafe-contract-").FullName;
        var paths = AgentLocalPaths.FromDataDirectory(root);
        var port = GetFreePort();
        var configuration = new AgentConfiguration("DEVELOPMENT", new Uri("http://127.0.0.1:1"),
            new Uri("ws://127.0.0.1:1"), [], port, root, paths.Logs, "9.8.7");
        try
        {
            if (seed is not null) await seed(configuration, paths);
            await using var composition = new AgentRuntimeComposition(configuration, dataProtector: new FixtureProtector());
            using var operations = new AgentLocalOperationsStore(paths.Database);
            using var cancellation = new CancellationTokenSource();
            using var http = new HttpClient { Timeout = TimeSpan.FromSeconds(3) };
            var runtime = composition.RunAsync(cancellation.Token);
            try { await assertions(http, port, operations); }
            finally
            {
                cancellation.Cancel();
                await runtime.WaitAsync(TimeSpan.FromSeconds(3));
            }
        }
        finally
        {
            using var database = new SqliteConnection(new SqliteConnectionStringBuilder
                { DataSource = paths.Database, Mode = SqliteOpenMode.ReadWriteCreate }.ToString());
            SqliteConnection.ClearPool(database);
            using var faultConnection = new SqliteConnection(new SqliteConnectionStringBuilder
                { DataSource = paths.Database, Mode = SqliteOpenMode.ReadWrite }.ToString());
            SqliteConnection.ClearPool(faultConnection);
            Directory.Delete(root, recursive: true);
        }
    }

    private static void CheckBlocked(Action<bool, string> check, JsonElement health, string message) =>
        check(health.GetProperty("updateBlocked").GetBoolean() &&
            !string.IsNullOrWhiteSpace(health.GetProperty("updateBlockedReason").GetString()), message);

    private static async Task<JsonElement> ReadHealthAsync(HttpClient http, int port)
    {
        using var response = await http.GetAsync($"http://127.0.0.1:{port}/healthz");
        response.EnsureSuccessStatusCode();
        using var document = JsonDocument.Parse(await response.Content.ReadAsStringAsync());
        return document.RootElement.Clone();
    }

    private static int GetFreePort()
    {
        using var listener = new TcpListener(IPAddress.Loopback, 0);
        listener.Start();
        return ((IPEndPoint)listener.LocalEndpoint).Port;
    }

    private sealed class FixtureProtector : IAgentDataProtector
    {
        public byte[] Protect(byte[] plaintext) => plaintext.ToArray();
        public byte[] Unprotect(byte[] protectedData) => protectedData.ToArray();
    }
}
