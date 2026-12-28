using System;
using System.Collections.Generic;
using System.Linq;
using NUnit.Framework;
using StreamerPaySdk.Conformance;
using StreamerPaySdk.Core;

namespace StreamerPaySdk.Tests
{
    /// <summary>What no scenario of the conformance suite reaches.</summary>
    internal sealed class ClientTests
    {
        private Computer _pc = new Computer();

        [SetUp]
        public void NewComputer() => _pc = new Computer();

        [TearDown]
        public void Clear() => _pc.Dispose();

        /// <summary>
        /// The licence had ended, and the refund did not get through. The first renewals get no answer, so
        /// the player asks for a code.
        /// </summary>
        private void AsksForACodeWhileTheRenewalIsUnanswered()
        {
            _pc.HasLicence();
            var file = _pc.Device.Vault.ReadLicence();
            file.LicenceToken = null;
            file.Eula = "1.2.0";
            _pc.Device.Vault.WriteLicence(file);
            _pc.ServerGivesCodes().Restart();
            _pc.Client.Licence.Activate();
            _pc.Client.Update();
            Assert.That(_pc.Client.Licence.Codes?.UserCode, Is.EqualTo("WDJB-MJHT"));
        }

        /// <summary>
        /// The player types the code in the same moment in which a renewal gets through. With the exchange,
        /// the server ends every token from before, so the ones that come with it are those that count.
        /// </summary>
        [Test]
        public void TheTokensOfAnActivationAreTakenHoweverLateTheyCome()
        {
            AsksForACodeWhileTheRenewalIsUnanswered();
            _pc.Server.Holds(Computer.Token);
            _pc.Wait(6);
            Assert.That(_pc.Server.Times(Computer.Token), Is.EqualTo(1), "the poll is under way");
            _pc.Server.Says(Computer.Refresh, body => _pc.Tokens(body));
            _pc.Wait(10);
            var renewed = _pc.Client.Licence.Claims?.Id;
            Assert.That(renewed, Is.Not.Null);
            Assert.That(_pc.Client.Licence.Activating, Is.False);

            JsonObject? given = null;
            _pc.Server.Says(Computer.Token, body => given = _pc.Tokens(body));
            _pc.Server.LetGo();
            _pc.Wait(2);
            Assert.That(_pc.Client.Licence.Claims?.Id, Is.Not.Null.And.Not.EqualTo(renewed));
            Assert.That(_pc.Device.Vault.ReadLicence().LicenceToken, Is.EqualTo(given!.Text("licence_token")));
            Assert.That(_pc.Device.Vault.ReadLicence().RefreshToken, Is.EqualTo(given.Text("refresh_token")));
        }

        /// <summary>A code that the server gives just then is not shown, and nobody polls for it.</summary>
        [Test]
        public void ACodeThatComesTooLateIsNotShown()
        {
            AsksForACodeWhileTheRenewalIsUnanswered();
            _pc.Server.Refuses(Computer.Token, "expired_token").Holds(Computer.Codes);
            _pc.Wait(6);
            Assert.That(_pc.Server.Times(Computer.Codes), Is.EqualTo(2), "the next code is under way");
            _pc.Server.Says(Computer.Refresh, body => _pc.Tokens(body));
            _pc.Wait(10);
            var polls = _pc.Server.Times(Computer.Token);
            _pc.Server.LetGo();
            _pc.Wait(60);
            Assert.That(_pc.Client.Licence.Activating, Is.False);
            Assert.That(_pc.Server.Times(Computer.Token), Is.EqualTo(polls));
            Assert.That(_pc.Server.Times(Computer.Codes), Is.EqualTo(2));
        }

        /// <summary>A refresh token works once. Another window of the game may have used it.</summary>
        [Test]
        public void ARenewalTakesTheRefreshTokenThatIsOnTheDisk()
        {
            _pc.HasLicence();
            _pc.Wait(2);
            var file = _pc.Device.Vault.ReadLicence();
            file.RefreshToken = "refresh.of.the.other.window";
            _pc.Device.Vault.WriteLicence(file);
            string? sent = null;
            _pc.Server.Says(Computer.Refresh, body =>
            {
                sent = body.Text("refresh_token");
                return _pc.Tokens(body);
            });
            _pc.Device.Now += 2 * Moment.Day;
            _pc.Wait(2);
            Assert.That(sent, Is.EqualTo("refresh.of.the.other.window"));
        }

