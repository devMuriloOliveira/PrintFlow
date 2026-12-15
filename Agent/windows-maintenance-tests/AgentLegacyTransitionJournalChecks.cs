using System.Diagnostics;
using System.Reflection;
using FilaAgent.Setup;

internal static class AgentLegacyTransitionJournalChecks
{
    private static AgentLegacyTransitionJournal Create(string root) => AgentLegacyTransitionJournal.Create(
        Path.Combine(root, "journal"), Path.Combine(root, "installation"), Path.Combine(root, "evacuation"),
        Path.Combine(root, "backup"), Path.Combine(root, "data"));
    private static AgentLegacyTransitionJournal Open(string root) => AgentLegacyTransitionJournal.Open(
        Path.Combine(root, "journal"), Path.Combine(root, "installation"), Path.Combine(root, "evacuation"),
        Path.Combine(root, "backup"), Path.Combine(root, "data"));

    public static void Hold(string root, int phase)
    {
        RequireFixtureRoot(root);
        using var journal = Create(root);
        for (var index = 1; index <= phase; index++) journal.Advance((AgentLegacyTransitionPhase)index);
        Console.WriteLine("PERSISTED");
        Console.In.ReadLine();
    }

    public static void Run()
    {
        var root = Directory.CreateTempSubdirectory("fila-legacy-journal-contract-").FullName;
        var checks = 0;
        void Check(bool passed, string description)
        {
            if (!passed) throw new InvalidOperationException(description);
            Console.WriteLine("PASS " + description);
            checks++;
        }
        void Refuses(Action action, string description)
        {
            var rejected = false;
            try { action(); }
            catch (Exception error) when (error is IOException or InvalidDataException or InvalidOperationException or System.Text.Json.JsonException)
            { rejected = true; }
            Check(rejected, description);
        }
        string Fixture(string name) => Directory.CreateDirectory(Path.Combine(root, name)).FullName;
        try
        {
            var normal = Fixture("normal");
            using (var journal = Create(normal))
            {
                Check(journal.Phase == AgentLegacyTransitionPhase.Prepared, "journal novo persiste fase inicial");
                journal.RequirePreActivationRestore();
                Refuses(() => { using var duplicate = Open(normal); }, "lease impede segundo coordenador no mesmo journal");
                Refuses(() => journal.Advance(AgentLegacyTransitionPhase.CandidateValidated), "fase nao pode saltar evacuacao");
                journal.Advance(AgentLegacyTransitionPhase.EvacuationStarted);
                journal.Advance(AgentLegacyTransitionPhase.Evacuated);
                journal.Advance(AgentLegacyTransitionPhase.CandidateValidated);
            }
            using (var journal = Open(normal))
            {
                Check(journal.Phase == AgentLegacyTransitionPhase.CandidateValidated, "reabertura recupera ultima fase persistida");
                journal.RequirePreActivationRestore();
                Check(true, "antes da ativacao journal permite verificar elegibilidade de restauracao");
                journal.Advance(AgentLegacyTransitionPhase.ActivationAuthorized);
                Refuses(journal.RequirePreActivationRestore, "ativacao persistida impede restauracao anterior");
                Refuses(() => journal.Advance(AgentLegacyTransitionPhase.Prepared), "ativacao nao pode retroceder");
            }
            using (var journal = Open(normal))
            {
                Refuses(journal.RequirePreActivationRestore, "nova instancia preserva proibicao de restaurar apos autorizacao");
                journal.Advance(AgentLegacyTransitionPhase.Completed);
                Refuses(journal.RequirePreActivationRestore, "conclusao tambem nao libera restauracao de dados antigos");
                Refuses(() => journal.Advance(AgentLegacyTransitionPhase.Completed), "conclusao nao permite repetir fase");
            }
            Refuses(() => { using var overwrite = Create(normal); }, "criar novamente nunca apaga historico persistente");
            Refuses(() => { using var wrongPaths = AgentLegacyTransitionJournal.Open(Path.Combine(normal, "journal"),
                Path.Combine(normal, "different-install"), Path.Combine(normal, "evacuation"), Path.Combine(normal, "backup"),
                Path.Combine(normal, "data")); }, "reabertura com instalacao divergente e recusada");

            foreach (var phase in new[] { AgentLegacyTransitionPhase.EvacuationStarted, AgentLegacyTransitionPhase.ActivationAuthorized })
            {
                var crashedRoot = Fixture("crash-" + (int)phase);
                using var child = StartHolder(crashedRoot, phase);
                try
                {
                    Check(child.StandardOutput.ReadLineAsync().WaitAsync(TimeSpan.FromSeconds(15)).GetAwaiter().GetResult() == "PERSISTED",
                        "auxiliar confirma gravacao duravel da fase " + phase);
                    Refuses(() => { using var busy = Open(crashedRoot); }, "processo separado conserva exclusao do journal");
                    child.Kill(entireProcessTree: false);
                    if (!child.WaitForExit(10_000)) throw new InvalidOperationException("Auxiliar nao encerrou.");
                    using var resumed = Open(crashedRoot);
                    Check(resumed.Phase == phase, "queda abrupta preserva fase " + phase);
                    if (phase >= AgentLegacyTransitionPhase.ActivationAuthorized)
                        Refuses(resumed.RequirePreActivationRestore, "queda depois da autorizacao nao libera restauracao");
                }
                finally { if (!child.HasExited) { child.Kill(entireProcessTree: false); child.WaitForExit(10_000); } }
            }

            var partial = Fixture("partial");
            using (var journal = Create(partial))
            {
                journal.Advance(AgentLegacyTransitionPhase.EvacuationStarted);
                journal.Advance(AgentLegacyTransitionPhase.Evacuated);
                journal.Advance(AgentLegacyTransitionPhase.CandidateValidated);
            }
            File.WriteAllText(Path.Combine(partial, "journal", "phase-04.json"), "{\"OperationId\":");
            Refuses(() => { using var journal = Open(partial); }, "registro parcial de autorizacao falha fechado");
            Check(File.ReadAllText(Path.Combine(partial, "journal", "phase-04.json")) == "{\"OperationId\":",
                "falha nao apaga evidencia parcial de ativacao");

            var missing = Fixture("missing");
            using (var journal = Create(missing)) journal.Advance(AgentLegacyTransitionPhase.EvacuationStarted);
            File.Delete(Path.Combine(missing, "journal", "phase-00.json"));
            Refuses(() => { using var journal = Open(missing); }, "lacuna na sequencia impede recuperacao automatica");

            var unknown = Fixture("unknown");
            using (var journal = Create(unknown)) { }
            File.WriteAllText(Path.Combine(unknown, "journal", "unexpected.json"), "{}");
            Refuses(() => { using var journal = Open(unknown); }, "arquivo inesperado impede interpretacao permissiva");

            foreach (var unsafeJournal in new[] { Path.Combine(root, "overlap", "installation", "journal"),
                Path.Combine(root, "overlap", "DATA"), Path.GetPathRoot(root)!, @"relative\journal", Path.Combine(root, "short~1") })
            {
                Refuses(() => { using var journal = AgentLegacyTransitionJournal.Create(unsafeJournal,
                    Path.Combine(root, "overlap", "installation"), Path.Combine(root, "overlap", "evacuation"),
                    Path.Combine(root, "overlap", "backup"), Path.Combine(root, "overlap", "data")); },
                    "recusa diretorio de journal sobreposto ou alias inseguro");
            }
            Check(!Directory.Exists(Path.Combine(root, "overlap")), "caminhos invalidos recusados antes de criar diretorios");
            Console.WriteLine($"{checks} verificacoes de journal legado passaram.");
        }
        finally
        {
            RequireFixtureRoot(root);
            Directory.Delete(root, recursive: true);
        }
    }

