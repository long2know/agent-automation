using System.Text;
using Microsoft.Copilot;
using Microsoft.Copilot.Rpc;

#pragma warning disable MCPSDK001 // The pinned SDK exposes custom session storage as experimental.
namespace AgentAutomation;

// The runtime's event journal can contain non-public model data. Never back it with the host filesystem.
internal sealed class CopilotJournal : SessionFsProvider
{
    private const int MaxBytes = 32 * 1024 * 1024;
    private const int MaxEntries = 1024;
    private readonly Lock gate = new();
    private readonly Dictionary<string, Entry> entries = new() { ["/"] = new(null) };
    private int bytes;

    private sealed class Entry(StringBuilder? text)
    {
        public StringBuilder? Text { get; set; } = text;
        public int Size { get; set; }
        public DateTimeOffset Created { get; } = DateTimeOffset.UtcNow;
        public DateTimeOffset Modified { get; set; } = DateTimeOffset.UtcNow;
    }

    internal CopilotJournal(string home) => MakeDirectory(Normalize(home), true);

    private Task<T> Access<T>(CancellationToken ct, Func<T> action)
    {
        lock (gate)
        {
            ct.ThrowIfCancellationRequested();
            return Task.FromResult(action());
        }
    }

    private Task Change(CancellationToken ct, Action action) => Access(ct, () => { action(); return true; });

    private static string Normalize(string path)
    {
        if (path.Length > 8192 || path.Contains('\0')) throw new IOException("Invalid session path");
        List<string> parts = [];
        foreach (var part in path.Split('/', StringSplitOptions.RemoveEmptyEntries))
        {
            if (part == ".") continue;
            if (part == "..")
            {
                if (parts.Count != 0) parts.RemoveAt(parts.Count - 1);
            }
            else parts.Add(part);
        }
        if (parts.Count > 128) throw new IOException("Session path is too deep");
        return "/" + string.Join('/', parts);
    }

    private static string Parent(string path) => path.LastIndexOf('/') is > 0 and var index ? path[..index] : "/";
    private static string Name(string path) => path[(path.LastIndexOf('/') + 1)..];
    private Entry Get(string path) => entries.TryGetValue(path, out var entry) ? entry : throw new FileNotFoundException();

    private void Add(string path, Entry entry)
    {
        if (entries.Count >= MaxEntries) throw new IOException("Session storage limit reached");
        entries.Add(path, entry);
    }

    private void MakeDirectory(string path, bool recursive)
    {
        if (entries.TryGetValue(path, out var existing))
        {
            if (existing.Text != null) throw new IOException("Expected a session directory");
            return;
        }
        var parent = Parent(path);
        if (recursive) MakeDirectory(parent, true);
        else if (Get(parent).Text != null) throw new DirectoryNotFoundException();
        Add(path, new(null));
    }

    private void Write(string path, string value, bool append)
    {
        var name = Normalize(path);
        entries.TryGetValue(name, out var file);
        var difference = Encoding.UTF8.GetByteCount(value) - (append ? 0 : file?.Size ?? 0);
        if (difference > MaxBytes - bytes) throw new IOException("Session storage limit reached");
        if (file == null)
        {
            MakeDirectory(Parent(name), true);
            Add(name, file = new(new StringBuilder(value)));
        }
        else if (file.Text == null) throw new IOException("Expected a session file");
        else if (append) file.Text.Append(value);
        else file.Text = new StringBuilder(value);
        file.Modified = DateTimeOffset.UtcNow;
        file.Size += difference;
        bytes += difference;
    }

    private IEnumerable<string> Children(string directory)
    {
        if (Get(directory).Text != null) throw new DirectoryNotFoundException();
        return entries.Keys.Where(path => path != directory && Parent(path) == directory);
    }

    private string[] Tree(string root) => entries.Keys
        .Where(path => path == root || path.StartsWith(root + "/", StringComparison.Ordinal)).ToArray();

    protected override Task<string> ReadFileAsync(string path, CancellationToken ct) =>
        Access(ct, () => Get(Normalize(path)).Text?.ToString() ?? throw new IOException("Expected a session file"));

    protected override Task WriteFileAsync(string path, string content, int? mode, CancellationToken ct) =>
        Change(ct, () => Write(path, content, false));

    protected override Task AppendFileAsync(string path, string content, int? mode, CancellationToken ct) =>
        Change(ct, () => Write(path, content, true));

    protected override Task<bool> ExistsAsync(string path, CancellationToken ct) =>
        Access(ct, () => entries.ContainsKey(Normalize(path)));

    protected override Task<SessionFsStatResult> StatAsync(string path, CancellationToken ct) => Access(ct, () =>
    {
        var entry = Get(Normalize(path));
        return new SessionFsStatResult
        {
            IsDirectory = entry.Text == null,
            IsFile = entry.Text != null,
            Size = entry.Size,
            Birthtime = entry.Created,
            Mtime = entry.Modified
        };
    });

    protected override Task MakeDirectoryAsync(string path, bool recursive, int? mode, CancellationToken ct) =>
        Change(ct, () => MakeDirectory(Normalize(path), recursive));

    protected override Task<IList<string>> ReadDirectoryAsync(string path, CancellationToken ct) =>
        Access<IList<string>>(ct, () => Children(Normalize(path)).Select(Name).ToList());

    protected override Task<IList<SessionFsReaddirWithTypesEntry>> ReadDirectoryWithTypesAsync(string path, CancellationToken ct) =>
        Access<IList<SessionFsReaddirWithTypesEntry>>(ct, () => Children(Normalize(path)).Select(name => new SessionFsReaddirWithTypesEntry
        {
            Name = Name(name),
            Type = Get(name).Text == null ? SessionFsReaddirWithTypesEntryType.Directory : SessionFsReaddirWithTypesEntryType.File
        }).ToList());

    protected override Task RemoveAsync(string path, bool recursive, bool force, CancellationToken ct) => Change(ct, () =>
    {
        var root = Normalize(path);
        if (force && !entries.ContainsKey(root)) return;
        Get(root);
        var paths = Tree(root);
        if (root == "/" || !recursive && paths.Length > 1) throw new IOException("Cannot remove session directory");
        foreach (var key in paths)
        {
            bytes -= entries[key].Size;
            entries.Remove(key);
        }
    });

    protected override Task RenameAsync(string src, string dest, CancellationToken ct) => Change(ct, () =>
    {
        var from = Normalize(src);
        var to = Normalize(dest);
        var entry = Get(from);
        if (from == to) return;
        if (from == "/" || to == "/" || to.StartsWith(from + "/", StringComparison.Ordinal))
            throw new IOException("Invalid session path");
        MakeDirectory(Parent(to), true);
        if (entries.TryGetValue(to, out var target))
        {
            if ((target.Text == null) != (entry.Text == null) || target.Text == null && Children(to).Any())
                throw new IOException("Cannot replace session entry");
            bytes -= target.Size;
            entries.Remove(to);
        }
        foreach (var path in Tree(from))
        {
            entries[to + path[from.Length..]] = entries[path];
            entries.Remove(path);
        }
    });
}