        /// <summary>The Keychain is locked when the game starts, and opens again a little later.</summary>
        [Test]
        public void ALicenceThatCannotBeReadForAMomentIsNotLost()
        {
            var safe = new Safe();
            _pc.Dispose();
            _pc = new Computer(safe: safe).HasLicence().ServerGivesCodes();
            var installId = _pc.Client.Licence.InstallId;
            safe.Works = false;
            _pc.Restart();
            _pc.Client.Licence.Activate();
            _pc.Wait(3);
            _pc.Client.Licence.AcceptEula();
            _pc.Wait(3);
            Assert.That(_pc.Client.Licence.Codes, Is.Not.Null, "the player can activate the game anew");
            safe.Works = true;
            _pc.Wait(10);
            Assert.That(_pc.Client.MayPlay, Is.True);
            Assert.That(_pc.Client.Licence.Activating, Is.False);
            Assert.That(_pc.Client.Licence.InstallId, Is.EqualTo(installId));

            // Locked again while the game runs: no renewal goes out with a token that may be used up.
            safe.Works = false;
            _pc.Server.Says(Computer.Refresh, body => _pc.Tokens(body));
            _pc.Device.Now += 2 * Moment.Day;
            _pc.Wait(20);
            Assert.That(_pc.Server.Times(Computer.Refresh), Is.Zero);
            Assert.That(_pc.Client.MayPlay, Is.True);
            safe.Works = true;
            _pc.Restart().Wait(20);
            Assert.That(_pc.Server.Times(Computer.Refresh), Is.EqualTo(1));
            Assert.That(_pc.Client.Licence.InstallId, Is.EqualTo(installId));
        }

        /// <summary>macOS refuses an update of a game that is not signed, for good.</summary>
        [Test]
        public void AfterANewActivationTheFileTakesOverFromASafeThatRefuses()
        {
            var safe = new Safe();
            _pc.Dispose();
            _pc = new Computer(safe: safe).HasLicence().ServerGivesCodes();
            safe.Works = false;
            _pc.Restart();
            _pc.Client.Licence.Activate();
            _pc.Wait(3);
            _pc.Client.Licence.AcceptEula();
            _pc.Server.Says(Computer.Token, body => _pc.Tokens(body));
            _pc.Wait(10);
            var held = _pc.Client.Licence.Claims?.Id;
            Assert.That(held, Is.Not.Null);
            _pc.Restart().Front.Update();
            Assert.That(_pc.Client.Licence.Claims?.Id, Is.EqualTo(held), "each start after that");
            Assert.That(_pc.Front.Ready, Is.True);
        }

        [TestCase("Anna's PC", "Anna's PC")]
        [TestCase("", "Windows PC")]
        [TestCase("   ", "Windows PC")]
        public void TheDeviceHasANameWhateverTheSystemSays(string name, string sent) =>
            Assert.That(DeviceNameFor(name), Is.EqualTo(sent));

        [Test]
        public void ALongDeviceNameIsCutBetweenTwoLetters()
        {
            Assert.That(DeviceNameFor(new string('a', 150)), Has.Length.EqualTo(100));
            Assert.That(DeviceNameFor(new string('a', 99) + "\U0001F600"), Is.EqualTo(new string('a', 99)));
            Assert.That(DeviceNameFor(new string('a', 98) + "\U0001F600 and more"), Is.EqualTo(new string('a', 98) + "\U0001F600"));
        }

        private string? DeviceNameFor(string name)
        {
            string? sent = null;
            _pc.ServerGivesCodes();
            var http = new Listening(_pc.Server, body => sent = body.Text("device_name") ?? sent);
            var device = new NamedDevice(name, _pc.Device, http);
            var licence = new Licence(_pc.Client.Config, device, new Background(_ => { }), new Server("http://127.0.0.1:4010", device), () => false);
            licence.Activate();
            licence.Update();
            return sent;
        }

