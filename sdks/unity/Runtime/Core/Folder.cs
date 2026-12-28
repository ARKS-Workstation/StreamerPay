#nullable enable
using System;
using System.Collections.Generic;
using System.IO;
using System.Security.Cryptography;
using System.Threading;

namespace StreamerPaySdk.Core
{
    /// <summary>Something is stored there, but it cannot be read now. That is not the same as nothing.</summary>
    internal sealed class UnreadableException : Exception
    {
        public UnreadableException()
            : base("What is stored cannot be read now.")
        {
        }
    }

    /// <summary>
    /// The files of the SDK, in a folder of their own. A file is written whole or not at all: the new
    /// one is finished first, then the old one steps aside for it and stays until the next time. So at
    /// every moment one of the two is whole, also when the power fails. One that is cut short, or that
    /// somebody has changed, counts as missing.
    /// </summary>
    internal sealed class Folder
    {
        /// <summary>A virus scanner or a backup has a file open for a moment. More than that is no moment.</summary>
        private const int Tries = 6;
        private const int BetweenTriesMs = 15;

        /// <summary>Each file begins with these four bytes and the SHA-256 of what follows them.</summary>
        private static readonly byte[] Mark = { (byte)'S', (byte)'P', (byte)'F', (byte)'1' };

        private const int HashLength = 32;

        private readonly string _path;
        private readonly Func<string, byte[]> _load;

        /// <summary>
        /// What could not be written, such as on a full disk. It counts for this run, and is tried
        /// again when the file changes the next time. Null: the file should be gone.
        /// </summary>
        private readonly Dictionary<string, byte[]?> _unwritten = new Dictionary<string, byte[]?>();

        /// <param name="path">Where the files are. It is made when the first one is written.</param>
        /// <param name="load">Loads a file. Only a test needs another one than the system's.</param>
        public Folder(string path, Func<string, byte[]>? load = null)
        {
            _path = path;
            _load = load ?? Load;
        }

        /// <summary>
        /// What was written under this name, or null. A file that is there but cannot be opened is not a
        /// damaged one, so the one from before does not take its place.
        /// </summary>
        /// <exception cref="UnreadableException">It is there, and somebody else has it open.</exception>
        public byte[]? Read(string name)
        {
            if (_unwritten.TryGetValue(name, out var content)) return content;
            return Open(At(name)) ?? Open(Before(name));
        }

        /// <summary>
        /// The same for a file whose version from before is better than nothing: then that one, or null.
        /// </summary>
        public byte[]? ReadAny(string name)
        {
            try
            {
                return Read(name);
            }
            catch (UnreadableException)
            {
                try
                {
                    return Open(Before(name));
                }
                catch (UnreadableException)
                {
                    return null;
                }
            }
        }

        /// <summary>
        /// Null deletes it. <paramref name="durable"/>: waits until the disk has it, which a file that
        /// changes every minute does not need. On an old disk that can take longer than a frame.
        /// </summary>
        public void Write(string name, byte[]? content, bool durable = false)
        {
            try
            {
                if (content == null) Delete(name);
                else Replace(name, content, durable);
                _unwritten.Remove(name);
            }
            catch (Exception fault) when (fault is IOException || fault is UnauthorizedAccessException)
            {
                _unwritten[name] = content;
            }
        }

        private string At(string name) => Path.Combine(_path, name);

        private string Before(string name) => At(name) + ".old";

        private void Delete(string name)
        {
            if (!Directory.Exists(_path)) return;
            // The older one first, or it would count again.
            File.Delete(Before(name));
            File.Delete(At(name));
        }

        private void Replace(string name, byte[] content, bool durable)
        {
            Directory.CreateDirectory(_path);
            var (at, next) = (At(name), At(name) + ".new");
            using (var file = new FileStream(next, FileMode.Create, FileAccess.Write, FileShare.None))
            {
                file.Write(Mark, 0, Mark.Length);
                file.Write(Hash(content, 0, content.Length), 0, HashLength);
                file.Write(content, 0, content.Length);
                file.Flush(durable);
            }

            // Not `File.Replace`: it does more than this, and fails on some drives because of it.
            if (File.Exists(at))
            {
                File.Delete(Before(name));
                File.Move(at, Before(name));
            }

            File.Move(next, at);
        }

        /// <summary>Lets others go on with the file, and also delete it.</summary>
        private static byte[] Load(string path)
        {
            using (var file = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete))
            using (var content = new MemoryStream())
            {
                file.CopyTo(content);
                return content.ToArray();
            }
        }

        /// <summary>Null if there is none, or if it is damaged.</summary>
        private byte[]? Open(string path)
        {
            byte[]? file = null;
            for (var tries = 1; file == null; tries += 1)
            {
                if (!File.Exists(path)) return null;
                try
                {
                    file = _load(path);
                }
                catch (Exception fault) when (fault is FileNotFoundException || fault is DirectoryNotFoundException)
                {
                    return null;
                }
                catch (Exception fault) when (fault is IOException || fault is UnauthorizedAccessException)
                {
                    if (tries == Tries) throw new UnreadableException();
                    Thread.Sleep(BetweenTriesMs);
                }
            }

            var from = Mark.Length + HashLength;
            if (file.Length < from) return null;
            for (var i = 0; i < Mark.Length; i += 1)
            {
                if (file[i] != Mark[i]) return null;
            }

            var hash = Hash(file, from, file.Length - from);
            for (var i = 0; i < HashLength; i += 1)
            {
                if (file[Mark.Length + i] != hash[i]) return null;
            }

            var content = new byte[file.Length - from];
            Buffer.BlockCopy(file, from, content, 0, content.Length);
            return content;
        }

        private static byte[] Hash(byte[] bytes, int from, int length)
        {
            using (var hash = new SHA256Managed()) return hash.ComputeHash(bytes, from, length);
        }
    }
}
