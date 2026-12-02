using System.Text;

namespace FilaAgentHost;

internal sealed class AgentFileLog(string directory, long maxBytes = 5 * 1024 * 1024, int archiveCount = 3)
{
    private readonly object _gate = new();
    private readonly string _path = Path.Combine(directory, "host.log");
    private readonly long _maxBytes = Math.Max(128, maxBytes);
    private readonly int _archiveCount = Math.Max(1, archiveCount);

    public bool TryWrite(string category, string message)
    {
        try
        {
            var safeMessage = message.Replace('\r', ' ').Replace('\n', ' ');
            if (safeMessage.Length > 1024) safeMessage = safeMessage[..1024];
            var line = $"{DateTime.UtcNow:o} [{category}] {safeMessage}{Environment.NewLine}";
            lock (_gate)
            {
                if (File.Exists(_path) && new FileInfo(_path).Length + Encoding.UTF8.GetByteCount(line) > _maxBytes)
                {
                    for (var index = _archiveCount; index >= 2; index--)
                    {
                        var previous = $"{_path}.{index - 1}";
                        if (File.Exists(previous)) File.Move(previous, $"{_path}.{index}", true);
                    }
                    File.Move(_path, $"{_path}.1", true);
                }
                File.AppendAllText(_path, line);
            }
            return true;
        }
        catch (Exception error) when (error is IOException or UnauthorizedAccessException or System.Security.SecurityException)
        {
            return false;
        }
    }
}