    private static void RequireFixtureRoot(string root)
    {
        var normalized = Path.GetFullPath(root);
        var parent = Path.GetDirectoryName(normalized);
        var container = Path.GetFileName(parent);
        if (!Path.GetFileName(normalized).StartsWith("fila-legacy-journal-contract-", StringComparison.Ordinal) &&
            !(container?.StartsWith("fila-legacy-journal-contract-", StringComparison.Ordinal) == true))
            throw new InvalidOperationException("Raiz temporaria de journal nao reconhecida.");
        var fixtureTop = Path.GetFileName(normalized).StartsWith("fila-legacy-journal-contract-", StringComparison.Ordinal) ? normalized : parent;
        if (!string.Equals(Path.GetDirectoryName(fixtureTop), Path.TrimEndingDirectorySeparator(Path.GetFullPath(Path.GetTempPath())), StringComparison.OrdinalIgnoreCase))
            throw new InvalidOperationException("Journal de fixture fora do diretorio temporario.");
    }

    private static Process StartHolder(string root, AgentLegacyTransitionPhase phase)
    {
        var executable = Environment.ProcessPath ?? throw new InvalidOperationException("Processo de teste desconhecido.");
        var start = new ProcessStartInfo(executable) { UseShellExecute = false, CreateNoWindow = true,
            WindowStyle = ProcessWindowStyle.Hidden, RedirectStandardInput = true, RedirectStandardOutput = true };
        if (Path.GetFileNameWithoutExtension(executable).Equals("dotnet", StringComparison.OrdinalIgnoreCase))
            start.ArgumentList.Add(Assembly.GetExecutingAssembly().Location);
        start.ArgumentList.Add("--hold-legacy-journal");
        start.ArgumentList.Add(root);
        start.ArgumentList.Add(((int)phase).ToString());
        return Process.Start(start) ?? throw new InvalidOperationException("Auxiliar de journal nao iniciou.");
    }
}
