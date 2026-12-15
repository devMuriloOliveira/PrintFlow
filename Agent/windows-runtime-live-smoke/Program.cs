using FilaAgent.Runtime;
using System.IO.Compression;

const string TestModel = """
solid FilaAgentSmoke
  facet normal 0 0 -1
    outer loop
      vertex 0 0 0
      vertex 0 20 0
      vertex 20 0 0
    endloop
  endfacet
  facet normal 0 -1 0
    outer loop
      vertex 0 0 0
      vertex 20 0 0
      vertex 0 0 20
    endloop
  endfacet
  facet normal -1 0 0
    outer loop
      vertex 0 0 0
      vertex 0 0 20
      vertex 0 20 0
    endloop
  endfacet
  facet normal 1 1 1
    outer loop
      vertex 20 0 0
      vertex 0 20 0
      vertex 0 0 20
    endloop
  endfacet
endsolid FilaAgentSmoke
""";

var environment = new Dictionary<string, string?>(StringComparer.OrdinalIgnoreCase);
var executable = args.Length > 0
    ? Path.GetFullPath(args[0])
    : OrcaSlicerService.ResolveConfiguredExecutable(environment);
if (string.IsNullOrWhiteSpace(executable) || !File.Exists(executable))
{
    Console.Error.WriteLine("OrcaSlicer validado nao foi localizado neste contexto do Windows; nenhum processo foi iniciado.");
    return 2;
}

var root = Directory.CreateTempSubdirectory("fila-agent-orca-live-smoke-");
try
{
    var modelPath = Path.Combine(root.FullName, "modelo-tetraedro.stl");
    var outputPath = Path.Combine(root.FullName, "modelo-tetraedro.gcode.3mf");
    await File.WriteAllTextAsync(modelPath, TestModel);

    var temperatureSmoke = args.Contains("--temperature", StringComparer.OrdinalIgnoreCase);
    var recipe = temperatureSmoke ? new OrcaPrintRecipe(null, null, 215, 65, null, null, 0.4, "PLA") : null;
    var result = await new OrcaSlicerService().SliceModelAsync(executable, modelPath, outputPath,
        "Bambu Lab", temperatureSmoke ? "A1 mini" : "P1S", timeout: TimeSpan.FromMinutes(5), exportGcode3mf: true, recipe: recipe);

    if (!File.Exists(outputPath) || new FileInfo(outputPath).Length == 0 || result.Artifact.Format != "gcode")
        throw new InvalidDataException("OrcaSlicer nao produziu o pacote de G-code esperado.");

    if (temperatureSmoke)
    {
        using var archive = ZipFile.OpenRead(outputPath);
        var entry = archive.GetEntry($"Metadata/plate_{result.Artifact.PlateIndex}.gcode")
            ?? throw new InvalidDataException("G-code da placa selecionada ausente.");
        using var reader = new StreamReader(entry.Open());
        var gcode = await reader.ReadToEndAsync();
        foreach (var expected in new[] { "; nozzle_temperature = 215", "; nozzle_temperature_initial_layer = 215", "; cool_plate_temp = 65", "; cool_plate_temp_initial_layer = 65", "M190 S65", "M109 S215" })
            if (!gcode.Contains(expected, StringComparison.Ordinal))
                throw new InvalidDataException($"G-code nao confirmou configuracao ou comando esperado: {expected}");
        Console.WriteLine("PASS: A1 mini confirmou temperaturas da receita no pacote e nos comandos de aquecimento.");
    }

    Console.WriteLine("PASS: OrcaSlicer produziu pacote .gcode.3mf local.");
    Console.WriteLine($"Executable: {executable}");
    Console.WriteLine($"Profile: {result.Profile.Id} v{result.Profile.Version}");
    Console.WriteLine($"SHA-256: {result.Artifact.Sha256}");
    Console.WriteLine($"Bytes: {result.Artifact.SizeBytes}");
    Console.WriteLine($"Estimated seconds: {result.Metrics.EstimatedPrintSeconds?.ToString(System.Globalization.CultureInfo.InvariantCulture) ?? "unavailable"}");
    return 0;
}
finally
{
    root.Delete(recursive: true);
}
