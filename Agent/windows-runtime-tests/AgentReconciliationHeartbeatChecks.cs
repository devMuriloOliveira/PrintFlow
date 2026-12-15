using System.Net;
using System.Net.Sockets;
using System.Text;
using System.Text.Json;
using FilaAgent.Runtime;
using Microsoft.Data.Sqlite;

internal static class AgentReconciliationHeartbeatChecks
{
    public static async Task RunAsync(Action<bool, string> check)
    {
        var root = Directory.CreateTempSubdirectory("fila-reconciliation-heartbeat-").FullName;
        var paths = AgentLocalPaths.FromDataDirectory(root);
        var protector = new FixtureProtector();
        var credentials = new AgentCredentials
        {
            AgentId = "7", AgentSecret = "fixture-heartbeat-secret", TenantId = "fixture-tenant"
        };
        using var cancellation = new CancellationTokenSource(TimeSpan.FromSeconds(15));
        using var listener = new TcpListener(IPAddress.Loopback, 0);
        listener.Start();
        var apiPort = ((IPEndPoint)listener.LocalEndpoint).Port;
        var received = new TaskCompletionSource<(string Method, Dictionary<string, string> Headers, JsonElement Body)>(
            TaskCreationOptions.RunContinuationsAsynchronously);
        var server = ServeAsync();
        try
        {
            await new AgentCredentialStore(root, protector).SaveAsync(credentials, cancellation.Token);
            using var localPortReservation = new TcpListener(IPAddress.Loopback, 0);
            localPortReservation.Start();
            var localPort = ((IPEndPoint)localPortReservation.LocalEndpoint).Port;
            localPortReservation.Stop();
            var configuration = new AgentConfiguration("DEVELOPMENT", new Uri($"http://127.0.0.1:{apiPort}"),
                new Uri($"ws://127.0.0.1:{apiPort}"), [], localPort, root, paths.Logs, "9.8.7");
            await using var composition = new AgentRuntimeComposition(configuration, dataProtector: protector);
            var runtime = composition.RunAsync(cancellation.Token);
            try
            {
                var heartbeat = await received.Task.WaitAsync(cancellation.Token);
                check(heartbeat.Method == "POST" && heartbeat.Headers.GetValueOrDefault("x-agent-id") == credentials.AgentId &&
                    heartbeat.Headers.GetValueOrDefault("x-agent-secret") == credentials.AgentSecret,
                    "heartbeat real da composicao Windows preserva rota e autenticacao do Agent");
                var body = heartbeat.Body;
                check(body.TryGetProperty("runtimeHealth", out var health) &&
                    health.TryGetProperty("capabilities", out var capabilities) &&
                    capabilities.TryGetProperty("reconcilePrintStart", out var capability) &&
                    capability.ValueKind == JsonValueKind.Number && capability.TryGetInt32(out var version) && version == 1,
                    "heartbeat Windows anuncia explicitamente protocolo 1 de reconciliacao de inicio");
                check(body.GetProperty("version").GetString() == "9.8.7" && body.GetProperty("platform").GetString() == "win32" &&
                    body.GetProperty("printerProfiles").GetArrayLength() == 5 && body.GetProperty("printers").GetArrayLength() == 0 &&
                    health.GetProperty("sqlite").GetProperty("schemaVersion").GetInt32() == AgentLocalOperationsStore.CurrentSchemaVersion &&
                    !body.GetRawText().Contains(credentials.AgentSecret, StringComparison.Ordinal),
                    "anuncio preserva perfis, estado SQLite e versao sem incluir credenciais no corpo");
            }
            finally
            {
                cancellation.Cancel();
                await runtime.WaitAsync(TimeSpan.FromSeconds(5));
            }
        }
        finally
        {
            cancellation.Cancel();
            listener.Stop();
            await server;
            using var database = new SqliteConnection(new SqliteConnectionStringBuilder
                { DataSource = paths.Database, Mode = SqliteOpenMode.ReadWriteCreate }.ToString());
            SqliteConnection.ClearPool(database);
            Directory.Delete(root, recursive: true);
        }

        async Task ServeAsync()
        {
            try
            {
                while (!cancellation.IsCancellationRequested)
                {
                    using var client = await listener.AcceptTcpClientAsync(cancellation.Token);
                    await using var stream = client.GetStream();
                    using var headerBytes = new MemoryStream();
                    var oneByte = new byte[1];
                    while (headerBytes.Length < 32_768)
                    {
                        await stream.ReadExactlyAsync(oneByte, cancellation.Token);
                        headerBytes.WriteByte(oneByte[0]);
                        if (headerBytes.Length >= 4 && Encoding.ASCII.GetString(headerBytes.GetBuffer(), (int)headerBytes.Length - 4, 4) == "\r\n\r\n") break;
                    }
                    var lines = Encoding.ASCII.GetString(headerBytes.ToArray()).Split("\r\n", StringSplitOptions.RemoveEmptyEntries);
                    var request = lines[0].Split(' ');
                    var headers = lines.Skip(1).Select(line => line.Split(':', 2))
                        .ToDictionary(pair => pair[0], pair => pair[1].Trim(), StringComparer.OrdinalIgnoreCase);
                    using var content = new MemoryStream();
                    if (headers.GetValueOrDefault("Transfer-Encoding") == "chunked")
                    {
                        while (true)
                        {
                            using var chunkHeader = new MemoryStream();
                            while (chunkHeader.Length < 1024)
                            {
                                await stream.ReadExactlyAsync(oneByte, cancellation.Token);
                                chunkHeader.WriteByte(oneByte[0]);
                                if (oneByte[0] == '\n') break;
                            }
                            var length = Convert.ToInt32(Encoding.ASCII.GetString(chunkHeader.ToArray()).Trim(), 16);
                            var chunk = new byte[length];
                            await stream.ReadExactlyAsync(chunk, cancellation.Token);
                            content.Write(chunk);
                            await stream.ReadExactlyAsync(new byte[2], cancellation.Token);
                            if (length == 0) break;
                        }
                    }
                    else
                    {
                        var chunk = new byte[int.Parse(headers.GetValueOrDefault("Content-Length", "0"))];
                        await stream.ReadExactlyAsync(chunk, cancellation.Token);
                        content.Write(chunk);
                    }
                    var responseBody = request[1] == "/api/agents/printers/reconnect" ? "{\"printers\":[]}" : "{\"ok\":true}";
                    var response = Encoding.UTF8.GetBytes($"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {Encoding.UTF8.GetByteCount(responseBody)}\r\nConnection: close\r\n\r\n{responseBody}");
                    await stream.WriteAsync(response, cancellation.Token);
                    if (request[1] == "/api/agents/heartbeat")
                        received.TrySetResult((request[0], headers, JsonSerializer.Deserialize<JsonElement>(content.ToArray())));
                }
            }
            catch (OperationCanceledException) when (cancellation.IsCancellationRequested) { }
            catch (SocketException) when (cancellation.IsCancellationRequested) { }
            catch (ObjectDisposedException) when (cancellation.IsCancellationRequested) { }
            catch (Exception error) { received.TrySetException(error); throw; }
        }
    }

    private sealed class FixtureProtector : IAgentDataProtector
    {
        public byte[] Protect(byte[] plaintext) => plaintext.ToArray();
        public byte[] Unprotect(byte[] protectedData) => protectedData.ToArray();
    }
}