        [Test]
        public void ChaptersWaitForThirtyDaysAndNoLonger()
        {
            _pc.HasLicence("creator", days: 60);
            _pc.Wait(2);
            Assert.That(_pc.Client.Chapters.Reach("ch1"), Is.True);
            _pc.Device.Now += 31 * Moment.Day;
            Assert.That(_pc.Client.Chapters.Reach("ch2"), Is.True);
            var sent = new List<string?>();
            _pc.Server.Says("events", body =>
            {
                sent.AddRange(body.List("events")!.Cast<JsonObject>().Select(one => one.Text("chapter_id")));
                return new JsonObject { ["results"] = new List<object?>() };
            });
            _pc.Wait(310);
            Assert.That(sent, Is.EqualTo(new[] { "ch2" }));
            Assert.That(_pc.Device.Vault.ReadQueue().Events, Is.Empty);
        }

        /// <summary>In every frame while they wait, so without garbage.</summary>
        [Test]
        public void ChaptersThatWaitCostNothing()
        {
            _pc.HasLicence("creator");
            _pc.Wait(2);
            _pc.Client.Chapters.Reach("ch1");
            _pc.Device.Network = false;
            _pc.Wait(2);
            var before = GC.GetAllocatedBytesForCurrentThread();
            for (var i = 0; i < 1000; i += 1) _pc.Front.Update();
            Assert.That(GC.GetAllocatedBytesForCurrentThread() - before, Is.Zero);
        }

        [Test]
        public void WhatIsNoChapterIdIsRefusedInEveryCopy()
        {
            _pc.HasLicence();
            foreach (var id in new[] { "", "chapter 3", "ch3\n", "kapitel-\u00e5", new string('a', 65) })
            {
                Assert.That(_pc.Client.Chapters.Reach(id), Is.False, id);
            }

            Assert.That(_pc.Client.Chapters.Reach("ch3"), Is.True);
            Assert.That(_pc.Device.Vault.ReadQueue().Events, Is.Empty, "no other copy than a creator's sends one");
        }

        [Test]
        public void AFaultInTheBackgroundIsReportedAndTheGameGoesOn()
        {
            _pc.HasLicence();
            _pc.Server.Says(Computer.Manifest, _ => throw new InvalidOperationException("a fault"));
            _pc.Front.Update();
            Assert.That(_pc.Device.Fault?.Message, Is.EqualTo("a fault"));
            Assert.That(_pc.Client.MayPlay, Is.True);
            Assert.That(_pc.Client.Busy, Is.False);
            _pc.Device.Fault = null;
            _pc.ServerPublishes("1.3.0");
            _pc.Wait(5);
            Assert.That(_pc.Client.Updates.Offer?.Version, Is.EqualTo("1.3.0"), "it tries again, as after no answer");
        }

        private sealed class Listening : IHttp
        {
            private readonly IHttp _http;
            private readonly Action<JsonObject> _hears;

            public Listening(IHttp http, Action<JsonObject> hears)
            {
                _http = http;
                _hears = hears;
            }

            public System.Threading.Tasks.Task<HttpAnswer?> Send(HttpRequest request)
            {
                if (request.Body != null && Json.TryRead(request.Body, out var body)) _hears((JsonObject)body!);
                return _http.Send(request);
            }
        }

        private sealed class NamedDevice : IDevice
        {
            private readonly TestDevice _device;

            public NamedDevice(string name, TestDevice device, IHttp http)
            {
                Name = name;
                _device = device;
                Http = http;
            }

            public string Name { get; }

            public IHttp Http { get; }

            public long Now => _device.Now;

            public double Uptime => _device.Uptime;

            public bool Network => true;

            public byte[] LastLog => _device.LastLog;

            public string Home => _device.Home;

            public Vault Vault => _device.Vault;

            public void OpenUrl(string url) => _device.OpenUrl(url);

            public void Report(Exception fault) => _device.Report(fault);
        }
    }
}
