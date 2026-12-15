using System.Diagnostics;
using System.Globalization;
using System.IO.Compression;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;
using Microsoft.Win32;

namespace FilaAgent.Runtime;

public sealed record OrcaProfile(string Id, string Version, IReadOnlyList<string> SettingsPaths, IReadOnlyList<string> FilamentPaths, string Sha256 = "");
public sealed record OrcaProcessResult(int ExitCode, string Stdout, string Stderr);
public sealed record OrcaSliceArtifact(string Format, string OutputPath, string Sha256, long SizeBytes, OrcaProfile Profile, string Stdout, string Stderr, int PlateIndex = 1);
public sealed record OrcaSliceModelResult(OrcaModelAnalysis Analysis, OrcaProfile Profile, OrcaSliceArtifact Artifact, OrcaGcodeMetrics Metrics);

public interface IExternalProcessRunner
{
    Task<OrcaProcessResult> RunAsync(ProcessStartInfo startInfo, TimeSpan timeout, CancellationToken cancellationToken = default);
}

public sealed class ExternalProcessRunner : IExternalProcessRunner
{
    public async Task<OrcaProcessResult> RunAsync(ProcessStartInfo startInfo, TimeSpan timeout, CancellationToken cancellationToken = default)
    {
        using var process = new Process { StartInfo = startInfo, EnableRaisingEvents = true };
        if (!process.Start()) throw new InvalidOperationException("Nao foi possivel iniciar o OrcaSlicer.");
        var stdoutTask = process.StandardOutput.ReadToEndAsync(cancellationToken);
        var stderrTask = process.StandardError.ReadToEndAsync(cancellationToken);
        using var timeoutSource = CancellationTokenSource.CreateLinkedTokenSource(cancellationToken);
        timeoutSource.CancelAfter(timeout);
        try
        {
            await process.WaitForExitAsync(timeoutSource.Token);
        }
        catch (OperationCanceledException)
        {
            try { process.Kill(entireProcessTree: true); } catch (InvalidOperationException) { }
            await process.WaitForExitAsync(CancellationToken.None);
            if (cancellationToken.IsCancellationRequested) throw;
            throw new TimeoutException($"OrcaSlicer excedeu o timeout de {timeout.TotalMilliseconds:0} ms.");
        }
        return new OrcaProcessResult(process.ExitCode, await stdoutTask, await stderrTask);
    }
}

public sealed class OrcaSlicerService(IExternalProcessRunner? processRunner = null)
{
    private const string StorePackageFamily = "OrcaSlicer.OrcaSlicer_";
    private const string KnownStorePackageVersion = "2.4.3.0";
    private const string StorePackageSuffix = "_x64__3qd7h69xpne0g";
    private const string StorePackageFamilyName = "OrcaSlicer.OrcaSlicer_3qd7h69xpne0g";
    private const string StoreEngineVersion = "2.4.2";
    private readonly IExternalProcessRunner _processRunner = processRunner ?? new ExternalProcessRunner();
    private static readonly IReadOnlyDictionary<string, (string Id, string Machine, string Process, string Filament)> Profiles =
        new Dictionary<string, (string, string, string, string)>(StringComparer.OrdinalIgnoreCase)
        {
            ["bambu lab p1s"] = ("bambu-p1s-pla-basic", "Bambu Lab P1S", "0.20mm Standard @BBL X1C.json", "Bambu PLA Basic @BBL X1C.json"),
            ["bambu lab p1p"] = ("bambu-p1p-pla-basic", "Bambu Lab P1P", "0.20mm Standard @BBL P1P.json", "Bambu PLA Basic @BBL X1C.json"),
            ["bambu lab x1 carbon"] = ("bambu-x1-carbon-pla-basic", "Bambu Lab X1 Carbon", "0.20mm Standard @BBL X1C.json", "Bambu PLA Basic @BBL X1C.json"),
            ["bambu lab a1"] = ("bambu-a1-pla-basic", "Bambu Lab A1", "0.20mm Standard @BBL A1.json", "Bambu PLA Basic @BBL A1.json"),
            ["bambu lab a1 mini"] = ("bambu-a1-mini-pla-basic", "Bambu Lab A1 mini", "0.20mm Standard @BBL A1M.json", "Bambu PLA Basic @BBL A1M.json")
        };

