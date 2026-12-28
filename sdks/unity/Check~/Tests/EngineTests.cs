using System;
using System.IO;
using System.Text;
using System.Threading;
using NUnit.Framework;
using StreamerPaySdk.Core;
using UnityEngine;

namespace StreamerPaySdk.Tests
{
    /// <summary>Of the engine layer, what does not need the engine.</summary>
    internal sealed class EngineTests
    {
        private string _path = "";

        [SetUp]
        public void MakeAPath() =>
            _path = Path.Combine(Path.GetTempPath(), "streamerpay-tests", Path.GetRandomFileName());

        [TearDown]
        public void Clear()
        {
            if (Directory.Exists(_path)) Directory.Delete(_path, recursive: true);
        }

        /// <summary>
        /// On a system without the libraries of Windows or macOS, every call into them fails, as it would
        /// there if one was gone. The file has to take over.
        /// </summary>
        [TestCase(RuntimePlatform.WindowsPlayer)]
        [TestCase(RuntimePlatform.OSXPlayer)]
        public void WithoutTheLibrariesOfTheSystemTheFileTakesOver(RuntimePlatform platform)
        {
            Assume.That(OperatingSystem.IsLinux(), Is.True);
            var folder = new Folder(_path);
            var safe = Safes.For(platform, folder, "horror")!;
            Assert.That(safe.Take(), Is.Null);
            Assert.That(safe.Put(new byte[] { 1, 2, 3 }), Is.False);
            var installId = new Vault(folder, safe).ReadLicence().InstallId;
            Assert.That(new Vault(new Folder(_path), safe).ReadLicence().InstallId, Is.EqualTo(installId));
            var clock = new SteadyClock(platform);
            var before = clock.Seconds;
            Thread.Sleep(20);
            Assert.That(clock.Seconds - before, Is.InRange(0.01, 5));
        }

        [Test]
        public void TheLogOfTheLastRunIsNextToTheOneOfThisRun()
        {
            Directory.CreateDirectory(_path);
            var current = Path.Combine(_path, "Player.log");
            Assert.That(PlayerLog.Previous(current), Is.Empty);
            Assert.That(PlayerLog.Previous(""), Is.Empty);
            Assert.That(PlayerLog.Previous(null), Is.Empty);
            File.WriteAllText(Path.Combine(_path, "Player-prev.log"), new string('a', 7 * 1024 * 1024) + "the end");
            var log = PlayerLog.Previous(current);
            Assert.That(log, Has.Length.EqualTo(6 * 1024 * 1024));
            Assert.That(Encoding.ASCII.GetString(log), Does.EndWith("the end"));
        }
    }
}
