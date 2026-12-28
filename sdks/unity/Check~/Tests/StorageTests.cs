using System;
using System.IO;
using System.Linq;
using System.Text;
using NUnit.Framework;
using StreamerPaySdk.Core;

namespace StreamerPaySdk.Tests
{
    /// <summary>What the SDK keeps on the device, and what becomes of it when something goes wrong.</summary>
    internal sealed class StorageTests
    {
        private string _path = "";

        private Folder Files => new Folder(_path);

        [SetUp]
        public void MakeAPath() =>
            _path = Path.Combine(Path.GetTempPath(), "streamerpay-tests", Path.GetRandomFileName());

        [TearDown]
        public void Clear()
        {
            if (Directory.Exists(_path)) Directory.Delete(_path, recursive: true);
            if (File.Exists(_path)) File.Delete(_path);
        }

        private string At(string name) => Path.Combine(_path, name);

        [Test]
        public void AFileThatWasNeverWrittenIsMissing()
        {
            Assert.That(Files.Read("queue"), Is.Null);
            Files.Write("queue", null);
            Assert.That(Directory.Exists(_path), Is.False);
        }

        [Test]
        public void AFileThatIsCutShortOrChangedCountsAsTheOneFromBefore()
        {
            Files.Write("queue", "first".Utf8());
            Files.Write("queue", "second".Utf8(), durable: true);
            Assert.That(Files.Read("queue"), Is.EqualTo("second".Utf8()));
            var whole = File.ReadAllBytes(At("queue"));
            for (var length = 0; length < whole.Length; length += 1)
            {
                File.WriteAllBytes(At("queue"), whole.Take(length).ToArray());
                Assert.That(Files.Read("queue"), Is.EqualTo("first".Utf8()), $"cut to {length} bytes");
            }

            for (var i = 0; i < whole.Length; i += 1)
            {
                var changed = whole.ToArray();
                changed[i] ^= 1;
                File.WriteAllBytes(At("queue"), changed);
                Assert.That(Files.Read("queue"), Is.EqualTo("first".Utf8()), $"byte {i} changed");
            }

            File.Delete(At("queue.old"));
            Assert.That(Files.Read("queue"), Is.Null);
        }

        /// <summary>The power fails between any two steps of writing.</summary>
        [Test]
        public void OneOfTheTwoIsWholeAtEveryMoment()
        {
            Files.Write("queue", "first".Utf8());
            Files.Write("queue", "second".Utf8());
            Files.Write("other", "third".Utf8());
            // The new one is half written.
            File.WriteAllBytes(At("queue.new"), new byte[] { 1, 2, 3 });
            Assert.That(Files.Read("queue"), Is.EqualTo("second".Utf8()));
            // It is whole, and the older one is gone.
            File.Copy(At("other"), At("queue.new"), overwrite: true);
            File.Delete(At("queue.old"));
            Assert.That(Files.Read("queue"), Is.EqualTo("second".Utf8()));
            // The old one has stepped aside.
            File.Move(At("queue"), At("queue.old"));
            Assert.That(Files.Read("queue"), Is.EqualTo("second".Utf8()));
            // The next start writes as if nothing had been.
            Files.Write("queue", "fourth".Utf8());
            Assert.That(Files.Read("queue"), Is.EqualTo("fourth".Utf8()));
            Files.Write("queue", null);
            Assert.That(Files.Read("queue"), Is.Null);
        }

        [Test]
        public void WhatCannotBeWrittenCountsForThisRun()
        {
            // A file where the folder should be: nothing can be written there.
            Directory.CreateDirectory(Path.GetDirectoryName(_path)!);
            File.WriteAllText(_path, "");
            var files = Files;
            Assert.That(() => files.Write("licence", "tokens".Utf8()), Throws.Nothing);
            Assert.That(files.Read("licence"), Is.EqualTo("tokens".Utf8()));
            Assert.That(Files.Read("licence"), Is.Null);
            File.Delete(_path);
            files.Write("licence", "tokens".Utf8());
            Assert.That(Files.Read("licence"), Is.EqualTo("tokens".Utf8()));
        }

        [Test]
        public void TheFirstStartMakesAnInstallIdThatStays()
        {
            var first = new Vault(Files, null).ReadLicence();
            Assert.That(first.InstallId, Does.Match("^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$"));
            Assert.That(first.LicenceToken, Is.Null);
            Assert.That(new Vault(Files, null).ReadLicence().InstallId, Is.EqualTo(first.InstallId));
        }

