#nullable enable
using System;
using System.IO;

namespace StreamerPaySdk
{
    /// <summary>
    /// The log of the run before this one. At each start Unity gives <c>Player.log</c> the name
    /// <c>Player-prev.log</c>, in the same folder, and begins a new one.
    /// </summary>
    internal static class PlayerLog
    {
        /// <summary>More than the server takes. The core cuts it to size.</summary>
        private const long Most = 6 * 1024 * 1024;

        /// <param name="current">Where the log of this run is. Empty if there is none.</param>
        public static byte[] Previous(string? current)
        {
            if (string.IsNullOrEmpty(current)) return Array.Empty<byte>();
            var name = Path.GetFileNameWithoutExtension(current) + "-prev" + Path.GetExtension(current);
            var path = Path.Combine(Path.GetDirectoryName(current) ?? "", name);
            try
            {
                if (!File.Exists(path)) return Array.Empty<byte>();
                using (var file = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.ReadWrite))
                {
                    if (file.Length > Most) file.Seek(-Most, SeekOrigin.End);
                    using (var end = new MemoryStream())
                    {
                        file.CopyTo(end);
                        return end.ToArray();
                    }
                }
            }
            catch (Exception fault) when (fault is IOException || fault is UnauthorizedAccessException)
            {
                return Array.Empty<byte>();
            }
        }
    }
}
