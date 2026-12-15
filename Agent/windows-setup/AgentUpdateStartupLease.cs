namespace FilaAgent.Setup;

internal sealed class AgentUpdateStartupLease : IDisposable
{
    private readonly Mutex _mutex;
    private bool _disposed;

    public AgentUpdateStartupLease(string name = @"Local\FilaAgentHost")
    {
        _mutex = new Mutex(initiallyOwned: false, name);
        try
        {
            try
            {
                if (!_mutex.WaitOne(TimeSpan.FromSeconds(15)))
                    throw new InvalidOperationException("Outro host do Agent permanece ativo; a validacao foi interrompida.");
            }
            catch (AbandonedMutexException) { }
        }
        catch { _mutex.Dispose(); throw; }
    }

    public void Dispose()
    {
        if (_disposed) return;
        _disposed = true;
        try { _mutex.ReleaseMutex(); }
        finally { _mutex.Dispose(); }
    }
}