        [Test]
        public void TheEncryptedFileHoldsTheLicenceAndShowsNoneOfIt()
        {
            var installId = Store(null).InstallId;
            var read = new Vault(Files, null).ReadLicence();
            Assert.That(read.InstallId, Is.EqualTo(installId));
            Assert.That(read.LicenceToken, Is.EqualTo("eyJ.licence.token"));
            Assert.That(read.RefreshToken, Is.EqualTo("example.refresh.refresh"));
            Assert.That(read.Eula, Is.EqualTo("1.2.0"));
            Assert.That(read.Copied, Is.True);
            foreach (var file in Directory.GetFiles(_path))
            {
                var text = Encoding.Latin1.GetString(File.ReadAllBytes(file));
                Assert.That(text, Does.Not.Contain("eyJ").And.Not.Contain("refresh"), file);
            }
        }

        [Test]
        public void ALicenceFromAnotherInstallDoesNotOpen()
        {
            Store(null);
            var other = At("other");
            Directory.CreateDirectory(other);
            var ownId = new Vault(new Folder(other), null).ReadLicence().InstallId;
            foreach (var name in new[] { "licence", "licence.old" }) File.Copy(At(name), Path.Combine(other, name), true);
            var read = new Vault(new Folder(other), null).ReadLicence();
            Assert.That(read.LicenceToken, Is.Null);
            Assert.That(read.RefreshToken, Is.Null);
            Assert.That(read.InstallId, Is.EqualTo(ownId));
        }

        [Test]
        public void ADamagedLicenceLeavesTheInstallTheSameDevice()
        {
            var installId = Store(null).InstallId;
            File.Delete(At("licence.old"));
            File.WriteAllBytes(At("licence"), new byte[] { 1, 2, 3 });
            var read = new Vault(Files, null).ReadLicence();
            Assert.That(read.InstallId, Is.EqualTo(installId));
            Assert.That(read.LicenceToken, Is.Null);
        }

        [Test]
        public void NobodyChangesTheEncryptedFileUnnoticed()
        {
            const string installId = "7f9c24e8-3b1a-4c7d-9e52-0a6b8c4d1f30";
            var content = "whatever it holds".Utf8();
            var closed = Sealed.Close(content, installId);
            Assert.That(Sealed.Open(closed, installId.ToUpperInvariant()), Is.EqualTo(content));
            Assert.That(Sealed.Close(content, installId), Is.Not.EqualTo(closed), "each has a vector of its own");
            Assert.That(Sealed.Open(closed, "7f9c24e8-3b1a-4c7d-9e52-0a6b8c4d1f31"), Is.Null);
            Assert.That(Sealed.Open(Array.Empty<byte>(), installId), Is.Null);
            for (var i = 0; i < closed.Length; i += 1)
            {
                var changed = closed.ToArray();
                changed[i] ^= 0x80;
                Assert.That(Sealed.Open(changed, installId), Is.Null, $"byte {i}");
                Assert.That(Sealed.Open(closed.Take(i).ToArray(), installId), Is.Null, $"cut to {i} bytes");
            }
        }

        [Test]
        public void TheSafeOfTheSystemComesFirst()
        {
            var safe = new Safe();
            var installId = Store(safe).InstallId;
            Assert.That(Directory.Exists(_path), Is.False, "nothing is written beside it");
            var read = new Vault(Files, safe).ReadLicence();
            Assert.That(read.InstallId, Is.EqualTo(installId));
            Assert.That(read.RefreshToken, Is.EqualTo("example.refresh.refresh"));
        }

        /// <summary>The player says no to the Keychain, or a domain has switched DPAPI off.</summary>
        [Test]
        public void ASafeThatDoesNotWorkIsReplacedForGood()
        {
            var safe = new Safe { Works = false };
            var installId = Store(safe).InstallId;
            Assert.That(new Vault(Files, safe).ReadLicence().InstallId, Is.EqualTo(installId));
            // It works again, and has something from before.
            safe.Works = true;
            safe.Put(new LicenceFile("11111111-1111-4111-8111-111111111111").Write().Bytes());
            var read = new Vault(Files, safe).ReadLicence();
            Assert.That(read.InstallId, Is.EqualTo(installId));
            Assert.That(read.LicenceToken, Is.EqualTo("eyJ.licence.token"));
        }

