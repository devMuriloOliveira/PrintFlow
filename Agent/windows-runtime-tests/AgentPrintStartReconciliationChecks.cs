using System.Text.Json;
using FilaAgent.Runtime;
using Microsoft.Data.Sqlite;

internal static class AgentPrintStartReconciliationChecks
{
    public static void Run(Action<bool, string> check)
    {
        var root = Directory.CreateTempSubdirectory("fila-start-reconciliation-").FullName;
        var path = Path.Combine(root, "operations.db");
        var credentials = new AgentCredentials { TenantId = "tenant", AgentId = "agent" };
        var request = new AgentPrintStartReconciliationRequest(1, "tenant", "agent", "printer", "job", "start",
            "verified_stopped", "Fila fisica inspecionada e encerrada pelo operador", "user", "2026-12-11T12:00:00Z");
        try
        {
            using (var store = new AgentLocalOperationsStore(path))
            {
                store.Begin(new AgentCommand("start", "start_print"));
                store.RecordPrintStartIdentity("start", credentials, "job", "printer");
                ExpectRejected(() => store.RecordPrintStartIdentity("start", credentials, "other-job", "printer"), check,
                    "identidade original nao pode ser substituida durante execucao");
                store.RecordResult("start", new { success = true, code = "PRINT_START_UNCONFIRMED", result = new { startConfirmation = "unconfirmed" } });
                check(store.GetMaintenanceActivityCounts().UnconfirmedStarts == 1, "inicio incerto bloqueia manutencao antes de reconciliar");
                store.Begin(new AgentCommand("reconcile", "reconcile_print_start"));
                var handler = new AgentPrintStartReconciliationHandler(store, () => false);
                foreach (var invalid in new[] { request with { TenantId = "other" }, request with { AgentId = "other" },
                    request with { PrintJobId = "other" }, request with { AgentPrinterId = "other" },
                    request with { StartCommandId = "missing" }, request with { Outcome = "idle" } })
                    ExpectRejected(() => handler.Execute(credentials, "reconcile", Payload(invalid)), check, "identidade ou declaracao divergente nao libera inicio");
                ExpectRejected(() => handler.Execute(credentials with { TenantId = "other" }, "reconcile", Payload(request with { TenantId = "other" })), check,
                    "credenciais atuais de outro tenant nao assumem inicio historico");
                ExpectRejected(() => handler.Execute(credentials with { AgentId = "other" }, "reconcile", Payload(request with { AgentId = "other" })), check,
                    "credenciais atuais de outro Agent nao assumem inicio historico");
                ExpectRejected(() => new AgentPrintStartReconciliationHandler(store, () => true).Execute(credentials, "reconcile", Payload(request)), check,
                    "executor em memoria impede reconciliacao");
                store.QueueProductionJobMonitor(new AgentProductionJobMonitor("other-job", "other-start", new AgentPrinterDescriptor("bambu", "network"), DateTimeOffset.UtcNow));
                ExpectRejected(() => handler.Execute(credentials, "reconcile", Payload(request)), check, "monitor persistido impede reconciliacao");
                store.AcknowledgeProductionJobMonitor("other-job");
                store.Begin(new AgentCommand("other", "printer_status"));
                ExpectRejected(() => handler.Execute(credentials, "reconcile", Payload(request)), check, "outro comando em execucao impede reconciliacao");
                store.RecordResult("other", new { success = true });
                handler.Execute(credentials, "reconcile", Payload(request));
                check(store.GetMaintenanceActivityCounts().UnconfirmedStarts == 0, "resolucao duravel libera somente o inicio correlacionado");
                var original = store.Begin(new AgentCommand("start", "start_print"));
                check(original.Status == "completed" && original.Result?.GetProperty("code").GetString() == "PRINT_START_UNCONFIRMED",
                    "reconciliacao preserva resultado e dedupe do comando fisico");
                // Close after resolution but before dispatch records the completion, reproducing a crash gap.
            }
            using (var store = new AgentLocalOperationsStore(path))
            {
                check(store.RecoverInterruptedCommands() == 1, "reinicio recupera reconciliacao interrompida apos resolucao duravel");
                var recovered = store.Begin(new AgentCommand("reconcile", "reconcile_print_start"));
                check(recovered.Result?.GetProperty("code").GetString() == "PRINT_START_RECONCILED" &&
                    recovered.Result?.GetProperty("success").GetBoolean() == true,
                    "reinicio recupera sucesso logico sem repetir ordem fisica");
                check(store.GetMaintenanceActivityCounts().UnconfirmedStarts == 0, "reinicio preserva resolucao de inicio incerto");
                store.Begin(new AgentCommand("replay", "reconcile_print_start"));
                var handler = new AgentPrintStartReconciliationHandler(store, () => false);
                handler.Execute(credentials, "replay", Payload(request));
                check(store.GetMaintenanceActivityCounts().UnconfirmedStarts == 0, "replay em novo comando conserva resolucao idempotente");
                ExpectRejected(() => handler.Execute(credentials, "replay", Payload(request with { Reason = "outra justificativa" })), check,
                    "replay divergente nao sobrescreve trilha de auditoria");
                store.RecordResult("replay", new { success = true });
                foreach (var kind in new[] { "legacy", "confirmed", "processing" })
                {
                    store.Begin(new AgentCommand(kind, "start_print"));
                    if (kind != "legacy") store.RecordPrintStartIdentity(kind, credentials, "job", "printer");
                    if (kind != "processing") store.RecordResult(kind, kind == "legacy"
                        ? new { success = true, code = "PRINT_START_UNCONFIRMED" }
                        : new { success = true, code = "confirmed" });
                    if (kind == "legacy") ExpectRejected(() => store.RecordPrintStartIdentity(kind, credentials, "job", "printer"), check,
                        "comando legado concluido nao aceita identidade retroativa");
                    store.Begin(new AgentCommand("reconcile-" + kind, "reconcile_print_start"));
                    ExpectRejected(() => handler.Execute(credentials, "reconcile-" + kind, Payload(request with { StartCommandId = kind })), check,
                        "inicio " + kind + " nao pode ser reconciliado");
                    store.RecordResult("reconcile-" + kind, new { success = false });
                    if (kind == "processing") store.RecordResult(kind, new { success = false });
                }
                check(store.GetMaintenanceActivityCounts().UnconfirmedStarts == 1, "inicio legado sem identidade continua bloqueando manutencao");
            }
        }
        finally
        {
            using var clear = new SqliteConnection(new SqliteConnectionStringBuilder { DataSource = path, Mode = SqliteOpenMode.ReadWriteCreate }.ToString());
            SqliteConnection.ClearPool(clear);
            Directory.Delete(root, recursive: true);
        }
    }

    private static JsonElement Payload(AgentPrintStartReconciliationRequest request) => JsonSerializer.SerializeToElement(request, new JsonSerializerOptions(JsonSerializerDefaults.Web));

    private static void ExpectRejected(Action action, Action<bool, string> check, string label)
    {
        try { action(); check(false, label); }
        catch (InvalidDataException) { check(true, label); }
    }
}
