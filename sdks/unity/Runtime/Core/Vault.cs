#nullable enable
using System;
using System.Security.Cryptography;
using System.Text;

namespace StreamerPaySdk.Core
{
    /// <summary>
    /// Where the operating system keeps a secret for this player: DPAPI on Windows, the Keychain on
    /// macOS.
    /// </summary>
    internal interface ISafe
    {
        /// <summary>What was put there last. Null: nothing.</summary>
        /// <exception cref="UnreadableException">
        /// Something is there, and the system does not give it out: not now, or never again.
        /// </exception>
        byte[]? Take();

        /// <summary>False if the system does not take it.</summary>
        bool Put(byte[] secret);
    }

    /// <summary>
    /// What the SDK keeps on the device (plan 8.3, 8.6). The licence holds secrets, so it goes into the
    /// safe of the operating system. Where there is none, or it does not work, it goes into an encrypted
    /// file that only opens with the ID of this install, which is in a file next to it. That stops
    /// nobody who takes both, but the licence file alone is of no use on another computer.
    /// </summary>
    internal sealed class Vault
    {
        private const string LicenceName = "licence";
        private const string InstallName = "install";
        private const string QueueName = "queue";
        private const string CrashLogName = "crash-log";

        private readonly Folder _folder;
        private readonly ISafe? _safe;

        /// <summary>As it was last read or written in this run.</summary>
        private LicenceFile? _last;

        /// <summary>The install that the encrypted file is for. Null while the safe holds the licence.</summary>
        private string? _sealedFor;

        public Vault(Folder folder, ISafe? safe)
        {
            _folder = folder;
            _safe = safe;
        }

        /// <summary>
        /// Whether the licence in this run only stands in for the one that is stored, because that could
        /// not be read: a Keychain can be locked, and somebody can have the file open. It is there all the
        /// same, so nothing takes its place but another licence.
        /// </summary>
        public bool StandsIn { get; private set; }

        /// <summary>Whether the last try to read the licence failed.</summary>
        public bool CannotRead { get; private set; }

        /// <summary>
        /// Read anew each time: another window of the game may have renewed the licence. The first
        /// time, it makes an install ID. If what is stored cannot be read, it gives what this run knows.
        /// </summary>
        public LicenceFile ReadLicence()
        {
            try
            {
                var file = Stored();
                (CannotRead, StandsIn, _last) = (false, false, file);
                if (file != null) return file;
            }
            catch (UnreadableException)
            {
                CannotRead = true;
                if (_last != null) return _last;
                StandsIn = true;
                return _last = new LicenceFile(Request.NewId());
            }

            var first = new LicenceFile(Request.NewId());
            WriteLicence(first);
            return first;
        }

        private LicenceFile? Stored()
        {
            // The file is only there if the safe has failed once. From then on it counts.
            _sealedFor = Ascii(_folder.Read(InstallName));
            if (!Shape.IsUuid(_sealedFor)) _sealedFor = null;
            if (_sealedFor == null) return LicenceFile.Read(_safe?.Take());
            // Damaged, or from another install. This one stays the same device all the same.
            return LicenceFile.Read(Sealed.Open(_folder.Read(LicenceName), _sealedFor)) ?? new LicenceFile(_sealedFor);
        }

        /// <summary>
        /// Stores what <see cref="ReadLicence"/> gave, with something changed in it. What only stands in is
        /// not stored before it has a licence of its own, from a new activation.
        /// </summary>
        public void WriteLicence(LicenceFile file)
        {
            _last = file;
            if (StandsIn && file.LicenceToken == null) return;
            StandsIn = false;
            var content = Json.Bytes(file.Write());
            if (_sealedFor == null && _safe != null && _safe.Put(content)) return;
            _folder.Write(LicenceName, Sealed.Close(content, file.InstallId), durable: true);
            if (_sealedFor == file.InstallId) return;
            _folder.Write(InstallName, Encoding.ASCII.GetBytes(file.InstallId), durable: true);
            _sealedFor = file.InstallId;
        }

        /// <summary>What waits to be sent, and what the game has to remember.</summary>
        public Queue ReadQueue() => Queue.Read(_folder.ReadAny(QueueName));

        public void WriteQueue(Queue queue) => _folder.Write(QueueName, Json.Bytes(queue.Write()));

        public byte[] ReadCrashLog() => _folder.ReadAny(CrashLogName) ?? Array.Empty<byte>();

        /// <summary>Null deletes it.</summary>
        public void WriteCrashLog(byte[]? log) => _folder.Write(CrashLogName, log);

        private static string? Ascii(byte[]? bytes) => bytes == null ? null : Encoding.ASCII.GetString(bytes);
    }

    /// <summary>
    /// AES-256 in CBC mode, and an HMAC-SHA256 over all of it, which is checked first. AES-GCM would do
    /// both at once, but not every runtime of Unity has it.
    /// </summary>
    internal static class Sealed
    {
        private const int VectorLength = 16;
        private const int SealLength = 32;

        public static byte[] Close(byte[] content, string installId)
        {
            using (var aes = NewAes(installId))
            {
                aes.GenerateIV();
                using (var encryptor = aes.CreateEncryptor())
                {
                    var hidden = encryptor.TransformFinalBlock(content, 0, content.Length);
                    var file = new byte[VectorLength + hidden.Length + SealLength];
                    Buffer.BlockCopy(aes.IV, 0, file, 0, VectorLength);
                    Buffer.BlockCopy(hidden, 0, file, VectorLength, hidden.Length);
                    var seal = Seal(file, file.Length - SealLength, installId);
                    Buffer.BlockCopy(seal, 0, file, file.Length - SealLength, SealLength);
                    return file;
                }
            }
        }

        /// <summary>Null if it was not closed with this ID, or has changed since.</summary>
        public static byte[]? Open(byte[]? file, string installId)
        {
            if (file == null || file.Length < VectorLength + SealLength) return null;
            var length = file.Length - SealLength;
            var seal = Seal(file, length, installId);
            var difference = 0;
            for (var i = 0; i < SealLength; i += 1) difference |= seal[i] ^ file[length + i];
            if (difference != 0) return null;
            using (var aes = NewAes(installId))
            {
                var vector = new byte[VectorLength];
                Buffer.BlockCopy(file, 0, vector, 0, VectorLength);
                aes.IV = vector;
                using (var decryptor = aes.CreateDecryptor())
                {
                    try
                    {
                        return decryptor.TransformFinalBlock(file, VectorLength, length - VectorLength);
                    }
                    catch (CryptographicException)
                    {
                        return null;
                    }
                }
            }
        }

        private static Aes NewAes(string installId)
        {
            // By hand and not with `Aes.Create`, for the same reason as in `TrustedKeys.Verify`.
            return new AesManaged
            {
                Mode = CipherMode.CBC,
                Padding = PaddingMode.PKCS7,
                KeySize = 256,
                Key = KeyFor("encrypt", installId),
            };
        }

        private static byte[] Seal(byte[] file, int length, string installId)
        {
            using (var hmac = new HMACSHA256(KeyFor("seal", installId))) return hmac.ComputeHash(file, 0, length);
        }

        private static byte[] KeyFor(string purpose, string installId)
        {
            using (var hmac = new HMACSHA256(Encoding.ASCII.GetBytes("StreamerPay licence file, version 1")))
            {
                return hmac.ComputeHash(Encoding.ASCII.GetBytes(purpose + ":" + installId.ToLowerInvariant()));
            }
        }
    }
}
