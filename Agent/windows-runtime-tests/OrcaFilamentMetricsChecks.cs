using System.IO.Compression;
using FilaAgent.Runtime;

internal static class OrcaFilamentMetricsChecks
{
    public static async Task RunAsync(Action<bool, string> check)
    {
        var native = OrcaGcodeMetricsReader.Parse("; filament used [g] = 3.68\n; filament used [mm] = 1326.58\n");
        check(native.EstimatedFilamentGrams == 3.68 && native.EstimatedFilamentMillimeters == 1326.58,
            "metricas reconhecem massa e comprimento escalares do Orca 2.4.2");

        var total = OrcaGcodeMetricsReader.Parse("; filament used [g] = 1.25, 2.43\n; total filament used [g] = 3.68\n");
        check(total.EstimatedFilamentGrams == 3.68,
            "metricas preferem massa total explicita quando ha valores por filamento");
        check(OrcaGcodeMetricsReader.Parse("; total filament used [g] = 3.68\n; filament used [g] = 0.25\n").EstimatedFilamentGrams == 3.68,
            "massa total explicita prevalece independentemente da ordem dos cabecalhos");

        foreach (var value in new[] { "1.25, 2.43", "1,2", "3,68", "3.68 2.0", "3.68 invalid", "-1", "NaN", "Infinity" })
        {
            check(OrcaGcodeMetricsReader.Parse($"; filament used [g] = {value}\n").EstimatedFilamentGrams is null,
                $"massa ambigua ou invalida nao vira consumo: {value}");
            check(OrcaGcodeMetricsReader.Parse($"; filament used [mm] = {value}\n").EstimatedFilamentMillimeters is null,
                $"comprimento ambiguo ou invalido nao e truncado: {value}");
        }
        check(OrcaGcodeMetricsReader.Parse("; total filament used [g] = 1,2\n; filament used [g] = 1\n").EstimatedFilamentGrams is null,
            "total explicito ambiguo nao e substituido por massa parcial");
        check(OrcaGcodeMetricsReader.Parse("; filament used [g] = 1.0\n; filament used [g] = 2.0\n").EstimatedFilamentGrams is null,
            "multiplas linhas de massa sem total nao escolhem primeiro filamento");
        check(OrcaGcodeMetricsReader.Parse("; total filament used [g] = 1.0\n; total filament used [g] = 2.0\n").EstimatedFilamentGrams is null,
            "totais conflitantes nao geram massa confirmada");
        check(OrcaGcodeMetricsReader.Parse("; filament used [g] = 0\n").EstimatedFilamentGrams == 0,
            "massa zero explicita continua disponivel para validacao do chamador");

        var root = Directory.CreateTempSubdirectory("fila-orca-filament-contract-").FullName;
        try
        {
            var path = Path.Combine(root, "two-plates.gcode.3mf");
            using (var archive = ZipFile.Open(path, ZipArchiveMode.Create))
            {
                using (var writer = new StreamWriter(archive.CreateEntry("Metadata/plate_1.gcode").Open()))
                    await writer.WriteAsync("; filament used [g] = 3.68\n");
                using (var writer = new StreamWriter(archive.CreateEntry("Metadata/plate_2.gcode").Open()))
                    await writer.WriteAsync("; filament used [g] = 7.42\n");
            }
            var selected = await OrcaGcodeMetricsReader.ReadAsync(path, plateIndex: 2);
            check(selected.EstimatedFilamentGrams == 7.42,
                "leitura do artefato usa massa da placa selecionada sem misturar placas");
        }
        finally
        {
            Directory.Delete(root, recursive: true);
        }
    }
}