    public static string ResolveConfiguredExecutable(IReadOnlyDictionary<string, string?> environment, string? programFiles = null, string? applicationBaseDirectory = null)
    {
        var configured = FirstNonBlank(environment.GetValueOrDefault("FILA_AGENT_ORCA_SLICER_PATH"), environment.GetValueOrDefault("PRINTFLOW_ORCA_SLICER_PATH"));
        if (configured.Length > 0 && !IsStorePackageExecutable(configured)) return Path.GetFullPath(configured);
        var bundledExecutable = ResolveBundledExecutable(applicationBaseDirectory);
        if (bundledExecutable.Length > 0) return bundledExecutable;
        var installedVersion = ReadRegisteredStoreEngineVersion();
        var installRoot = Path.Combine(programFiles ?? Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles), "OrcaSlicer");
        var registeredExecutable = ResolveRegisteredDesktopExecutable(installRoot, installedVersion);
        if (registeredExecutable.Length > 0) return registeredExecutable;
        return string.Empty;
    }

    public static string ResolveBundledExecutable(string? applicationBaseDirectory = null)
    {
        var baseDirectory = applicationBaseDirectory ?? AppContext.BaseDirectory;
        var executable = Path.GetFullPath(Path.Combine(baseDirectory, "..", "dependencies", "OrcaSlicer", "orca-slicer.exe"));
        return File.Exists(executable) ? executable : string.Empty;
    }

    private static bool IsStorePackageExecutable(string path) =>
        path.Contains($"{Path.DirectorySeparatorChar}WindowsApps{Path.DirectorySeparatorChar}", StringComparison.OrdinalIgnoreCase) ||
        path.Contains($"{Path.AltDirectorySeparatorChar}WindowsApps{Path.AltDirectorySeparatorChar}", StringComparison.OrdinalIgnoreCase);

    public static string? FindUnvalidatedStorePackageVersion(string? programFiles = null)
    {
        if (programFiles is null)
            return FindUnvalidatedStorePackageVersion(GetStorePackageFullNames());

        var windowsApps = Path.Combine(programFiles ?? Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles), "WindowsApps");
        if (!Directory.Exists(windowsApps)) return null;

        Version? newestVersion = null;
        try
        {
            foreach (var directory in Directory.EnumerateDirectories(windowsApps))
            {
                var name = Path.GetFileName(directory);
                if (!name.StartsWith(StorePackageFamily, StringComparison.OrdinalIgnoreCase) ||
                    !name.EndsWith(StorePackageSuffix, StringComparison.OrdinalIgnoreCase)) continue;

                var versionText = name[StorePackageFamily.Length..^StorePackageSuffix.Length];
                if (!Version.TryParse(versionText, out var version) ||
                    string.Equals(version.ToString(), KnownStorePackageVersion, StringComparison.Ordinal) ||
                    !File.Exists(Path.Combine(directory, "orca-slicer.exe"))) continue;
                if (newestVersion is null || version > newestVersion) newestVersion = version;
            }
        }
        catch (UnauthorizedAccessException) { }
        catch (IOException) { }
        catch (System.Security.SecurityException) { }

        return newestVersion?.ToString();
    }

    public static string? FindUnvalidatedStorePackageVersion(IEnumerable<string> packageFullNames)
    {
        ArgumentNullException.ThrowIfNull(packageFullNames);
        Version? newestVersion = null;
        foreach (var packageFullName in packageFullNames)
        {
            if (!TryParseStorePackageFullName(packageFullName, out var version) ||
                string.Equals(version.ToString(), KnownStorePackageVersion, StringComparison.Ordinal)) continue;
            if (newestVersion is null || version > newestVersion) newestVersion = version;
        }
        return newestVersion?.ToString();
    }

    private static IReadOnlyList<string> GetStorePackageFullNames()
    {
        if (!OperatingSystem.IsWindows()) return [];
        try
        {
            uint count = 0;
            uint bufferLength = 0;
            var result = GetPackagesByPackageFamily(StorePackageFamilyName, ref count, IntPtr.Zero, ref bufferLength, IntPtr.Zero);
            if (count == 0) return [];
            if (result != ErrorInsufficientBuffer || bufferLength == 0) return [];

            var namesSize = checked((int)count * IntPtr.Size);
            var bufferSize = checked((int)bufferLength * sizeof(char));
            var names = Marshal.AllocHGlobal(namesSize);
            var buffer = Marshal.AllocHGlobal(bufferSize);
            try
            {
                result = GetPackagesByPackageFamily(StorePackageFamilyName, ref count, names, ref bufferLength, buffer);
                if (result != ErrorSuccess) return [];

                var packageNames = new List<string>(checked((int)count));
                for (var index = 0; index < count; index++)
                {
                    var namePointer = Marshal.ReadIntPtr(names, checked((int)index * IntPtr.Size));
                    var packageName = Marshal.PtrToStringUni(namePointer);
                    if (!string.IsNullOrWhiteSpace(packageName)) packageNames.Add(packageName);
                }
                return packageNames;
            }
            finally
            {
                Marshal.FreeHGlobal(buffer);
                Marshal.FreeHGlobal(names);
            }
        }
        catch (DllNotFoundException) { return []; }
        catch (EntryPointNotFoundException) { return []; }
        catch (OverflowException) { return []; }
    }

    private static bool TryParseStorePackageFullName(string? packageFullName, out Version version)
    {
        version = new Version(0, 0);
        if (string.IsNullOrWhiteSpace(packageFullName) ||
            !packageFullName.StartsWith(StorePackageFamily, StringComparison.OrdinalIgnoreCase) ||
            !packageFullName.EndsWith(StorePackageSuffix, StringComparison.OrdinalIgnoreCase)) return false;
        var versionText = packageFullName[StorePackageFamily.Length..^StorePackageSuffix.Length];
        if (!Version.TryParse(versionText, out var parsedVersion) || parsedVersion is null) return false;
        version = parsedVersion;
        return true;
    }

    private const int ErrorSuccess = 0;
    private const int ErrorInsufficientBuffer = 122;

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, ExactSpelling = true)]
    private static extern int GetPackagesByPackageFamily(string packageFamilyName, ref uint count,
        IntPtr packageFullNames, ref uint bufferLength, IntPtr buffer);

    public static string ResolveRegisteredDesktopExecutable(string installRoot, string? installedVersion)
    {
        if (!string.Equals(installedVersion, StoreEngineVersion, StringComparison.Ordinal)) return string.Empty;
        var root = Path.GetFullPath(Required(installRoot, nameof(installRoot)));
        var executable = Path.Combine(root, "orca-slicer.exe");
        var mainLibrary = Path.Combine(root, "OrcaSlicer.dll");
        var profileDirectory = Path.Combine(root, "resources", "profiles", "BBL");
        return File.Exists(executable) && File.Exists(mainLibrary) && Directory.Exists(profileDirectory) ? executable : string.Empty;
    }

    private static string? ReadRegisteredStoreEngineVersion()
    {
        if (!OperatingSystem.IsWindows()) return null;
        var uninstallKeys = new[]
        {
            @"SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall",
            @"SOFTWARE\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall"
        };
        foreach (var registryRoot in new[] { Registry.LocalMachine, Registry.CurrentUser })
        {
            foreach (var uninstallPath in uninstallKeys)
            {
                using var uninstall = registryRoot.OpenSubKey(uninstallPath);
                if (uninstall is null) continue;
                foreach (var name in uninstall.GetSubKeyNames())
                {
                    using var application = uninstall.OpenSubKey(name);
                    if (!string.Equals(application?.GetValue("DisplayName") as string, "OrcaSlicer", StringComparison.OrdinalIgnoreCase) ||
                        !string.Equals(application?.GetValue("Publisher") as string, "SoftFever", StringComparison.OrdinalIgnoreCase)) continue;
                    var version = application?.GetValue("DisplayVersion") as string;
                    if (string.Equals(version, StoreEngineVersion, StringComparison.Ordinal)) return version;
                }
            }
        }
        return null;
    }

    public static OrcaProfile ResolveOfficialProfile(string manufacturer, string model, string executablePath, string version = "2.4.2", string nozzle = "0.4")
    {
        var key = NormalizePrinterKey(manufacturer, model);
        if (!Profiles.TryGetValue(key, out var preset)) throw new InvalidOperationException($"Perfil OrcaSlicer oficial nao cadastrado para: {key}.");
        if (!double.TryParse(nozzle, NumberStyles.AllowDecimalPoint, CultureInfo.InvariantCulture, out var nozzleValue) ||
            !double.IsFinite(nozzleValue) || nozzleValue <= 0 || nozzleValue > 2)
            throw new InvalidDataException("Diametro do bico Orca invalido.");
        nozzle = nozzleValue.ToString("0.###", CultureInfo.InvariantCulture);
        var resources = Path.Combine(Path.GetDirectoryName(Path.GetFullPath(executablePath))!, "resources", "profiles", "BBL");
        var variantSuffix = nozzle == "0.4" ? string.Empty : $"-nozzle-{nozzle}mm";
        return new OrcaProfile(preset.Id + variantSuffix, version,
            [Path.Combine(resources, "machine", $"{preset.Machine} {nozzle} nozzle.json"), Path.Combine(resources, "process", preset.Process)],
            [Path.Combine(resources, "filament", preset.Filament)]);
    }

    public static string NormalizePrinterKey(string manufacturer, string model)
    {
        var normalizedManufacturer = Regex.Replace((manufacturer ?? string.Empty).Trim().ToLowerInvariant(), "\\s+", " ");
        var normalizedModel = Regex.Replace((model ?? string.Empty).Trim().ToLowerInvariant(), "\\s+", " ");
        var manufacturerPrefix = $"{normalizedManufacturer} ";
        if (normalizedManufacturer.Length > 0 && normalizedModel.StartsWith(manufacturerPrefix, StringComparison.Ordinal))
            normalizedModel = normalizedModel[manufacturerPrefix.Length..];
        normalizedModel = Regex.Replace(normalizedModel, @"\ba1\s*-\s*mini\b", "a1 mini");
        return Regex.Replace($"{normalizedManufacturer} {normalizedModel}".Trim(), "\\s+", " ");
    }

    public static IReadOnlyList<string> BuildArguments(string inputPath, string outputPath, OrcaProfile profile, bool exportGcode3mf = false,
        bool useEmbeddedProjectSettings = false, OrcaPrintRecipe? recipe = null)
    {
        var input = Path.GetFullPath(Required(inputPath, nameof(inputPath)));
        var output = Path.GetFullPath(Required(outputPath, nameof(outputPath)));
        if (exportGcode3mf && !output.EndsWith(".gcode.3mf", StringComparison.OrdinalIgnoreCase))
            throw new InvalidDataException("O caminho de exportacao Bambu deve terminar em .gcode.3mf.");
        if (!useEmbeddedProjectSettings && profile.SettingsPaths.Count == 0) throw new InvalidOperationException("profile.settingsPaths e obrigatorio.");
        if (!useEmbeddedProjectSettings && recipe?.LayerHeightMm is { } layerHeight && (!double.IsFinite(layerHeight) || layerHeight <= 0))
            throw new InvalidDataException("Receita do produto contem layerHeightMm fora do intervalo suportado pelo slicing.");
        if (!useEmbeddedProjectSettings && recipe?.InfillPercent is { } infill && (!double.IsFinite(infill) || infill < 0 || infill > 100))
            throw new InvalidDataException("Receita do produto contem infillPercent fora do intervalo 0-100.");
        if (!useEmbeddedProjectSettings && recipe?.ScalePercent is { } scale && (!double.IsFinite(scale) || Math.Abs(scale - 100) > 0.0001))
            throw new InvalidDataException("Fatiamento bloqueado: escala diferente de 100% requer validacao do volume apos a transformacao.");
        if (recipe?.PlateIndex is < 1) throw new InvalidDataException("plateIndex deve ser um inteiro a partir de 1.");
        var args = new List<string> { input, "--slice", (recipe?.PlateIndex ?? 0).ToString(CultureInfo.InvariantCulture) };
        if (!useEmbeddedProjectSettings)
        {
            args.Add("--load-settings");
            args.Add(string.Join(';', profile.SettingsPaths.Select(Path.GetFullPath)));
            if (profile.FilamentPaths.Count > 0)
            {
                args.Add("--load-filaments");
                args.Add(string.Join(';', profile.FilamentPaths.Select(Path.GetFullPath)));
            }
        }
        if (!useEmbeddedProjectSettings && recipe is not null)
        {
            if (recipe.LayerHeightMm is { } recipeLayerHeight)
            {
                args.Add("--layer-height");
                args.Add(recipeLayerHeight.ToString("R", CultureInfo.InvariantCulture));
            }
            if (recipe.InfillPercent is { } recipeInfill)
            {
                args.Add("--sparse-infill-density");
                args.Add(recipeInfill.ToString("R", CultureInfo.InvariantCulture));
            }
            if (recipe.Support is { } support)
                args.Add($"--enable-support={(support ? "1" : "0")}");
            AddTemperatureArguments(args, recipe.NozzleTemperature, 1500, "nozzleTemperature", ["nozzle-temperature"]);
            // The single recipe temperature applies to both phases and all supported plate types.
            // SuperTack has the narrowest Orca config domain (0-120); these are not hardware limits.
            AddTemperatureArguments(args, recipe.BedTemperature, 120, "bedTemperature",
                ["cool-plate-temp", "textured-cool-plate-temp", "eng-plate-temp", "hot-plate-temp", "textured-plate-temp", "supertack-plate-temp"]);
        }
        if (exportGcode3mf)
        {
            args.Add("--export-3mf");
            args.Add(Path.GetFileName(output));
            args.Add("--min-save");
        }
        args.Add("--outputdir");
        args.Add(Path.GetDirectoryName(output)!);
        return args;
    }

    private static void AddTemperatureArguments(List<string> args, double? value, int maximum, string parameter, string[] options)
    {
        if (value is not { } temperature) return;
        if (!double.IsFinite(temperature) || temperature < 0 || temperature > maximum || temperature != Math.Truncate(temperature))
            throw new InvalidDataException($"Receita do produto contem {parameter} fora do dominio inteiro 0-{maximum} do Orca.");
        var text = temperature.ToString("0", CultureInfo.InvariantCulture);
        foreach (var option in options)
        {
            args.Add($"--{option}");
            args.Add(text);
            args.Add($"--{option}-initial-layer");
            args.Add(text);
        }
    }

    public async Task<OrcaSliceArtifact> SliceAsync(string executablePath, string inputPath, string outputPath, OrcaProfile profile,
        TimeSpan? timeout = null, CancellationToken cancellationToken = default, bool exportGcode3mf = false,
        bool useEmbeddedProjectSettings = false, OrcaPrintRecipe? recipe = null)
    {
        var executable = Path.GetFullPath(Required(executablePath, nameof(executablePath)));
        var input = Path.GetFullPath(Required(inputPath, nameof(inputPath)));
        var output = Path.GetFullPath(Required(outputPath, nameof(outputPath)));
        if (!File.Exists(executable)) throw new FileNotFoundException("Executavel OrcaSlicer nao encontrado.", executable);
        if (!File.Exists(input)) throw new FileNotFoundException("Modelo de entrada nao encontrado.", input);
        if (!useEmbeddedProjectSettings)
        {
            ResolvedPresetFiles.ValidateSelectedPaths(executable, profile);
            foreach (var settings in profile.SettingsPaths) if (!File.Exists(settings)) throw new FileNotFoundException("Arquivo de perfil OrcaSlicer ausente.", settings);
            foreach (var filament in profile.FilamentPaths) if (!File.Exists(filament)) throw new FileNotFoundException("Arquivo de filamento OrcaSlicer ausente.", filament);
            if (profile.Sha256.Length > 0)
            {
                var actualProfileHash = await HashFileAsync(profile.SettingsPaths[0], cancellationToken);
                if (!actualProfileHash.Hash.Equals(profile.Sha256, StringComparison.OrdinalIgnoreCase))
                    throw new InvalidDataException($"Hash do perfil OrcaSlicer divergente: {profile.Id}.");
            }
        }

        var outputDirectory = Path.GetDirectoryName(output)!;
        Directory.CreateDirectory(outputDirectory);
        var previousFiles = Directory.EnumerateFiles(outputDirectory).Select(Path.GetFileName).ToHashSet(StringComparer.OrdinalIgnoreCase);
        var previousOutput = await GetFileSnapshotAsync(output, cancellationToken);
        ResolvedPresetFiles? resolvedPresets = null;
        OrcaProcessResult result;
        try
        {
            if (!useEmbeddedProjectSettings)
                resolvedPresets = await ResolvedPresetFiles.CreateAsync(executable, profile, cancellationToken);
            var args = BuildArguments(input, output, resolvedPresets?.Profile ?? profile, exportGcode3mf, useEmbeddedProjectSettings, recipe);
            var startInfo = new ProcessStartInfo(executable)
            {
                UseShellExecute = false,
                CreateNoWindow = true,
                WindowStyle = ProcessWindowStyle.Hidden,
                RedirectStandardOutput = true,
                RedirectStandardError = true
            };
            foreach (var argument in args) startInfo.ArgumentList.Add(argument);
            result = await _processRunner.RunAsync(startInfo, timeout ?? TimeSpan.FromMinutes(15), cancellationToken);
        }
        finally { resolvedPresets?.Dispose(); }
        if (result.ExitCode != 0)
        {
            var diagnostic = (string.IsNullOrWhiteSpace(result.Stderr) ? result.Stdout : result.Stderr).Trim();
            if (diagnostic.Length > 2000) diagnostic = diagnostic[^2000..];
            throw new InvalidOperationException($"OrcaSlicer terminou com codigo {result.ExitCode}. {diagnostic}".Trim());
        }

        var outputSnapshot = await GetFileSnapshotAsync(output, cancellationToken);
        var outputIsNew = outputSnapshot is not null && (previousOutput is null || outputSnapshot.Value.ModifiedUtc > previousOutput.Value.ModifiedUtc || outputSnapshot.Value.SizeBytes != previousOutput.Value.SizeBytes);
        if (!exportGcode3mf && Directory.EnumerateFiles(outputDirectory)
                .Count(path => (!previousFiles.Contains(Path.GetFileName(path)) || path.Equals(output, StringComparison.OrdinalIgnoreCase) && outputIsNew) &&
                    Path.GetExtension(path).Equals(".gcode", StringComparison.OrdinalIgnoreCase)) > 1)
            throw new InvalidDataException("OrcaSlicer gerou múltiplas placas em G-code; escolha uma placa para preparar uma unica impressao.");
        if (!outputIsNew)
        {
            var generated = Directory.EnumerateFiles(outputDirectory)
                .Where(path => !previousFiles.Contains(Path.GetFileName(path)) && Path.GetExtension(path).Equals(".gcode", StringComparison.OrdinalIgnoreCase))
                .ToArray();
            if (generated.Length == 1 && previousOutput is null && !generated[0].Equals(output, StringComparison.OrdinalIgnoreCase))
            {
                File.Move(generated[0], output);
                outputSnapshot = await GetFileSnapshotAsync(output, cancellationToken);
            }
        }
        if (outputSnapshot is null || outputSnapshot.Value.SizeBytes == 0) throw new InvalidDataException("OrcaSlicer terminou sem gerar um G-code valido.");
        var resolvedPlateIndex = await ValidateGeneratedEngineVersionAsync(output, profile.Version, recipe?.PlateIndex, cancellationToken);
        var hash = await HashFileAsync(output, cancellationToken);
        return new OrcaSliceArtifact("gcode", output, hash.Hash, hash.SizeBytes, profile, result.Stdout, result.Stderr, resolvedPlateIndex);
    }

    // Orca's CLI loads individual JSON files without resolving their system-preset inheritance.
    // Keep source presets/identities intact and flatten only the files handed to this execution.
    private sealed class ResolvedPresetFiles(string directory, OrcaProfile profile) : IDisposable
    {
        private const int MaxPresetBytes = 256 * 1024;
        // Orca 2.4.2 BBL indexes 2197 filament presets, including vendor subdirectories.
        private const int MaxCategoryFiles = 4096;
        private const int MaxManifestBytes = 2 * 1024 * 1024;
        private const long MaxTotalBytes = 16 * 1024 * 1024;
        private const int MaxInheritanceDepth = 32;
        public OrcaProfile Profile { get; } = profile;

        private static string BundleRoot(string executable) =>
            Path.Combine(Path.GetDirectoryName(executable)!, "resources", "profiles", "BBL");

        private static string CategoryFor(string root, string path, bool filament)
        {
            var fullPath = Path.GetFullPath(path);
            foreach (var category in filament ? new[] { "filament" } : new[] { "machine", "process" })
                if (fullPath.StartsWith(Path.GetFullPath(Path.Combine(root, category)) + Path.DirectorySeparatorChar,
                    StringComparison.OrdinalIgnoreCase)) return category;
            throw new InvalidDataException("Arquivo de preset Orca fora da categoria esperada.");
        }

        private static void ValidatePresetPath(string root, string path, string category)
        {
            var fullPath = Path.GetFullPath(path);
            var categoryDirectory = Path.GetFullPath(Path.Combine(root, category));
            if (!fullPath.StartsWith(categoryDirectory + Path.DirectorySeparatorChar, StringComparison.OrdinalIgnoreCase) ||
                !Path.GetExtension(fullPath).Equals(".json", StringComparison.OrdinalIgnoreCase))
                throw new InvalidDataException("Arquivo de preset Orca deve pertencer ao bundle do executavel.");
            RejectReparsePoint(categoryDirectory);
            var current = categoryDirectory;
            foreach (var segment in Path.GetRelativePath(categoryDirectory, fullPath).Split(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar))
            {
                current = Path.Combine(current, segment);
                RejectReparsePoint(current);
            }
        }

        private static void RejectReparsePoint(string path)
        {
            if ((File.GetAttributes(path) & FileAttributes.ReparsePoint) != 0)
                throw new InvalidDataException("Preset Orca nao pode usar links ou redirecionamentos de diretorio.");
        }

        public static void ValidateSelectedPaths(string executable, OrcaProfile profile)
        {
            var root = BundleRoot(executable);
            foreach (var path in profile.SettingsPaths.Concat(profile.FilamentPaths))
            {
                var fullPath = Path.GetFullPath(path);
                var category = CategoryFor(root, path, profile.FilamentPaths.Contains(path));
                var expectedDirectory = Path.Combine(root, category);
                foreach (var segment in new[] { Path.GetDirectoryName(executable)!, Path.Combine(root, "..", ".."),
                    Path.Combine(root, ".."), root, expectedDirectory }) RejectReparsePoint(Path.GetFullPath(segment));
                ValidatePresetPath(root, fullPath, category);
                if (new FileInfo(fullPath).Length > MaxPresetBytes)
                    throw new InvalidDataException("Arquivo de preset Orca excede o limite de leitura.");
            }
        }

        public static async Task<ResolvedPresetFiles> CreateAsync(string executable, OrcaProfile profile, CancellationToken cancellationToken)
        {
            var root = BundleRoot(executable);
            var categories = new Dictionary<string, Dictionary<string, (string Path, JsonObject Data)>>(StringComparer.Ordinal);
            long totalBytes = 0;
            var manifestPath = Path.GetFullPath(Path.Combine(root, "..", "BBL.json"));
            JsonObject? manifest = null;
            if (File.Exists(manifestPath))
            {
                RejectReparsePoint(manifestPath);
                var loaded = await ReadPresetAsync(manifestPath, cancellationToken, MaxManifestBytes);
                manifest = loaded.Data;
                totalBytes += loaded.Bytes;
            }
            foreach (var category in profile.SettingsPaths.Select(path => CategoryFor(root, path, false))
                .Concat(profile.FilamentPaths.Select(path => CategoryFor(root, path, true))).Distinct(StringComparer.Ordinal))
            {
                var byName = new Dictionary<string, (string, JsonObject)>(StringComparer.Ordinal);
                var count = 0;
                var selectedFiles = new List<(string Path, string? Name)>();
                if (manifest is not null)
                {
                    if (manifest[category + "_list"] is not JsonArray entries || entries.Count > MaxCategoryFiles)
                        throw new InvalidDataException("Indice Orca sem lista valida de presets da categoria.");
                    foreach (var entry in entries)
                    {
                        if (entry is not JsonObject item || item["name"]?.GetValueKind() != JsonValueKind.String ||
                            item["sub_path"]?.GetValueKind() != JsonValueKind.String)
                            throw new InvalidDataException("Entrada de preset invalida no indice Orca.");
                        var name = item["name"]!.GetValue<string>();
                        var subPath = item["sub_path"]!.GetValue<string>();
                        if (string.IsNullOrWhiteSpace(name) || name.Length > 512 || string.IsNullOrWhiteSpace(subPath) ||
                            Path.IsPathRooted(subPath) || subPath.Contains(':') ||
                            subPath.Split('/', '\\').Any(segment => segment is "" or "." or ".."))
                            throw new InvalidDataException("Nome ou caminho de preset invalido no indice Orca.");
                        var path = Path.GetFullPath(Path.Combine(root, subPath));
                        ValidatePresetPath(root, path, category);
                        selectedFiles.Add((path, name));
                    }
                }
                else
                {
                    // Preserve legacy top-level bundles; official bundles resolve only indexed files.
                    foreach (var path in Directory.EnumerateFiles(Path.Combine(root, category), "*.json", SearchOption.TopDirectoryOnly))
                    {
                        if (selectedFiles.Count >= MaxCategoryFiles)
                            throw new InvalidDataException("Bundle Orca excede o limite de presets por categoria.");
                        selectedFiles.Add((path, null));
                    }
                }
                foreach (var (path, indexedName) in selectedFiles)
                {
                    cancellationToken.ThrowIfCancellationRequested();
                    if (++count > MaxCategoryFiles) throw new InvalidDataException("Bundle Orca excede o limite de presets por categoria.");
                    ValidatePresetPath(root, path, category);
                    var (data, bytes) = await ReadPresetAsync(path, cancellationToken);
                    totalBytes += bytes;
                    if (totalBytes > MaxTotalBytes) throw new InvalidDataException("Bundle Orca excede o limite total de leitura.");
                    if (data["type"]?.GetValueKind() != JsonValueKind.String || data["type"]!.GetValue<string>() != category)
                    {
                        if (indexedName is not null) throw new InvalidDataException("Categoria do preset diverge do indice Orca.");
                        continue; // Legacy directories also contain machine-model and color metadata.
                    }
                    if (data["name"]?.GetValueKind() != JsonValueKind.String ||
                        string.IsNullOrWhiteSpace(data["name"]!.GetValue<string>()) || data["name"]!.GetValue<string>().Length > 512)
                        throw new InvalidDataException("Preset Orca sem nome valido.");
                    if (indexedName is not null && indexedName != data["name"]!.GetValue<string>())
                        throw new InvalidDataException("Nome do preset diverge do indice Orca.");
                    if (!byName.TryAdd(data["name"]!.GetValue<string>(), (Path.GetFullPath(path), data)))
                        throw new InvalidDataException("Bundle Orca possui nomes duplicados na mesma categoria.");
                }
                categories.Add(category, byName);
            }

            JsonObject Resolve(string name, Dictionary<string, (string Path, JsonObject Data)> presets, HashSet<string> stack)
            {
                if (stack.Count >= MaxInheritanceDepth) throw new InvalidDataException("Heranca de preset Orca excede a profundidade permitida.");
                if (!stack.Add(name)) throw new InvalidDataException("Ciclo na heranca de presets Orca.");
                if (!presets.TryGetValue(name, out var preset)) throw new InvalidDataException("Pai de preset Orca ausente na mesma categoria.");
                var resolved = new JsonObject();
                if (preset.Data["inherits"] is { } parent)
                {
                    if (parent.GetValueKind() != JsonValueKind.String) throw new InvalidDataException("Heranca de preset Orca deve ser textual.");
                    var parentName = parent.GetValue<string>();
                    if (!string.IsNullOrWhiteSpace(parentName)) resolved = Resolve(parentName, presets, stack);
                }
                foreach (var property in preset.Data) resolved[property.Key] = property.Value?.DeepClone();
                resolved.Remove("inherits");
                stack.Remove(name);
                return resolved;
            }

            if (profile.SettingsPaths.Count >= 2)
            {
                var machinePresets = categories[CategoryFor(root, profile.SettingsPaths[0], false)];
                var machine = machinePresets.SingleOrDefault(entry => entry.Value.Path.Equals(Path.GetFullPath(profile.SettingsPaths[0]), StringComparison.OrdinalIgnoreCase));
                if (machine.Key is null) throw new InvalidDataException("Arquivo selecionado nao e um preset Orca valido da categoria.");
                var resolvedMachine = Resolve(machine.Key, machinePresets, new HashSet<string>(StringComparer.Ordinal));
                var isNozzleVariant = profile.Id.Contains("-nozzle-", StringComparison.Ordinal);
                var machineFile = Path.GetFileName(profile.SettingsPaths[0]);
                var nozzleMatch = Regex.Match(machineFile, @" ([0-9]+(?:\.[0-9]+)?) nozzle\.json$", RegexOptions.IgnoreCase | RegexOptions.CultureInvariant);
                if (nozzleMatch.Success)
                {
                    var selectedNozzle = nozzleMatch.Groups[1].Value;
                    var variant = resolvedMachine["printer_variant"]?.GetValueKind() == JsonValueKind.String
                        ? resolvedMachine["printer_variant"]!.GetValue<string>() : string.Empty;
                    var diameters = resolvedMachine["nozzle_diameter"] as JsonArray;
                    var nozzleValues = diameters?.Select(value => value?.GetValueKind() == JsonValueKind.String ? value.GetValue<string>() : string.Empty).ToArray() ?? [];
                    if (!variant.Equals(selectedNozzle, StringComparison.Ordinal) || !nozzleValues.Contains(selectedNozzle, StringComparer.Ordinal))
                        throw new InvalidDataException("Variante e diametro declarados no preset de maquina Orca nao correspondem ao arquivo de bico selecionado.");
                }
                if (resolvedMachine["default_print_profile"]?.GetValueKind() == JsonValueKind.String &&
                    !string.IsNullOrWhiteSpace(resolvedMachine["default_print_profile"]!.GetValue<string>()))
                {
                    var processName = resolvedMachine["default_print_profile"]!.GetValue<string>();
                    if (!categories["process"].TryGetValue(processName, out var process))
                        throw new InvalidDataException($"Perfil de processo padrao '{processName}' declarado pela maquina ausente no bundle Orca.");
                    profile = profile with { SettingsPaths = [profile.SettingsPaths[0], process.Path] };
                }
                else if (isNozzleVariant)
                    throw new InvalidDataException("Perfil de maquina Orca para bico alternativo nao declara um processo padrao.");
                if (resolvedMachine["default_filament_profile"] is JsonArray defaultFilaments && defaultFilaments.Count > 0 &&
                    defaultFilaments[0]?.GetValueKind() == JsonValueKind.String &&
                    !string.IsNullOrWhiteSpace(defaultFilaments[0]!.GetValue<string>()))
                {
                    var filamentName = defaultFilaments[0]!.GetValue<string>();
                    if (!categories["filament"].TryGetValue(filamentName, out var filament))
                        throw new InvalidDataException($"Perfil de filamento padrao '{filamentName}' declarado pela maquina ausente no bundle Orca.");
                    profile = profile with { FilamentPaths = [filament.Path] };
                }
                else if (isNozzleVariant)
                    throw new InvalidDataException("Perfil de maquina Orca para bico alternativo nao declara um filamento padrao.");
            }
            var selectedOriginals = profile.SettingsPaths.Concat(profile.FilamentPaths).ToArray();
            var resolvedDocuments = selectedOriginals.Select((path, index) =>
            {
                var presets = categories[CategoryFor(root, path, index >= profile.SettingsPaths.Count)];
                var selected = presets.SingleOrDefault(entry => entry.Value.Path.Equals(Path.GetFullPath(path), StringComparison.OrdinalIgnoreCase));
                if (selected.Key is null) throw new InvalidDataException("Arquivo selecionado nao e um preset Orca valido da categoria.");
                return Resolve(selected.Key, presets, new HashSet<string>(StringComparer.Ordinal));
            }).ToArray();

            var temporary = Directory.CreateTempSubdirectory("fila-orca-resolved-presets-").FullName;
            try
            {
                var paths = new List<string>();
                for (var index = 0; index < resolvedDocuments.Length; index++)
                {
                    var path = Path.Combine(temporary, $"preset-{index}.json");
                    await File.WriteAllTextAsync(path, resolvedDocuments[index].ToJsonString(), cancellationToken);
                    paths.Add(path);
                }
                return new ResolvedPresetFiles(temporary, profile with
                { SettingsPaths = paths.Take(profile.SettingsPaths.Count).ToArray(), FilamentPaths = paths.Skip(profile.SettingsPaths.Count).ToArray() });
            }
            catch { Directory.Delete(temporary, recursive: true); throw; }
        }

        private static async Task<(JsonObject Data, int Bytes)> ReadPresetAsync(string path, CancellationToken cancellationToken, int maxBytes = MaxPresetBytes)
        {
            await using var stream = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.Read, 4096, FileOptions.Asynchronous);
            if (stream.Length <= 0 || stream.Length > maxBytes) throw new InvalidDataException("Arquivo de preset Orca vazio ou maior que o limite.");
            var bytes = new byte[checked((int)stream.Length + 1)];
            var count = 0;
            while (count < bytes.Length)
            {
                var read = await stream.ReadAsync(bytes.AsMemory(count), cancellationToken);
                if (read == 0) break;
                count += read;
            }
            if (count == bytes.Length) throw new InvalidDataException("Arquivo de preset Orca alterado durante a leitura.");
            var start = count >= 3 && bytes[0] == 0xef && bytes[1] == 0xbb && bytes[2] == 0xbf ? 3 : 0;
            try
            {
                using var document = JsonDocument.Parse(bytes.AsMemory(start, count - start), new JsonDocumentOptions { MaxDepth = 32 });
                if (document.RootElement.ValueKind != JsonValueKind.Object) throw new InvalidDataException("Preset Orca deve ser um objeto JSON.");
                var keys = new HashSet<string>(StringComparer.Ordinal);
                foreach (var property in document.RootElement.EnumerateObject())
                    if (!keys.Add(property.Name)) throw new InvalidDataException("Preset Orca possui propriedade JSON duplicada.");
                return (JsonNode.Parse(document.RootElement.GetRawText())!.AsObject(), count);
            }
            catch (JsonException error) { throw new InvalidDataException("Preset Orca possui JSON invalido.", error); }
        }

        public void Dispose() => Directory.Delete(directory, recursive: true);
    }

    private static readonly Regex GeneratedByVersion = new(@"^;\s*generated by OrcaSlicer\s+([0-9]+(?:\.[0-9]+){1,3})\b", RegexOptions.IgnoreCase | RegexOptions.CultureInvariant | RegexOptions.Compiled, TimeSpan.FromSeconds(2));

    private static async Task<int> ValidateGeneratedEngineVersionAsync(string outputPath, string expectedVersion, int? plateIndex,
        CancellationToken cancellationToken)
    {
        string? actualVersion;
        var resolvedPlateIndex = plateIndex ?? 1;
        if (Path.GetFileName(outputPath).EndsWith(".gcode.3mf", StringComparison.OrdinalIgnoreCase))
        {
            await using var packageStream = new FileStream(outputPath, FileMode.Open, FileAccess.Read, FileShare.Read, 64 * 1024, FileOptions.Asynchronous | FileOptions.SequentialScan);
            using var archive = new ZipArchive(packageStream, ZipArchiveMode.Read, leaveOpen: true);
            var selected = OrcaGcodeMetricsReader.ResolvePlateEntry(archive, plateIndex);
            resolvedPlateIndex = selected.PlateIndex;
            await using var gcodeStream = selected.Entry.Open();
            actualVersion = await ReadGeneratedEngineVersionAsync(gcodeStream, cancellationToken);
        }
        else
        {
            await using var gcodeStream = new FileStream(outputPath, FileMode.Open, FileAccess.Read, FileShare.Read, 64 * 1024, FileOptions.Asynchronous | FileOptions.SequentialScan);
            actualVersion = await ReadGeneratedEngineVersionAsync(gcodeStream, cancellationToken);
        }

        if (!string.Equals(actualVersion, expectedVersion, StringComparison.Ordinal))
            throw new InvalidDataException($"OrcaSlicer gerou G-code com o motor {actualVersion ?? "sem versão identificada"}; esta versão do Fila Agent exige o motor validado {expectedVersion}. O artefato não será enviado ao sistema.");
        return resolvedPlateIndex;
    }

    private static async Task<string?> ReadGeneratedEngineVersionAsync(Stream gcodeStream, CancellationToken cancellationToken)
    {
        using var reader = new StreamReader(gcodeStream, Encoding.UTF8, detectEncodingFromByteOrderMarks: true, bufferSize: 4096, leaveOpen: true);
        for (var lineNumber = 0; lineNumber < 64; lineNumber++)
        {
            cancellationToken.ThrowIfCancellationRequested();
            var line = await reader.ReadLineAsync(cancellationToken);
            if (line is null) break;
            var match = GeneratedByVersion.Match(line);
            if (match.Success) return match.Groups[1].Value;
        }
        return null;
    }

    public async Task<OrcaSliceModelResult> SliceModelAsync(string executablePath, string inputPath, string outputPath,
        string manufacturer, string model, string version = "2.4.2", string nozzle = "0.4", TimeSpan? timeout = null,
        CancellationToken cancellationToken = default, bool exportGcode3mf = false, bool useEmbeddedProjectSettings = false,
        OrcaPrintRecipe? recipe = null)
    {
        var analysis = await OrcaModelAnalyzer.AnalyzeAsync(inputPath, cancellationToken);
        var profile = ResolveOfficialProfile(manufacturer, model, executablePath, version, nozzle);
        var artifact = await SliceAsync(executablePath, inputPath, outputPath, profile, timeout, cancellationToken,
            exportGcode3mf, useEmbeddedProjectSettings, recipe);
        var metrics = await OrcaGcodeMetricsReader.ReadAsync(artifact.OutputPath, cancellationToken, artifact.PlateIndex);
        return new OrcaSliceModelResult(analysis, profile, artifact, metrics);
    }

    private static async Task<(string Hash, long SizeBytes)> HashFileAsync(string path, CancellationToken cancellationToken)
    {
        await using var stream = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.Read, 128 * 1024, FileOptions.Asynchronous | FileOptions.SequentialScan);
        var hash = await SHA256.HashDataAsync(stream, cancellationToken);
        return (Convert.ToHexString(hash).ToLowerInvariant(), stream.Length);
    }

    private static async Task<(DateTime ModifiedUtc, long SizeBytes)?> GetFileSnapshotAsync(string path, CancellationToken cancellationToken)
    {
        cancellationToken.ThrowIfCancellationRequested();
        var info = new FileInfo(path);
        if (!info.Exists) return null;
        return await Task.FromResult<(DateTime, long)?>((info.LastWriteTimeUtc, info.Length));
    }

    private static string Required(string value, string name) => string.IsNullOrWhiteSpace(value) ? throw new ArgumentException($"{name} e obrigatorio.") : value.Trim();
    private static string FirstNonBlank(params string?[] values) => values.FirstOrDefault(value => !string.IsNullOrWhiteSpace(value))?.Trim() ?? string.Empty;
}
