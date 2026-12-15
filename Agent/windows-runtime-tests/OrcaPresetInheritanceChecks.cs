using System.Diagnostics;
using System.IO.Compression;
using System.Text.Json;
using System.Text.Json.Nodes;
using FilaAgent.Runtime;

internal static class OrcaPresetInheritanceChecks
{
    public static async Task RunAsync(Action<bool, string> check)
    {
        var root = Directory.CreateTempSubdirectory("fila-orca-preset-contract-").FullName;
        try
        {
            var executable = Path.Combine(root, "orca", "orca-slicer.exe");
            Directory.CreateDirectory(Path.GetDirectoryName(executable)!);
            await File.WriteAllTextAsync(executable, "fake executable");
            var input = Path.Combine(root, "geometry.3mf");
            await File.WriteAllTextAsync(input, "geometry fixture; runner only");
            var bundle = Path.Combine(Path.GetDirectoryName(executable)!, "resources", "profiles", "BBL");
            foreach (var category in new[] { "machine", "process", "filament" })
                Directory.CreateDirectory(Path.Combine(bundle, category));
            var machine = Path.Combine(bundle, "machine", "child.json");
            var process = Path.Combine(bundle, "process", "child.json");
            var filament = Path.Combine(bundle, "filament", "vendor", "child.json");
            Directory.CreateDirectory(Path.GetDirectoryName(filament)!);
            var filamentBase = Path.Combine(bundle, "filament", "shared", "base.json");
            Directory.CreateDirectory(Path.GetDirectoryName(filamentBase)!);
            const string childMachine = """
                {"type":"machine","name":"Child machine","inherits":"Shared base","setting_id":"GM020",
                 "nozzle_diameter":["0.4"],"printer_variant":"0.4","replacement":["child"],"nullable":null}
                """;
            await File.WriteAllTextAsync(Path.Combine(bundle, "machine", "base.json"), """
                {"type":"machine","name":"Shared base","printable_area":["0x0","180x0","180x180","0x180"],
                 "replacement":["parent","extra"],"nullable":"parent","machine_start_gcode":"M17"}
                """);
            await File.WriteAllTextAsync(machine, childMachine);
            await File.WriteAllTextAsync(Path.Combine(bundle, "process", "base.json"), """
                {"type":"process","name":"Shared base","layer_height":"0.2","line_width":"0.42","replacement":["parent"]}
                """);
            await File.WriteAllTextAsync(process, """
                {"type":"process","name":"Child process","inherits":"Shared base","setting_id":"GP004","replacement":[]}
                """);
            await File.WriteAllTextAsync(filamentBase, """
                {"type":"filament","name":"Shared base","filament_flow_ratio":["0.98"],"filament_max_volumetric_speed":["21"]}
                """);
            await File.WriteAllTextAsync(filament, """
                {"type":"filament","name":"Child filament","inherits":"Shared base","filament_id":"GFA00"}
                """);
            // The official machine/filament directories also contain model and color metadata.
            await File.WriteAllTextAsync(Path.Combine(bundle, "machine", "model.json"),
                """{"type":"machine_model","name":"Model metadata"}""");
            await File.WriteAllTextAsync(Path.Combine(bundle, "filament", "colors.json"),
                """{"PLA":{"color":"#ffffff"}}""");
            var manifestPath = Path.GetFullPath(Path.Combine(bundle, "..", "BBL.json"));
            async Task WriteManifestAsync()
            {
                var manifest = new JsonObject();
                foreach (var category in new[] { "machine", "process", "filament" })
                {
                    var entries = new JsonArray();
                    foreach (var path in Directory.EnumerateFiles(Path.Combine(bundle, category), "*.json", SearchOption.AllDirectories))
                    {
                        var preset = JsonNode.Parse(await File.ReadAllTextAsync(path))!.AsObject();
                        if (preset["type"]?.GetValue<string>() == category)
                            entries.Add(new JsonObject { ["name"] = preset["name"]!.DeepClone(),
                                ["sub_path"] = Path.GetRelativePath(bundle, path).Replace('\\', '/') });
                    }
                    manifest[category + "_list"] = entries;
                }
                await File.WriteAllTextAsync(manifestPath, manifest.ToJsonString());
            }
            await WriteManifestAsync();
            var originalMachine = await File.ReadAllTextAsync(machine);
            var profile = new OrcaProfile("fixture-pla", "2.4.2", [machine, process], [filament]);
            var runner = new InspectingRunner();
            runner.Inspect = paths =>
            {
                var resolved = paths.Select(path => JsonNode.Parse(File.ReadAllText(path))!.AsObject()).ToArray();
                check(resolved.All(document => !document.ContainsKey("inherits")),
                    "Orca recebe presets completos sem heranca pendente");
                check(resolved[0]["printable_area"]!.AsArray().Count == 4 &&
                    resolved[0]["machine_start_gcode"]!.GetValue<string>() == "M17" &&
                    resolved[1]["line_width"]!.GetValue<string>() == "0.42" &&
                    resolved[2]["filament_flow_ratio"]![0]!.GetValue<string>() == "0.98",
                    "Orca resolve maquina, processo e filamento na categoria correta");
                check(resolved[0]["replacement"]!.AsArray().Count == 1 &&
                    resolved[0]["replacement"]![0]!.GetValue<string>() == "child" &&
                    resolved[1]["replacement"]!.AsArray().Count == 0 &&
                    resolved[0].ContainsKey("nullable") && resolved[0]["nullable"] is null,
                    "Orca substitui vetores e null do pai sem concatenar valores");
                check(resolved[0]["name"]!.GetValue<string>() == "Child machine" &&
                    resolved[0]["setting_id"]!.GetValue<string>() == "GM020" &&
                    resolved[1]["setting_id"]!.GetValue<string>() == "GP004" &&
                    resolved[2]["filament_id"]!.GetValue<string>() == "GFA00",
                    "Orca preserva nomes e identificadores dos presets selecionados");
                check(paths.All(path => !path.StartsWith(bundle, StringComparison.OrdinalIgnoreCase)),
                    "Orca usa copia temporaria sem substituir o bundle");
            };
            var artifact = await new OrcaSlicerService(runner).SliceAsync(executable, input,
                Path.Combine(root, "success", "out.gcode"), profile);
            check(artifact.Profile == profile && runner.LoadedPaths.All(path => !File.Exists(path)) &&
                !Directory.Exists(Path.GetDirectoryName(runner.LoadedPaths[0])),
                "Orca preserva referencia do perfil e limpa presets temporarios apos sucesso");
            check(await File.ReadAllTextAsync(machine) == originalMachine,
                "Orca mantem o preset original do bundle intacto");

            var nozzleMachine = Path.Combine(bundle, "machine", "Bambu Lab A1 mini 0.6 nozzle.json");
            await File.WriteAllTextAsync(nozzleMachine, """
                {"type":"machine","name":"Bambu Lab A1 mini 0.6 nozzle","inherits":"Child machine",
                 "nozzle_diameter":["0.6"],"printer_variant":"0.6","default_print_profile":"0.30 Standard",
                 "default_filament_profile":["Generic PLA 0.6"]}
                """);
            await File.WriteAllTextAsync(Path.Combine(bundle, "process", "0.30 Standard.json"), """
                {"type":"process","name":"0.30 Standard","inherits":"Shared base","layer_height":"0.3"}
                """);
            await File.WriteAllTextAsync(Path.Combine(bundle, "filament", "vendor", "Generic PLA 0.6.json"), """
                {"type":"filament","name":"Generic PLA 0.6","inherits":"Shared base","filament_flow_ratio":["1.01"]}
                """);
            var nozzleProfile = OrcaSlicerService.ResolveOfficialProfile("Bambu Lab", "A1 mini", executable, nozzle: "0.6");
            foreach (var path in nozzleProfile.SettingsPaths.Skip(1).Concat(nozzleProfile.FilamentPaths))
                await File.WriteAllTextAsync(path, JsonSerializer.Serialize(new
                {
                    type = Path.GetFileName(Path.GetDirectoryName(path)),
                    name = Path.GetFileNameWithoutExtension(path)
                }));
            await WriteManifestAsync();
            var nozzleRunner = new InspectingRunner();
            var nozzleProfilesResolved = false;
            nozzleRunner.Inspect = paths =>
            {
                var loadedNozzleMachine = JsonNode.Parse(File.ReadAllText(paths[0]))!.AsObject();
                var loadedNozzleProcess = JsonNode.Parse(File.ReadAllText(paths[1]))!.AsObject();
                var loadedNozzleFilament = JsonNode.Parse(File.ReadAllText(paths[2]))!.AsObject();
                nozzleProfilesResolved = loadedNozzleMachine["printer_variant"]!.GetValue<string>() == "0.6" &&
                    loadedNozzleProcess["name"]!.GetValue<string>() == "0.30 Standard" &&
                    loadedNozzleProcess["layer_height"]!.GetValue<string>() == "0.3" &&
                    loadedNozzleFilament["name"]!.GetValue<string>() == "Generic PLA 0.6" &&
                    loadedNozzleFilament["filament_flow_ratio"]![0]!.GetValue<string>() == "1.01";
            };
            await new OrcaSlicerService(nozzleRunner).SliceAsync(executable, input,
                Path.Combine(root, "nozzle-0.6", "out.gcode"), nozzleProfile);
            check(nozzleProfile.Id.EndsWith("nozzle-0.6mm", StringComparison.Ordinal) &&
                nozzleProfilesResolved,
                "Orca seleciona processo e filamento padrao declarados pelo perfil de maquina do bico");
            var validNozzleMachine = await File.ReadAllTextAsync(nozzleMachine);
            await File.WriteAllTextAsync(nozzleMachine, validNozzleMachine.Replace("[\"0.6\"]", "[\"0.4\"]", StringComparison.Ordinal));
            await RejectAsync("diametro do bico divergente no preset", nozzleProfile);
            await File.WriteAllTextAsync(nozzleMachine, validNozzleMachine);
            await File.WriteAllTextAsync(nozzleMachine, validNozzleMachine.Replace("Generic PLA 0.6", "Missing PLA 0.6", StringComparison.Ordinal));
            await RejectAsync("default de filamento realmente ausente", nozzleProfile);
            await File.WriteAllTextAsync(nozzleMachine, validNozzleMachine);

            var validManifest = await File.ReadAllTextAsync(manifestPath);
            var oversizedManifest = JsonNode.Parse(validManifest)!.AsObject();
            oversizedManifest["filament_list"] = new JsonArray(Enumerable.Range(0, 4097)
                .Select(_ => (JsonNode?)new JsonObject { ["name"] = "irrelevant", ["sub_path"] = "filament/child.json" }).ToArray());
            await File.WriteAllTextAsync(manifestPath, oversizedManifest.ToJsonString());
            await RejectAsync("lista acima do limite de presets");
            await File.WriteAllTextAsync(manifestPath, new string(' ', 2 * 1024 * 1024 + 1));
            await RejectAsync("indice acima do limite de leitura");
            foreach (var unsafePath in new[] { "filament/../outside.json", "process/child.json", "filament-other/child.json", "filament/child.json:stream.json" })
            {
                var manifest = JsonNode.Parse(validManifest)!.AsObject();
                manifest["filament_list"]![0]!["sub_path"] = unsafePath;
                await File.WriteAllTextAsync(manifestPath, manifest.ToJsonString());
                await RejectAsync("caminho inseguro no indice " + unsafePath);
            }
            await File.WriteAllTextAsync(manifestPath, validManifest);
            var originalFilament = await File.ReadAllTextAsync(filament);
            await File.WriteAllTextAsync(filament, originalFilament.Replace("Child filament", "Different filament", StringComparison.Ordinal));
            await RejectAsync("nome do preset diferente do indice");
            await File.WriteAllTextAsync(filament, originalFilament.Replace("\"filament\"", "\"process\"", StringComparison.Ordinal));
            await RejectAsync("categoria do preset diferente do indice");
            await File.WriteAllTextAsync(filament, originalFilament);
            var unindexed = Path.Combine(bundle, "filament", "unindexed.json");
            await File.WriteAllTextAsync(unindexed, "{malformed and unindexed");
            var indexedRunner = new InspectingRunner();
            await new OrcaSlicerService(indexedRunner).SliceAsync(executable, input,
                Path.Combine(root, "index-only", "out.gcode"), profile);
            check(indexedRunner.Calls == 1, "Orca ignora JSON nao listado no indice oficial");
            File.Delete(unindexed);

            var linkedDirectory = Path.Combine(bundle, "filament", "redirect");
            var externalDirectory = Path.Combine(root, "external-filaments");
            Directory.CreateDirectory(externalDirectory);
            await File.WriteAllTextAsync(Path.Combine(externalDirectory, "child.json"), originalFilament);
            var linkInfo = new ProcessStartInfo("cmd.exe", $"/d /c mklink /J \"{linkedDirectory}\" \"{externalDirectory}\"") { UseShellExecute = false, CreateNoWindow = true,
                RedirectStandardOutput = true, RedirectStandardError = true };
            using (var linkProcess = Process.Start(linkInfo)!)
            {
                await linkProcess.WaitForExitAsync();
                if (linkProcess.ExitCode != 0) throw new InvalidOperationException("Fixture nao conseguiu criar junction local: " + await linkProcess.StandardError.ReadToEndAsync());
            }
            try
            {
                var manifest = JsonNode.Parse(validManifest)!.AsObject();
                var entry = manifest["filament_list"]!.AsArray().Single(item => item!["name"]!.GetValue<string>() == "Child filament")!;
                entry["sub_path"] = "filament/redirect/child.json";
                await File.WriteAllTextAsync(manifestPath, manifest.ToJsonString());
                await RejectAsync("junction intermediaria no indice");
                await File.WriteAllTextAsync(manifestPath, validManifest);
                await RejectAsync("preset selecionado atraves de junction", profile with { FilamentPaths = [Path.Combine(linkedDirectory, "child.json")] });
            }
            finally
            {
                Directory.Delete(linkedDirectory);
                await File.WriteAllTextAsync(manifestPath, validManifest);
            }

            foreach (var failure in new[] { "process", "cancel" })
            {
                using var cancellation = new CancellationTokenSource();
                var failingRunner = new InspectingRunner
                {
                    Inspect = _ =>
                    {
                        if (failure == "cancel")
                        {
                            cancellation.Cancel();
                            throw new OperationCanceledException(cancellation.Token);
                        }
                        throw new InvalidOperationException("simulated runner failure");
                    }
                };
                Exception? error = null;
                try
                {
                    await new OrcaSlicerService(failingRunner).SliceAsync(executable, input,
                        Path.Combine(root, failure, "out.gcode"), profile, cancellationToken: cancellation.Token);
                }
                catch (Exception caught) when (caught is InvalidOperationException or OperationCanceledException) { error = caught; }
                check(error is not null && failingRunner.LoadedPaths.Length == 3 &&
                    failingRunner.LoadedPaths.All(path => !File.Exists(path)) &&
                    !Directory.Exists(Path.GetDirectoryName(failingRunner.LoadedPaths[0])),
                    $"Orca limpa presets temporarios apos {failure}");
            }

            var concurrentPaths = new List<string[]>();
            var concurrentRunner = new InspectingRunner { Inspect = paths => { lock (concurrentPaths) concurrentPaths.Add(paths); } };
            await Task.WhenAll(Enumerable.Range(0, 2).Select(index =>
                new OrcaSlicerService(concurrentRunner).SliceAsync(executable, input,
                    Path.Combine(root, "concurrent-" + index, "out.gcode"), profile)));
            check(concurrentPaths.Count == 2 &&
                Path.GetDirectoryName(concurrentPaths[0][0]) != Path.GetDirectoryName(concurrentPaths[1][0]) &&
                concurrentPaths.SelectMany(paths => paths).All(path => !File.Exists(path)),
                "Orca isola e limpa presets de execucoes concorrentes");

            var embeddedRunner = new InspectingRunner();
            await new OrcaSlicerService(embeddedRunner).SliceAsync(executable, input,
                Path.Combine(root, "embedded", "out.gcode"), profile with
                { SettingsPaths = [Path.Combine(root, "missing.json")], FilamentPaths = [], Sha256 = "not-read" },
                useEmbeddedProjectSettings: true);
            check(embeddedRunner.LoadedPaths.Length == 0,
                "Orca embedded nao le nem resolve presets externos");

            async Task RejectAsync(string reason, OrcaProfile? supplied = null)
            {
                var rejectedRunner = new InspectingRunner();
                var rejected = false;
                try
                {
                    await new OrcaSlicerService(rejectedRunner).SliceAsync(executable, input,
                        Path.Combine(root, "rejected", "out.gcode"), supplied ?? profile);
                }
                catch (InvalidDataException) { rejected = true; }
                check(rejected && rejectedRunner.Calls == 0, "Orca rejeita " + reason + " antes de executar");
            }

            await File.WriteAllTextAsync(machine, childMachine.Replace("Shared base", "Missing base"));
            await RejectAsync("pai de preset ausente");
            await File.WriteAllTextAsync(machine, childMachine.Replace("Shared base", "Child machine"));
            await RejectAsync("ciclo de heranca");
            await File.WriteAllTextAsync(machine, childMachine);
            Directory.CreateDirectory(Path.Combine(bundle, "machine", "vendor"));
            var duplicate = Path.Combine(bundle, "machine", "vendor", "duplicate.json");
            await File.WriteAllTextAsync(duplicate, childMachine);
            await WriteManifestAsync();
            await RejectAsync("nomes duplicados na mesma categoria");
            File.Delete(duplicate);
            await WriteManifestAsync();

            var outside = Path.Combine(root, "outside.json");
            await File.WriteAllTextAsync(outside, childMachine);
            await RejectAsync("preset fora do bundle", profile with { SettingsPaths = [outside, process] });
            await File.WriteAllTextAsync(machine, "{broken-json");
            await RejectAsync("JSON malformado");
            await File.WriteAllTextAsync(machine, "{\"type\":\"machine\",\"name\":\"one\",\"name\":\"two\"}");
            await RejectAsync("propriedade JSON duplicada");
            await File.WriteAllTextAsync(machine, new string(' ', 256 * 1024 + 1));
            await RejectAsync("arquivo de preset maior que o limite");
            await File.WriteAllTextAsync(machine, childMachine.Replace("Shared base", "Deep 0"));
            for (var index = 0; index < 33; index++)
                await File.WriteAllTextAsync(Path.Combine(bundle, "machine", $"deep-{index}.json"),
                    JsonSerializer.Serialize(new { type = "machine", name = $"Deep {index}", inherits = $"Deep {index + 1}" }));
            await File.WriteAllTextAsync(Path.Combine(bundle, "machine", "deep-33.json"),
                """{"type":"machine","name":"Deep 33"}""");
            await WriteManifestAsync();
            await RejectAsync("heranca profunda demais");
        }
        finally { Directory.Delete(root, recursive: true); }
    }

