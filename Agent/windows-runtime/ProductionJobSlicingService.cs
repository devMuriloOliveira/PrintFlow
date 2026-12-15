using System.Text.Json;

namespace FilaAgent.Runtime;

public sealed record ProductionJobSlicingRequest(string PrintJobId, AgentPrintFileDescriptor PrintFile, PrinterPinMetadata Printer,
    OrcaPrintRecipe? Recipe = null);
public sealed record ProductionJobSlicingResult(bool Success, JsonElement Artifact, OrcaProfile Profile, OrcaGcodeMetrics Metrics, int PlateIndex = 1);

public sealed class ProductionJobSlicingService(
    AgentCloudClient cloudClient,
    AgentPrintFileCache fileCache,
    OrcaSlicerService? slicer = null,
    IReadOnlyDictionary<string, string?>? environment = null)
{
    private readonly OrcaSlicerService _slicer = slicer ?? new OrcaSlicerService();
    private readonly IReadOnlyDictionary<string, string?> _environment = environment ?? ReadEnvironment();

    public async Task<ProductionJobSlicingResult> PrepareAsync(AgentCredentials credentials,
        ProductionJobSlicingRequest job, CancellationToken cancellationToken = default)
    {
        ArgumentNullException.ThrowIfNull(credentials);
        ArgumentNullException.ThrowIfNull(job);
        if (string.IsNullOrWhiteSpace(job.PrintJobId) || job.PrintFile is null ||
            string.IsNullOrWhiteSpace(job.PrintFile.StorageKey) || !string.Equals(job.PrintFile.Format, "3mf", StringComparison.OrdinalIgnoreCase))
            throw new InvalidDataException("O Production Job precisa de um arquivo 3MF disponível para preparar o G-code.");
        if (string.IsNullOrWhiteSpace(job.Printer?.Manufacturer) || string.IsNullOrWhiteSpace(job.Printer.Model))
            throw new InvalidDataException("Impressora com fabricante e modelo obrigatórios para preparar o G-code.");
        if (job.Printer.NozzleMm is not { } printerNozzle || !double.IsFinite(printerNozzle) || printerNozzle <= 0)
            throw new InvalidDataException("Fatiamento bloqueado: informe um bico cadastrado positivo e finito na impressora antes de preparar o G-code.");
        if (job.Recipe?.NozzleMm is not { } recipeNozzle || !double.IsFinite(recipeNozzle) || recipeNozzle <= 0)
            throw new InvalidDataException("Fatiamento bloqueado: informe um bico da receita positivo e finito antes de preparar o G-code.");
        if (Math.Abs(printerNozzle - recipeNozzle) > 0.0001)
            throw new InvalidDataException("Fatiamento bloqueado: o bico da receita diverge do bico cadastrado na impressora. Confira a receita e o bico instalado antes de preparar o G-code.");

        var executablePath = OrcaSlicerService.ResolveConfiguredExecutable(_environment);
        if (string.IsNullOrWhiteSpace(executablePath))
        {
            var unsupportedVersion = OrcaSlicerService.FindUnvalidatedStorePackageVersion();
            if (unsupportedVersion is not null)
                throw new FileNotFoundException(
                    $"OrcaSlicer Store {unsupportedVersion} está instalado, mas ainda não foi validado com esta versão do Fila Agent. " +
                    "A geração de G-code foi interrompida; atualize o Fila Agent quando essa versão do Orca tiver sido validada.");
            throw new FileNotFoundException("OrcaSlicer Store validado não encontrado. Instale-o pelo canal oficial ou informe FILA_AGENT_ORCA_SLICER_PATH.");
        }

        var source = await fileCache.EnsureCachedAsync(credentials, job.PrintJobId, job.PrintFile, cancellationToken);
        var useEmbeddedProjectSettings = Orca3mfRecipeConflictChecker.HasProjectConfiguration(source.LocalPath);
        if (useEmbeddedProjectSettings)
        {
            if (job.Recipe is null || string.IsNullOrWhiteSpace(job.Recipe.Material))
                throw new InvalidDataException("Fatiamento bloqueado: receita e material do filamento precisam estar identificados para validar o projeto 3MF.");
            var conflicts = Orca3mfRecipeConflictChecker.FindConflicts(source.LocalPath, job.Recipe);
            if (conflicts.Count > 0)
                throw new InvalidDataException("Fatiamento bloqueado: a receita do produto diverge dos ajustes autoritativos do 3MF. " +
                    string.Join("; ", conflicts.Select(conflict => $"{conflict.Parameter} ({conflict.Scope})")));
            var printerConflict = Orca3mfRecipeConflictChecker.FindPrinterConflict(source.LocalPath, job.Printer.Manufacturer!, job.Printer.Model);
            if (printerConflict is not null)
                throw new InvalidDataException($"Fatiamento bloqueado: {printerConflict.Message}");
        }
        else if (job.Recipe is { } recipe)
        {
            if (!string.IsNullOrWhiteSpace(recipe.Material) && !recipe.Material.Trim().Equals("PLA", StringComparison.OrdinalIgnoreCase))
                throw new InvalidDataException("Fatiamento bloqueado: o perfil padrao do Orca usa PLA e nao aplica o material declarado nesta receita.");
            if (recipe.NozzleTemperature is not null || recipe.BedTemperature is not null)
                throw new InvalidDataException("Fatiamento bloqueado: temperaturas explicitas em 3MF geometrico precisam de validacao por impressora e filamento antes de preparar um artefato de producao.");
        }
        var pinned = false;
        string? tempDirectory = null;
        try
        {
            await fileCache.PinAsync(source.LocalPath, job.PrintJobId, job.Printer, cancellationToken);
            pinned = true;
            tempDirectory = Directory.CreateTempSubdirectory("fila-agent-slice-").FullName;
            var bambu = string.Equals(job.Printer.Protocol, "bambu", StringComparison.OrdinalIgnoreCase);
            var outputPath = Path.Combine(tempDirectory, bambu ? "production-job.gcode.3mf" : "production-job.gcode");
            var sliced = await _slicer.SliceModelAsync(executablePath, source.LocalPath, outputPath,
                job.Printer.Manufacturer!, job.Printer.Model,
                nozzle: job.Recipe!.NozzleMm!.Value.ToString("0.###", System.Globalization.CultureInfo.InvariantCulture),
                cancellationToken: cancellationToken, exportGcode3mf: bambu,
                useEmbeddedProjectSettings: useEmbeddedProjectSettings, recipe: job.Recipe);
            var artifactProfile = sliced.Profile with { Id = $"{sliced.Profile.Id}-plate-{sliced.Artifact.PlateIndex}-v1" };
            var artifactForUpload = sliced.Artifact with { Profile = artifactProfile };
            var idempotencyKey = $"slice-{job.PrintJobId}-{sliced.Artifact.Sha256}";
            var upload = await cloudClient.UploadSlicedPrintArtifactAsync(credentials, job.PrintJobId,
                artifactForUpload, idempotencyKey,
                new PrintJobEstimate(sliced.Metrics.EstimatedPrintSeconds, sliced.Metrics.EstimatedFilamentGrams, sliced.Metrics.EstimatedFilamentMillimeters),
                cancellationToken);

            var artifact = upload.TryGetProperty("artifact", out var storedArtifact)
                ? storedArtifact.Clone()
                : JsonSerializer.SerializeToElement(new
                {
                    fileName = Path.GetFileName(sliced.Artifact.OutputPath),
                    format = sliced.Artifact.Format,
                    sha256 = sliced.Artifact.Sha256,
                    sizeBytes = sliced.Artifact.SizeBytes
                });
            return new ProductionJobSlicingResult(true, artifact, artifactProfile, sliced.Metrics, sliced.Artifact.PlateIndex);
        }
        finally
        {
            try
            {
                if (pinned) await fileCache.UnpinAsync(source.LocalPath);
            }
            finally
            {
                if (tempDirectory is not null && Directory.Exists(tempDirectory)) Directory.Delete(tempDirectory, recursive: true);
            }
        }
    }

    private static IReadOnlyDictionary<string, string?> ReadEnvironment() => Environment.GetEnvironmentVariables()
        .Cast<System.Collections.DictionaryEntry>()
        .Where(entry => entry.Key is string)
        .ToDictionary(entry => (string)entry.Key, entry => entry.Value?.ToString(), StringComparer.OrdinalIgnoreCase);
}
