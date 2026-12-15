using System.Diagnostics;
using System.Globalization;
using System.IO.Compression;
using System.Security.Cryptography;
using System.Text.Json;
using FilaAgent.Runtime;

internal static class OrcaNativePlateLiveChecks
{
    // Opt-in: requires the two-plate A1 mini project exported by Orca 2.4.2.
    // Evidence is retained for inspection; no printer connection is made.
    public static async Task RunAsync(Action<bool, string> check, string executablePath, string projectPath)
    {
        var executable = Path.GetFullPath(executablePath);
        var input = Path.GetFullPath(projectPath);
        if (!File.Exists(executable)) throw new FileNotFoundException("Executavel OrcaSlicer nao encontrado.", executable);
        if (!File.Exists(input)) throw new FileNotFoundException("Projeto A1 mini multiplaca nao encontrado.", input);

        var root = Directory.CreateTempSubdirectory("fila-orca-native-plate-live-").FullName;
        Console.WriteLine("Orca native plate live evidence: " + root);
        var inputHash = Convert.ToHexString(SHA256.HashData(await File.ReadAllBytesAsync(input)));
        await File.WriteAllTextAsync(Path.Combine(root, "input.json"), JsonSerializer.Serialize(new
        {
            Executable = executable, Project = input, Sha256 = inputHash, EngineVersion = "2.4.2"
        }));
        Console.WriteLine($"Orca native project: {input}; sha256={inputHash}");

        check(Orca3mfRecipeConflictChecker.HasProjectConfiguration(input),
            "Orca native A1 mini contem configuracao de projeto");
        check(Orca3mfRecipeConflictChecker.FindPrinterConflict(input, "Bambu Lab", "A1 mini") is null,
            "Orca native A1 mini corresponde ao modelo selecionado");
        var profile = OrcaSlicerService.ResolveOfficialProfile("Bambu Lab", "A1 mini", executable, version: "2.4.2");
        foreach (var (plate, temperature, otherTemperature) in new[] { (1, 35, 65), (2, 65, 35) })
        {
            var evidence = Directory.CreateDirectory(Path.Combine(root, "plate-" + plate)).FullName;
            var recipe = new OrcaPrintRecipe(null, null, null, temperature, null, null, 0.4, "PLA", plate);
            var accepted = Orca3mfRecipeConflictChecker.FindConflicts(input, recipe);
            var rejected = Orca3mfRecipeConflictChecker.FindConflicts(input, recipe with { BedTemperature = otherTemperature });
            await File.WriteAllTextAsync(Path.Combine(evidence, "preflight.json"),
                JsonSerializer.Serialize(new { Plate = plate, BedTemperature = temperature, AcceptedConflicts = accepted,
                    OtherBedTemperature = otherTemperature, RejectedConflicts = rejected }));
            check(accepted.Count == 0,
                $"Orca native preflight aceita placa {plate}, PLA, bico 0.4 e mesa {temperature}: {string.Join("; ", accepted.Select(item => item.Message))}");
            check(rejected.Any(item => item.Parameter == "bedTemperature"),
                $"Orca native preflight rejeita mesa {otherTemperature} da outra placa ao selecionar {plate}");

            var runner = new EvidenceRunner(evidence);
            var artifact = await new OrcaSlicerService(runner).SliceAsync(executable, input,
                Path.Combine(evidence, "output.gcode.3mf"), profile, timeout: TimeSpan.FromMinutes(2),
                exportGcode3mf: true, useEmbeddedProjectSettings: true, recipe: recipe);
            check(runner.Calls == 1 && artifact.PlateIndex == plate && artifact.SizeBytes > 0,
                $"Orca native servico gera artefato da placa {plate} em uma execucao");
            using var archive = ZipFile.OpenRead(artifact.OutputPath);
            var entry = archive.GetEntry($"Metadata/plate_{plate}.gcode");
            check(entry is not null, $"Orca native artefato contem G-code da placa {plate}");
            using var reader = new StreamReader(entry!.Open());
            var gcode = await reader.ReadToEndAsync();
            var commands = gcode.Split('\n').Select(line => line.Split(';', 2)[0].Trim()).ToArray();
            check(commands.Contains($"M190 S{temperature}", StringComparer.Ordinal),
                $"Orca native placa {plate} espera temperatura de mesa {temperature} no G-code");
            check(!commands.Contains($"M190 S{otherTemperature}", StringComparer.Ordinal),
                $"Orca native placa {plate} nao usa espera de mesa da outra placa");

            // This check is specific to the known Orca fixture, rather than a general G-code validator.
            var objectStart = gcode.IndexOf("; start printing object, unique label id:", StringComparison.Ordinal);
            var objectEnd = objectStart < 0 ? -1 : gcode.IndexOf("; stop printing object", objectStart, StringComparison.Ordinal);
            var objectCommands = objectStart < 0 || objectEnd < 0 ? [] : gcode[objectStart..objectEnd].Split('\n');
            check(objectCommands.Any(HasExtrudingMove),
                $"Orca native placa {plate} contem movimento com extrusao no trecho do objeto");
            var metrics = await OrcaGcodeMetricsReader.ReadAsync(artifact.OutputPath, plateIndex: plate);
            await File.WriteAllTextAsync(Path.Combine(evidence, "metrics.json"), JsonSerializer.Serialize(metrics));
            check(metrics.EstimatedPrintSeconds > 0 && metrics.EstimatedFilamentGrams > 0 && metrics.EstimatedFilamentMillimeters > 0,
                $"Orca native placa {plate} possui estimativas positivas de tempo, massa e comprimento");
            await File.WriteAllTextAsync(Path.Combine(evidence, "verified.json"), JsonSerializer.Serialize(new
            {
                artifact.OutputPath, artifact.Sha256, artifact.SizeBytes, artifact.PlateIndex, Metrics = metrics,
                BedTemperature = temperature
            }));
        }
        check(inputHash == Convert.ToHexString(SHA256.HashData(await File.ReadAllBytesAsync(input))),
            "Orca native preserva o projeto original apos fatiar ambas as placas");
    }