    public static async Task RunLiveAsync(Action<bool, string> check, string executable)
    {
        var root = Directory.CreateTempSubdirectory("fila-orca-inheritance-live-").FullName;
        Console.WriteLine("Orca inheritance live evidence: " + root);
        var input = Path.Combine(root, "geometry.3mf");
        using (var archive = ZipFile.Open(input, ZipArchiveMode.Create))
        {
            foreach (var (name, text) in new[]
            {
                ("[Content_Types].xml", """
                    <?xml version="1.0" encoding="UTF-8"?>
                    <Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="model" ContentType="application/vnd.ms-package.3dmanufacturing-3dmodel+xml"/></Types>
                    """),
                ("_rels/.rels", """
                    <?xml version="1.0" encoding="UTF-8"?>
                    <Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Target="/3D/3dmodel.model" Id="rel0" Type="http://schemas.microsoft.com/3dmanufacturing/2013/01/3dmodel"/></Relationships>
                    """),
                ("3D/3dmodel.model", """
                    <?xml version="1.0" encoding="UTF-8"?>
                    <model unit="millimeter" xml:lang="en-US" xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02"><resources><object id="1" type="model"><mesh><vertices><vertex x="0" y="0" z="0"/><vertex x="20" y="0" z="0"/><vertex x="0" y="20" z="0"/><vertex x="0" y="0" z="20"/></vertices><triangles><triangle v1="0" v2="2" v3="1"/><triangle v1="0" v2="1" v3="3"/><triangle v1="0" v2="3" v3="2"/><triangle v1="1" v2="2" v3="3"/></triangles></mesh></object></resources><build><item objectid="1"/></build></model>
                    """)
            })
            {
                using var writer = new StreamWriter(archive.CreateEntry(name).Open());
                writer.Write(text);
            }
        }
        foreach (var (model, nozzle) in new[] { "A1 mini", "A1", "P1S", "P1P", "X1 Carbon" }
            .SelectMany(model => new[] { "0.2", "0.4", "0.6", "0.8" }.Select(nozzle => (model, nozzle))))
        {
            var evidence = Path.Combine(root, model.Replace(' ', '-') + "-nozzle-" + nozzle);
            Directory.CreateDirectory(evidence);
            var runner = new LiveRunner(evidence);
            var profile = OrcaSlicerService.ResolveOfficialProfile("Bambu Lab", model, executable, nozzle: nozzle);
            var artifact = await new OrcaSlicerService(runner).SliceAsync(executable, input,
                Path.Combine(evidence, "output.gcode.3mf"), profile, timeout: TimeSpan.FromMinutes(2), exportGcode3mf: true);
            using var archive = ZipFile.OpenRead(artifact.OutputPath);
            using var reader = new StreamReader(archive.GetEntry("Metadata/plate_1.gcode")!.Open());
            var gcode = await reader.ReadToEndAsync();
            string Config(string key) => gcode.Split('\n').FirstOrDefault(line => line.StartsWith("; " + key + " = ", StringComparison.Ordinal))?.Trim() ?? string.Empty;
            var size = model == "A1 mini" ? 180 : 256;
            using var machinePreset = JsonDocument.Parse(await File.ReadAllTextAsync(Path.Combine(evidence, "preset-0.json")));
            using var processPreset = JsonDocument.Parse(await File.ReadAllTextAsync(Path.Combine(evidence, "preset-1.json")));
            using var filamentPreset = JsonDocument.Parse(await File.ReadAllTextAsync(Path.Combine(evidence, "preset-2.json")));
            var machineName = machinePreset.RootElement.GetProperty("name").GetString()!;
            var processName = processPreset.RootElement.GetProperty("name").GetString()!;
            var filamentName = filamentPreset.RootElement.GetProperty("name").GetString()!;
            var layerHeight = processPreset.RootElement.GetProperty("layer_height").GetString()!;
            if (model == "P1P")
            {
                var expectedFilament = nozzle == "0.2" ? "Bambu PLA Basic @BBL P1P 0.2 nozzle" : "Bambu PLA Basic @BBL P1P";
                check(filamentName == expectedFilament && filamentPreset.RootElement.GetProperty("compatible_printers")
                    .EnumerateArray().Any(printer => printer.GetString() == machineName),
                    $"Orca real P1P nozzle {nozzle} usa filamento oficial indexado explicitamente compativel");
            }
            var expected = new Dictionary<string, string>
            {
                ["nozzle_diameter"] = nozzle, ["printer_variant"] = nozzle, ["layer_height"] = layerHeight,
                ["printable_area"] = $"0x0,{size}x0,{size}x{size},0x{size}",
                ["printer_settings_id"] = machineName,
                ["print_settings_id"] = processName,
                ["filament_settings_id"] = "\"" + filamentName + "\""
            };
            foreach (var (key, value) in expected)
                check(Config(key) == "; " + key + " = " + value, $"Orca real {model} nozzle {nozzle} confirma {key}={value}");
            check(runner.LoadedPaths.All(path => !File.Exists(path)) && artifact.Profile == profile,
                $"Orca real {model} nozzle {nozzle} limpa presets temporarios e preserva o perfil original");
            await File.WriteAllTextAsync(Path.Combine(evidence, "verified-config.txt"), string.Join('\n', expected.Keys.Select(Config)));
        }
    }