        [Test]
        public void ANewInstallIdGoesWithItsLicence()
        {
            var vault = new Vault(Files, null);
            var file = vault.ReadLicence();
            var before = file.InstallId;
            file.InstallId = Request.NewId();
            file.RefreshToken = "another.refresh.refresh";
            vault.WriteLicence(file);
            var read = new Vault(Files, null).ReadLicence();
            Assert.That(read.InstallId, Is.EqualTo(file.InstallId).And.Not.EqualTo(before));
            Assert.That(read.RefreshToken, Is.EqualTo("another.refresh.refresh"));
        }

        [Test]
        public void TheQueueComesBackAsItWas()
        {
            var vault = new Vault(Files, null);
            var queue = vault.ReadQueue();
            queue.Run = new StoredRun("1.2.0", 1_803_925_800_000);
            var session = new StoredSession("s1", "1.2.0", 1) { EndedAt = 5, Known = true };
            session.Played.Add(new Played(1, 2));
            session.Played.Add(new Played(3, 4));
            queue.Sessions.Add(session);
            queue.Sessions.Add(new StoredSession("s2", "1.2.0", 6) { Running = true });
            queue.Events.Add(new StoredEvent("e1", "ch3", 7));
            queue.Crash = new StoredCrash("c1", "i1", "1.1.0", 8, "hash") { Agreed = true };
            queue.ManifestSequences["stable"] = 9_007_199_254_740_991;
            vault.WriteQueue(queue);

            var read = new Vault(Files, null).ReadQueue();
            Assert.That(Json.Write(read.Write()), Is.EqualTo(Json.Write(queue.Write())));
            Assert.That(read.Sessions[0].Played[1].To, Is.EqualTo(4));
            Assert.That(read.Sessions[0].IsDone, Is.False);
            Assert.That(read.Sessions[1].EndedAt, Is.Null);
            Assert.That(read.Crash!.Agreed, Is.True);
        }

        [TestCase("")]
        [TestCase("[]")]
        [TestCase("{\"sessions\":[1,{}],\"events\":{},\"crash\":[],\"run\":{\"version\":1},\"manifest_seq\":{\"stable\":\"x\"}}")]
        public void AQueueThatIsNoneIsEmpty(string saved)
        {
            var read = Queue.Read(saved.Utf8());
            Assert.That(Json.Write(read.Write()), Is.EqualTo(Json.Write(new Queue().Write())));
        }

        [Test]
        public void ALogIsTakenFromItsEndWithoutThePlayersName()
        {
            var log = "0123456789".Utf8();
            Assert.That(CrashLog.End(log, 4), Is.EqualTo("6789".Utf8()));
            Assert.That(CrashLog.End(log, 10), Is.SameAs(log));

            const string windows = "Mono path[0] = 'C:/Users/Anna Berg/AppData/Local/Game'\nc:\\users\\anna berg\\x \"C:\\\\Users\\\\Anna Berg\\\\y\"";
            Assert.That(
                windows.Utf8().WithoutHome(@"C:\Users\Anna Berg"),
                Is.EqualTo("Mono path[0] = '~/AppData/Local/Game'\n~\\x \"~\\\\y\"".Utf8()));
            const string home = @"C:\Users\Anna Berg";
            foreach (var (line, sent) in new[]
            {
                ("SymInit: Symbol-SearchPath: '.;', symOptions: 534, UserName: 'Anna Berg'", "SymInit: Symbol-SearchPath: '.;', symOptions: 534, UserName: '~'"),
                ("UserName: 'anna.berg'", "UserName: '~'"),
                ("file:///C:/Users/Anna%20Berg/AppData/x.png", "file:///~/AppData/x.png"),
                (@"C:\Users\ANNABE~1\AppData\Local\Temp\x", @"~\AppData\Local\Temp\x"),
                (@"Access to the path C:\Users\Anna Berg, is denied", "Access to the path ~, is denied"),
                ("at (C:/Users/Anna Berg)", "at (~)"),
                (@"\\server\homes\anna berg\x", @"\\server\homes\~\x"),
                (@"C:\Users\Anna Bergman\x D:\Games\ch~1", @"C:\Users\Anna Bergman\x D:\Games\ch~1"),
            })
            {
                Assert.That(Encoding.UTF8.GetString(line.Utf8().WithoutHome(home)), Is.EqualTo(sent));
            }

            Assert.That("a / b".Utf8().WithoutHome("/home/a"), Is.EqualTo("a / b".Utf8()), "one letter is in every line");
            Assert.That("/Users/anna/Library /Users/annabel/x".Utf8().WithoutHome("/Users/anna"), Is.EqualTo("~/Library /Users/annabel/x".Utf8()));
            // Nothing to hide, or no folder to hide.
            var bytes = new byte[] { 0xFF, 0x00, 0x41 };
            Assert.That(bytes.WithoutHome("/Users/anna"), Is.SameAs(bytes));
            Assert.That("a / b".Utf8().WithoutHome("/"), Is.EqualTo("a / b".Utf8()));
            Assert.That("a / b".Utf8().WithoutHome(""), Is.EqualTo("a / b".Utf8()));
        }

