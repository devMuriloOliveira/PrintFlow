using System.Globalization;
using System.IO.Compression;
using System.Text.Json;
using System.Xml;
using System.Xml.Linq;

namespace FilaAgent.Runtime;

public sealed record OrcaPrintRecipe(double? LayerHeightMm, double? InfillPercent, double? NozzleTemperature,
    double? BedTemperature, bool? Support, double? ScalePercent, double? NozzleMm, string? Material, int? PlateIndex = null);
public sealed record Orca3mfRecipeConflict(string Parameter, string Scope, string Message);

/// <summary>Compares the product recipe with explicit Orca/Bambu project settings in a 3MF package.</summary>
public static class Orca3mfRecipeConflictChecker
{
    private const int MaxEntries = 4096;
    private const long MaxSettingsBytes = 1024 * 1024;
    private const double Tolerance = 0.0001;

    public static bool HasProjectConfiguration(string path)
    {
        using var stream = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.Read);
        using var archive = new ZipArchive(stream, ZipArchiveMode.Read);
        return archive.Entries.Any(entry => entry.FullName.Equals("Metadata/project_settings.config", StringComparison.OrdinalIgnoreCase) ||
            entry.FullName.Equals("Metadata/model_settings.config", StringComparison.OrdinalIgnoreCase) ||
            entry.FullName.Equals("Metadata/layer_config_ranges.xml", StringComparison.OrdinalIgnoreCase) ||
            entry.FullName.StartsWith("Metadata/layer_heights_profile", StringComparison.OrdinalIgnoreCase) ||
            entry.FullName.StartsWith("Metadata/print_setting_", StringComparison.OrdinalIgnoreCase) ||
            entry.FullName.StartsWith("Metadata/process_settings_", StringComparison.OrdinalIgnoreCase) ||
            entry.FullName.StartsWith("Metadata/filament_settings_", StringComparison.OrdinalIgnoreCase) ||
            entry.FullName.StartsWith("Metadata/machine_settings_", StringComparison.OrdinalIgnoreCase) ||
            entry.FullName.Equals("Metadata/custom_gcode_per_layer.xml", StringComparison.OrdinalIgnoreCase));
    }

    public static IReadOnlyList<Orca3mfRecipeConflict> FindConflicts(string path, OrcaPrintRecipe recipe)
    {
        ArgumentNullException.ThrowIfNull(recipe);
        using var stream = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.Read);
        using var archive = new ZipArchive(stream, ZipArchiveMode.Read);
        if (archive.Entries.Count > MaxEntries) throw new InvalidDataException("Projeto 3MF excede o limite de entradas suportado para validar a receita.");

        var conflicts = new List<Orca3mfRecipeConflict>();
        var entries = archive.Entries.ToDictionary(item => item.FullName, StringComparer.OrdinalIgnoreCase);
        JsonDocument? project = null;
        XDocument? modelSettings = null;
        XDocument? ranges = null;
        try
        {
            if (entries.TryGetValue("Metadata/project_settings.config", out var projectEntry))
                project = JsonDocument.Parse(ReadSettings(projectEntry));
            if (entries.TryGetValue("Metadata/model_settings.config", out var modelEntry))
                modelSettings = ReadXml(modelEntry);
            if (entries.TryGetValue("Metadata/layer_config_ranges.xml", out var rangesEntry))
                ranges = ReadXml(rangesEntry);
            var plates = modelSettings?.Descendants().Where(element => element.Name.LocalName == "plate").ToArray() ?? [];
            var temperaturePlates = plates;
            if (recipe.PlateIndex is { } selectedPlate)
            {
                var platesById = new Dictionary<int, XElement>();
                var validIdentities = selectedPlate > 0;
                foreach (var plate in plates)
                {
                    var identities = plate.Elements().Where(element => element.Name.LocalName == "metadata" &&
                        string.Equals((string?)element.Attribute("key"), "plater_id", StringComparison.OrdinalIgnoreCase)).ToArray();
                    var rawIdentity = identities.Length == 1 ? (string?)identities[0].Attribute("value") ?? identities[0].Value : null;
                    if (!int.TryParse(rawIdentity?.Trim(), NumberStyles.None, CultureInfo.InvariantCulture, out var plateId) ||
                        plateId <= 0 || !platesById.TryAdd(plateId, plate))
                        validIdentities = false;
                }
                if (!validIdentities || !platesById.TryGetValue(selectedPlate, out var selected))
                {
                    conflicts.Add(new("plateIndex", "plate", "A placa selecionada nao pode ser identificada com seguranca: plater_id ausente, invalido, duplicado ou selecao inexistente no projeto 3MF."));
                    temperaturePlates = [];
                }
                else temperaturePlates = [selected];
            }
            if (entries.Keys.Any(key => key.StartsWith("Metadata/layer_heights_profile", StringComparison.OrdinalIgnoreCase)))
                conflicts.Add(new("layerHeightMm", "variable-layer-profile", "O perfil de altura variavel do 3MF nao pode ser comparado com a receita escalar do produto."));

            if (project is not null)
            {
                var root = project.RootElement;
                CompareJsonNumber(root, "layer_height", recipe.LayerHeightMm, "layerHeightMm", "project", conflicts);
                CompareJsonPercent(root, "sparse_infill_density", recipe.InfillPercent, "infillPercent", "project", conflicts);
                CompareJsonBool(root, "enable_support", recipe.Support, "support", "project", conflicts);
                CompareJsonNumberVector(root, "nozzle_temperature", recipe.NozzleTemperature, "nozzleTemperature", "project", conflicts);
                CompareJsonNumberVector(root, "nozzle_temperature_initial_layer", recipe.NozzleTemperature, "nozzleTemperature", "project-initial-layer", conflicts);
                CompareJsonNumberVector(root, "nozzle_diameter", recipe.NozzleMm, "nozzleMm", "project", conflicts);
                CompareMaterial(root, recipe.Material, conflicts);
                var bedType = GetString(root, "curr_bed_type") ?? GetString(root, "bed_type");
                if (plates.Length == 0 && recipe.PlateIndex is null)
                    CompareBedTemperature(root, bedType, recipe.BedTemperature, "project", conflicts);
            }
            else
            {
                conflicts.Add(new("projectSettings", "project", "A receita efetiva do projeto 3MF não está disponível em project_settings.config."));
            }

            if (modelSettings is not null)
            {
                foreach (var element in modelSettings.Descendants().Where(item => item.Name.LocalName is "object" or "part" or "volume" or "plate"))
                {
                    var scope = element.Name.LocalName;
                    var values = ReadMetadata(element);
                    CompareValue(values, "layer_height", recipe.LayerHeightMm, "layerHeightMm", scope, conflicts, ParseNumber);
                    CompareValue(values, "sparse_infill_density", recipe.InfillPercent, "infillPercent", scope, conflicts, ParsePercent);
                    CompareValue(values, "enable_support", recipe.Support, "support", scope, conflicts, ParseBool);
                    CompareValue(values, "nozzle_temperature", recipe.NozzleTemperature, "nozzleTemperature", scope, conflicts, ParseNumber);
                    CompareValue(values, "nozzle_temperature_initial_layer", recipe.NozzleTemperature, "nozzleTemperature", scope + "-initial-layer", conflicts, ParseNumber);
                    CompareValue(values, "nozzle_diameter", recipe.NozzleMm, "nozzleMm", scope, conflicts, ParseNumber);
                    if (scope is "object" or "part" or "volume") CompareMaterial(values, recipe.Material, scope, conflicts);
                }
            }

            foreach (var plate in temperaturePlates)
            {
                var values = ReadMetadata(plate);
                var bedType = values.TryGetValue("bed_type", out var configuredBedType) ? configuredBedType : null;
                var inheritedBedType = project is not null
                    ? GetString(project.RootElement, "curr_bed_type") ?? GetString(project.RootElement, "bed_type")
                    : null;
                var effectiveBedType = bedType is null || bedType.Equals("Default Plate", StringComparison.Ordinal)
                    ? inheritedBedType
                    : bedType;
                if (project is not null) CompareBedTemperature(project.RootElement, effectiveBedType, recipe.BedTemperature, "plate-effective", conflicts);
                CompareBedTemperature(values, effectiveBedType, recipe.BedTemperature, "plate", conflicts);
            }

            if (ranges is not null)
            {
                foreach (var option in ranges.Descendants().Where(item => item.Name.LocalName == "option"))
                {
                    var key = (string?)option.Attribute("opt_key");
                    if (string.Equals(key, "layer_height", StringComparison.OrdinalIgnoreCase))
                        CompareSingle(ParseNumber(option.Value), recipe.LayerHeightMm, "layerHeightMm", "z-range", conflicts);
                    else if (string.Equals(key, "sparse_infill_density", StringComparison.OrdinalIgnoreCase))
                        CompareSingle(ParsePercent(option.Value), recipe.InfillPercent, "infillPercent", "z-range", conflicts);
                }
            }

            // Orca's 3MF does not expose a single effective scale value comparable to this field.
            if (recipe.ScalePercent is { } scale && Math.Abs(scale - 100) > Tolerance)
                conflicts.Add(new("scalePercent", "unresolved", "Escala diferente de 100% nao pode ser comparada com seguranca ao projeto 3MF."));

            return conflicts;
        }
        catch (JsonException error) { throw new InvalidDataException("Configuracao JSON do projeto 3MF invalida; slicing bloqueado.", error); }
        catch (XmlException error) { throw new InvalidDataException("Configuracao XML do projeto 3MF invalida; slicing bloqueado.", error); }
        finally { project?.Dispose(); }
    }

    public static Orca3mfRecipeConflict? FindPrinterConflict(string path, string manufacturer, string model)
    {
        using var stream = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.Read);
        using var archive = new ZipArchive(stream, ZipArchiveMode.Read);
        var settings = archive.GetEntry("Metadata/project_settings.config");
        if (settings is null)
            return new Orca3mfRecipeConflict("printerModel", "project", "O modelo da impressora não está identificado nos ajustes do 3MF.");

        using var document = JsonDocument.Parse(ReadSettings(settings));
        var projectModel = document.RootElement.TryGetProperty("printer_model", out var value) && value.ValueKind == JsonValueKind.String
            ? value.GetString()
            : null;
        if (string.IsNullOrWhiteSpace(projectModel))
            return new Orca3mfRecipeConflict("printerModel", "project", "O modelo da impressora não está identificado nos ajustes do 3MF.");

        return OrcaSlicerService.NormalizePrinterKey(manufacturer, projectModel) == OrcaSlicerService.NormalizePrinterKey(manufacturer, model)
            ? null
            : new Orca3mfRecipeConflict("printerModel", "project", "O modelo da impressora nos ajustes do 3MF diverge da impressora selecionada.");
    }

    private static byte[] ReadSettings(ZipArchiveEntry entry)
    {
        if (entry.Length > MaxSettingsBytes) throw new InvalidDataException($"Configuracao 3MF {entry.FullName} excede o limite de leitura.");
        using var source = entry.Open();
        using var destination = new MemoryStream();
        var buffer = new byte[81920];
        while (true)
        {
            var read = source.Read(buffer, 0, buffer.Length);
            if (read == 0) break;
            if (destination.Length + read > MaxSettingsBytes)
                throw new InvalidDataException($"Configuracao 3MF {entry.FullName} excede o limite descompactado.");
            destination.Write(buffer, 0, read);
        }
        return destination.ToArray();
    }

    private static XDocument ReadXml(ZipArchiveEntry entry) => XDocument.Load(new MemoryStream(ReadSettings(entry)), LoadOptions.None);

    private static void CompareJsonNumber(JsonElement root, string key, double? expected, string parameter, string scope, List<Orca3mfRecipeConflict> conflicts)
    {
        if (expected is null) return;
        if (root.TryGetProperty(key, out var value)) CompareSingle(ParseNumber(value), expected, parameter, scope, conflicts);
        else conflicts.Add(new(parameter, scope, $"O valor {key} nao foi identificado na configuracao do projeto 3MF."));
    }

    private static void CompareJsonPercent(JsonElement root, string key, double? expected, string parameter, string scope, List<Orca3mfRecipeConflict> conflicts)
    {
        if (expected is null) return;
        if (root.TryGetProperty(key, out var value)) CompareSingle(ParsePercent(value), expected, parameter, scope, conflicts);
        else conflicts.Add(new(parameter, scope, $"O valor {key} nao foi identificado na configuracao do projeto 3MF."));
    }

    private static void CompareJsonBool(JsonElement root, string key, bool? expected, string parameter, string scope, List<Orca3mfRecipeConflict> conflicts)
    {
        if (expected is not { } desired) return;
        if (root.TryGetProperty(key, out var value))
        {
            var actual = ParseBool(value);
            if (actual is null || actual != desired) conflicts.Add(new(parameter, scope, $"O valor {key} do projeto 3MF diverge ou nao pode ser interpretado."));
        }
        else conflicts.Add(new(parameter, scope, $"O valor {key} nao foi identificado na configuracao do projeto 3MF."));
    }

    private static void CompareJsonNumberVector(JsonElement root, string key, double? expected, string parameter, string scope, List<Orca3mfRecipeConflict> conflicts)
    {
        if (expected is null) return;
        if (!root.TryGetProperty(key, out var value))
        {
            conflicts.Add(new(parameter, scope, $"O valor {key} nao foi identificado na configuracao do projeto 3MF."));
            return;
        }
        var numbers = value.ValueKind == JsonValueKind.Array ? value.EnumerateArray().Select(ParseNumber).ToArray() : [ParseNumber(value)];
        if (numbers.Length == 0) conflicts.Add(new(parameter, scope, $"O valor {key} nao possui dados comparaveis no projeto 3MF."));
        foreach (var number in numbers) CompareSingle(number, expected, parameter, scope, conflicts);
    }

    private static void CompareMaterial(JsonElement root, string? expected, List<Orca3mfRecipeConflict> conflicts)
    {
        if (expected is null) return;
        if (root.TryGetProperty("filament_type", out var value))
        {
            var materials = value.ValueKind == JsonValueKind.Array ? value.EnumerateArray().Select(item => item.ValueKind == JsonValueKind.String ? item.GetString() : null) : [value.ValueKind == JsonValueKind.String ? value.GetString() : null];
            if (!materials.Any()) conflicts.Add(new("material", "project", "O material nao possui dados comparaveis no projeto 3MF."));
            foreach (var material in materials) CompareMaterialValue(material, expected, "project", conflicts);
        }
        else conflicts.Add(new("material", "project", "O material nao foi identificado na configuracao do projeto 3MF."));
    }

    private static void CompareMaterial(IDictionary<string, string> values, string? expected, string scope, List<Orca3mfRecipeConflict> conflicts)
    {
        if (values.TryGetValue("filament_type", out var material)) CompareMaterialValue(material, expected, scope, conflicts);
    }

    private static void CompareMaterialValue(string? actual, string? expected, string scope, List<Orca3mfRecipeConflict> conflicts)
    {
        if (expected is not null && (actual is null || !NormalizeMaterial(actual).Equals(NormalizeMaterial(expected), StringComparison.OrdinalIgnoreCase)))
            conflicts.Add(new("material", scope, "O material configurado no projeto 3MF diverge do material do produto."));
    }

    private static string NormalizeMaterial(string material) => material.Trim().Split(' ', StringSplitOptions.RemoveEmptyEntries).FirstOrDefault() ?? string.Empty;

    private static void CompareBedTemperature(JsonElement root, string? bedType, double? expected, string scope, List<Orca3mfRecipeConflict> conflicts)
    {
        if (expected is null) return;
        if (bedType is null)
        {
            conflicts.Add(new("bedTemperature", scope, "O tipo de mesa nao foi identificado para comparar a temperatura efetiva do projeto 3MF."));
            return;
        }
        var key = BedTemperatureKey(bedType);
        if (key is null)
        {
            conflicts.Add(new("bedTemperature", scope, $"Tipo de mesa 3MF desconhecido: {bedType}."));
            return;
        }
        CompareJsonNumberVector(root, key, expected, "bedTemperature", scope, conflicts);
        CompareJsonNumberVector(root, key + "_initial_layer", expected, "bedTemperature", scope + "-initial-layer", conflicts);
    }

    private static void CompareBedTemperature(IDictionary<string, string> values, string? bedType, double? expected, string scope, List<Orca3mfRecipeConflict> conflicts)
    {
        if (bedType is null || expected is null) return;
        var key = BedTemperatureKey(bedType);
        if (key is null) { conflicts.Add(new("bedTemperature", scope, $"Tipo de mesa 3MF desconhecido: {bedType}.")); return; }
        CompareValue(values, key, expected, "bedTemperature", scope, conflicts, ParseNumber);
        CompareValue(values, key + "_initial_layer", expected, "bedTemperature", scope + "-initial-layer", conflicts, ParseNumber);
    }

    private static string? BedTemperatureKey(string type) => type.Trim().ToLowerInvariant() switch
    {
        "textured pei plate" => "textured_plate_temp",
        "cool plate" => "cool_plate_temp",
        "textured cool plate" => "textured_cool_plate_temp",
        "engineering plate" => "eng_plate_temp",
        "hot plate" or "high temp plate" => "hot_plate_temp",
        "supertack plate" => "supertack_plate_temp",
        _ => null
    };

    private static IDictionary<string, string> ReadMetadata(XElement element) => element.Elements()
        .Where(child => child.Name.LocalName == "metadata")
        .Where(child => child.Attribute("key") is not null)
        .GroupBy(child => (string)child.Attribute("key")!, StringComparer.OrdinalIgnoreCase)
        .ToDictionary(group => group.Key, group => (string?)group.Last().Attribute("value") ?? group.Last().Value, StringComparer.OrdinalIgnoreCase);

    private static string? GetString(JsonElement element, string key) => element.TryGetProperty(key, out var value) && value.ValueKind == JsonValueKind.String ? value.GetString() : null;

    private static void CompareValue(IDictionary<string, string> values, string key, double? expected, string parameter, string scope, List<Orca3mfRecipeConflict> conflicts, Func<string, double?> parser)
    {
        if (values.TryGetValue(key, out var raw)) CompareSingle(parser(raw), expected, parameter, scope, conflicts);
    }

    private static void CompareValue(IDictionary<string, string> values, string key, bool? expected, string parameter, string scope, List<Orca3mfRecipeConflict> conflicts, Func<string, bool?> parser)
    {
        if (values.TryGetValue(key, out var raw) && expected is { } desired && parser(raw) != desired)
            conflicts.Add(new(parameter, scope, $"O valor {key} do projeto 3MF diverge ou nao pode ser interpretado."));
    }

    private static void CompareSingle(double? actual, double? expected, string parameter, string scope, List<Orca3mfRecipeConflict> conflicts)
    {
        if (expected is { } desired && (actual is null || Math.Abs(actual.Value - desired) > Tolerance))
            conflicts.Add(new(parameter, scope, $"O valor de {parameter} no projeto 3MF diverge ou nao pode ser interpretado."));
    }

    private static double? ParseNumber(JsonElement value) => value.ValueKind switch
    {
        JsonValueKind.Number when value.TryGetDouble(out var number) && double.IsFinite(number) => number,
        JsonValueKind.String => ParseNumber(value.GetString()),
        _ => null
    };
    private static double? ParseNumber(string? raw) => double.TryParse(raw?.Trim(), NumberStyles.Float, CultureInfo.InvariantCulture, out var number) && double.IsFinite(number) ? number : null;
    private static double? ParsePercent(JsonElement value) => value.ValueKind == JsonValueKind.String ? ParsePercent(value.GetString()) : ParseNumber(value);
    private static double? ParsePercent(string? raw) => ParseNumber(raw?.Trim().TrimEnd('%').Trim());
    private static bool? ParseBool(string raw) => raw.Trim() switch
    {
        "1" => true,
        "0" => false,
        _ when bool.TryParse(raw, out var value) => value,
        _ => null
    };
    private static bool? ParseBool(JsonElement value) => value.ValueKind switch
    {
        JsonValueKind.True => true,
        JsonValueKind.False => false,
        JsonValueKind.Number when value.TryGetInt32(out var number) && number is 0 or 1 => number == 1,
        JsonValueKind.String => ParseBool(value.GetString() ?? string.Empty),
        _ => null
    };
}