    private sealed class LiveRunner(string evidence) : IExternalProcessRunner
    {
        public string[] LoadedPaths { get; private set; } = [];
        public int Calls { get; private set; }
        public async Task<OrcaProcessResult> RunAsync(ProcessStartInfo info, TimeSpan timeout, CancellationToken cancellationToken = default)
        {
            Calls++;
            var arguments = info.ArgumentList.ToArray();
            LoadedPaths = new[] { "--load-settings", "--load-filaments" }
                .Select(option => Array.IndexOf(arguments, option)).Where(index => index >= 0)
                .SelectMany(index => arguments[index + 1].Split(';')).ToArray();
            foreach (var path in LoadedPaths) File.Copy(path, Path.Combine(evidence, Path.GetFileName(path)));
            await File.WriteAllTextAsync(Path.Combine(evidence, "command.json"),
                JsonSerializer.Serialize(new { info.FileName, Arguments = arguments }), cancellationToken);
            var result = await new ExternalProcessRunner().RunAsync(info, timeout, cancellationToken);
            await File.WriteAllTextAsync(Path.Combine(evidence, "stdout.txt"), result.Stdout, cancellationToken);
            await File.WriteAllTextAsync(Path.Combine(evidence, "stderr.txt"), result.Stderr, cancellationToken);
            return result;
        }
    }