    private static bool HasExtrudingMove(string line)
    {
        var tokens = line.Split(';', 2)[0].Split(' ', StringSplitOptions.RemoveEmptyEntries);
        return tokens.Length > 1 && tokens[0] is "G0" or "G1" or "G2" or "G3" &&
            tokens.Any(token => token.Length > 1 && token[0] is 'X' or 'Y' &&
                double.TryParse(token[1..], NumberStyles.Float, CultureInfo.InvariantCulture, out var value) && double.IsFinite(value)) &&
            tokens.Any(token => token.Length > 1 && token[0] == 'E' &&
                double.TryParse(token[1..], NumberStyles.Float, CultureInfo.InvariantCulture, out var value) && double.IsFinite(value) && value > 0);
    }

    private sealed class EvidenceRunner(string evidence) : IExternalProcessRunner
    {
        public int Calls { get; private set; }

        public async Task<OrcaProcessResult> RunAsync(ProcessStartInfo info, TimeSpan timeout, CancellationToken cancellationToken = default)
        {
            Calls++;
            // Only configuration storage is isolated; slicing arguments come from OrcaSlicerService.
            info.ArgumentList.Add("--datadir");
            info.ArgumentList.Add(Path.Combine(evidence, "datadir"));
            await File.WriteAllTextAsync(Path.Combine(evidence, "command.json"),
                JsonSerializer.Serialize(new { info.FileName, Arguments = info.ArgumentList.ToArray() }), cancellationToken);
            var result = await new ExternalProcessRunner().RunAsync(info, timeout, cancellationToken);
            await File.WriteAllTextAsync(Path.Combine(evidence, "stdout.log"), result.Stdout, cancellationToken);
            await File.WriteAllTextAsync(Path.Combine(evidence, "stderr.log"), result.Stderr, cancellationToken);
            await File.WriteAllTextAsync(Path.Combine(evidence, "result.json"),
                JsonSerializer.Serialize(new { result.ExitCode }), cancellationToken);
            return result;
        }
    }
}
