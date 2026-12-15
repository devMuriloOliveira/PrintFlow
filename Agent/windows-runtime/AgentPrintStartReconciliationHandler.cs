using System.Globalization;
using System.Text.Json;

namespace FilaAgent.Runtime;

public sealed record AgentPrintStartReconciliationRequest(int SchemaVersion, string TenantId, string AgentId,
    string AgentPrinterId, string PrintJobId, string StartCommandId, string Outcome, string Reason,
    string RequestedByUserId, string RequestedAt);

/// <summary>Records an operator's verified physical shutdown without issuing a printer command.</summary>
public sealed class AgentPrintStartReconciliationHandler(AgentLocalOperationsStore operationsStore, Func<bool> hasActiveExecutors)
{
    public object Execute(AgentCredentials credentials, string reconciliationCommandId, JsonElement payload)
    {
        if (payload.ValueKind != JsonValueKind.Object || !payload.TryGetProperty("schemaVersion", out var version) ||
            version.ValueKind != JsonValueKind.Number || !version.TryGetInt32(out var schema) || schema != 1)
            throw new InvalidDataException("Versao de reconciliacao de inicio invalida.");
        var request = new AgentPrintStartReconciliationRequest(schema, Text(payload, "tenantId"), Text(payload, "agentId"),
            Text(payload, "agentPrinterId"), Text(payload, "printJobId"), Text(payload, "startCommandId"),
            Text(payload, "outcome"), Text(payload, "reason"), Text(payload, "requestedByUserId"), Text(payload, "requestedAt"));
        if (string.IsNullOrWhiteSpace(credentials.TenantId) || string.IsNullOrWhiteSpace(credentials.AgentId) ||
            request.TenantId != credentials.TenantId || request.AgentId != credentials.AgentId)
            throw new InvalidDataException("Reconciliacao nao corresponde ao pareamento atual do Agent.");
        if (request.Outcome != "verified_stopped" || request.Reason.Length is < 10 or > 1000 ||
            !DateTimeOffset.TryParse(request.RequestedAt, CultureInfo.InvariantCulture, DateTimeStyles.None, out _))
            throw new InvalidDataException("Declaracao operacional de encerramento invalida.");
        if (hasActiveExecutors()) throw new InvalidDataException("Existe executor de impressao ou monitor ativo no Agent.");
        var replay = operationsStore.ResolveUnconfirmedPrintStart(reconciliationCommandId, request);
        return BuildResult(request, replay);
    }

    internal static object BuildResult(AgentPrintStartReconciliationRequest request, bool replay) => new
        {
            success = true,
            code = "PRINT_START_RECONCILED",
            result = new { reconciled = true, alreadyResolved = replay, outcome = request.Outcome,
                printJobId = request.PrintJobId, startCommandId = request.StartCommandId,
                agentPrinterId = request.AgentPrinterId }
        };

    private static string Text(JsonElement payload, string name)
    {
        if (!payload.TryGetProperty(name, out var value) || value.ValueKind != JsonValueKind.String ||
            string.IsNullOrWhiteSpace(value.GetString()) || value.GetString()!.Length > 1000)
            throw new InvalidDataException("Campo de reconciliacao invalido: " + name);
        return value.GetString()!;
    }
}