    private sealed class InspectingRunner : IExternalProcessRunner
    {
        public Action<string[]>? Inspect { get; set; }
        public string[] LoadedPaths { get; private set; } = [];
        public int Calls { get; private set; }
        public async Task<OrcaProcessResult> RunAsync(ProcessStartInfo info, TimeSpan timeout, CancellationToken cancellationToken = default)
        {
            Calls++;
            var arguments = info.ArgumentList.ToArray();
            string? Option(string option)
            {
                var index = Array.IndexOf(arguments, option);
                return index >= 0 ? arguments[index + 1] : null;
            }
            var loadedPaths = new[] { Option("--load-settings"), Option("--load-filaments") }
                .Where(value => value is not null).SelectMany(value => value!.Split(';')).ToArray();
            LoadedPaths = loadedPaths;
            Inspect?.Invoke(loadedPaths);
            await Task.Yield();
            cancellationToken.ThrowIfCancellationRequested();
            var outputDirectory = Option("--outputdir")!;
            Directory.CreateDirectory(outputDirectory);
            await File.WriteAllTextAsync(Path.Combine(outputDirectory, "out.gcode"),
                "; generated by OrcaSlicer 2.4.2\nG1 X1 Y1\n", cancellationToken);
            return new OrcaProcessResult(0, "fixture", "");
        }
    }
}