        [Test]
        public void TheSameCrashHasTheSameSignature()
        {
            var one = CrashLog.SignatureOf("start\nNullReferenceException at C:/Users/a/Game.cs:12 0x7fff21\nbye 1\n".Utf8());
            var two = CrashLog.SignatureOf("other\r\nNullReferenceException at /opt/b/Game.cs:98 0x1234ab\r\nbye 2\r\n".Utf8());
            var three = CrashLog.SignatureOf("other\nOutOfMemoryException at /opt/b/Game.cs:98\n".Utf8());
            Assert.That(one, Does.Match("^[0-9a-f]{64}$").And.EqualTo(two).And.Not.EqualTo(three));
            // As the reference client has it (`signatureOf` in `reference/crashes.ts`), for a line without a sign.
            Assert.That(CrashLog.SignatureOf("nothing special\n\n".Utf8()), Is.EqualTo(Sha256("nothing special")));
            Assert.That(CrashLog.SignatureOf(Array.Empty<byte>()), Is.EqualTo(Sha256("")));
        }

        private static string Sha256(string text)
        {
            using var hash = System.Security.Cryptography.SHA256.Create();
            return Convert.ToHexString(hash.ComputeHash(text.Utf8())).ToLowerInvariant();
        }

        private LicenceFile Store(ISafe? safe)
        {
            var vault = new Vault(Files, safe);
            var file = vault.ReadLicence();
            file.LicenceToken = "eyJ.licence.token";
            file.RefreshToken = "example.refresh.refresh";
            file.Eula = "1.2.0";
            file.Copied = true;
            vault.WriteLicence(file);
            return file;
        }

        /// <summary>A virus scanner has the file open for a moment, or for longer.</summary>
        [Test]
        public void AFileThatIsInUseIsNotADamagedOne()
        {
            Files.Write("licence", "the used token".Utf8());
            Files.Write("licence", "the token".Utf8());
            var refusals = 0;
            var files = new Folder(_path, path =>
            {
                if (refusals == 0 || path.EndsWith(".old", StringComparison.Ordinal)) return File.ReadAllBytes(path);
                refusals -= 1;
                throw new IOException("in use");
            });
            refusals = 3;
            Assert.That(files.Read("licence"), Is.EqualTo("the token".Utf8()));
            refusals = 1000;
            Assert.That(() => files.Read("licence"), Throws.InstanceOf<UnreadableException>());
            Assert.That(files.ReadAny("licence"), Is.EqualTo("the used token".Utf8()), "where that is better than nothing");
            using (new FileStream(At("licence"), FileMode.Open, FileAccess.Read, FileShare.None))
            {
                Assert.That(() => Files.Read("licence"), Throws.InstanceOf<UnreadableException>());
            }

            Assert.That(Files.Read("licence"), Is.EqualTo("the token".Utf8()));
        }
    }

    internal sealed class Safe : ISafe
    {
        private byte[]? _secret;

        /// <summary>False: it is locked, or refuses this build of the game.</summary>
        public bool Works { get; set; } = true;

        public byte[]? Take() => Works || _secret == null ? _secret : throw new UnreadableException();

        public bool Put(byte[] secret)
        {
            if (Works) _secret = secret;
            return Works;
        }
    }

    internal static class JsonBytes
    {
        public static byte[] Bytes(this JsonObject value) => Json.Bytes(value);
    }
}
