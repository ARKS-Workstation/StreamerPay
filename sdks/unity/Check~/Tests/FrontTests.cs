using System;
using System.Linq;
using NUnit.Framework;
using StreamerPaySdk.Core;

namespace StreamerPaySdk.Tests
{
    /// <summary>
    /// Which screen comes when, what is on it, and what its buttons do (M3a.30, M3a.31; design 8.4).
    /// </summary>
    internal sealed class FrontTests
    {
        private Computer _pc = new Computer();

        [SetUp]
        public void NewComputer() => _pc = new Computer();

        [TearDown]
        public void Clear() => _pc.Dispose();

        [Test]
        public void ANewInstallAsksForTheAgreementFirstAndThenShowsItsCode()
        {
            _pc.ServerGivesCodes();
            _pc.Front.Update();
            Assert.That(_pc.Title, Is.EqualTo("Game Licence"));
            Assert.That(_pc.Front.Page!.Text, Does.Contain("version 1.2.0"));
            Assert.That(_pc.Front.Page.Address, Is.EqualTo("127.0.0.1:4010/terms/game-licence"));
            _pc.Press("Read it in the browser");
            Assert.That(_pc.Device.Opened, Is.EqualTo(new[] { "http://127.0.0.1:4010/terms/game-licence" }));
            _pc.Wait(20);
            Assert.That(_pc.Server.Times(Computer.Token), Is.Zero, "no poll before the player has accepted");

            _pc.Press("Accept");
            Assert.That(_pc.Title, Is.EqualTo("Activate this computer"));
            Assert.That(_pc.Front.Page!.Code, Is.EqualTo("WDJB-MJHT"));
            Assert.That(_pc.Front.Page.Address, Is.EqualTo("127.0.0.1:4010/activate"));
            Assert.That(_pc.Front.Page.Text, Is.EqualTo("Sign in on your phone or computer and type this code."));
            _pc.Press("Open the page here");
            Assert.That(_pc.Device.Opened.Last(), Is.EqualTo("http://127.0.0.1:4010/activate"));

            string? accepted = null;
            _pc.Server.Says(Computer.Token, body =>
            {
                accepted = body.Text("eula_version");
                return _pc.Tokens(body);
            });
            Assert.That(_pc.Front.Ready, Is.False);
            _pc.Wait(10);
            Assert.That(accepted, Is.EqualTo("1.2.0"));
            Assert.That(_pc.Front.Ready, Is.True);
            Assert.That(_pc.Front.Page, Is.Null);
            Assert.That(_pc.Client.Playtime.Playing, Is.True, "the session begins with the main menu");
        }

        [Test]
        public void AnActivatedGameIsReadyInItsFirstFrameWhateverTheServerDoes()
        {
            _pc.HasLicence();
            _pc.Front.Update();
            Assert.That(_pc.Front.Ready, Is.True);
            Assert.That(_pc.Server.Times(Computer.Codes), Is.Zero);
        }

        /// <summary>It runs in every frame of the game, and garbage makes a game stutter.</summary>
        [Test]
        public void AFrameInWhichNothingHappensLeavesNoGarbage()
        {
            _pc.HasLicence("creator").ServerHasBadge();
            _pc.Front.InMenu = true;
            _pc.Wait(5);
            _pc.Server.Asked.Clear();
            var before = GC.GetAllocatedBytesForCurrentThread();
            for (var i = 0; i < 1000; i += 1) _pc.Front.Update();
            Assert.That(GC.GetAllocatedBytesForCurrentThread() - before, Is.Zero);
            Assert.That(_pc.Server.Asked, Is.Empty);
        }

        [Test]
        public void NothingIsPressedBeforeThePlayerCouldReadIt()
        {
            _pc.ServerGivesCodes();
            _pc.Front.Update();
            _pc.Front.Confirm();
            _pc.Front.Update();
            Assert.That(_pc.Title, Is.EqualTo("Game Licence"));
            _pc.Device.Pass(0.6);
            _pc.Front.Confirm();
            _pc.Front.Update();
            Assert.That(_pc.Title, Is.EqualTo("Activate this computer"));
        }

        [Test]
        public void ANoIsSaidAndThereIsANewCode()
        {
            _pc.ServerGivesCodes();
            _pc.Press("Accept");
            _pc.Server.Refuses(Computer.Token, "access_denied");
            _pc.Wait(6);
            Assert.That(_pc.Title, Is.EqualTo("That request was turned down"));
            _pc.Wait(60);
            Assert.That(_pc.Server.Times(Computer.Codes), Is.EqualTo(1), "it does not start again by itself");
            _pc.Press("Get a new code");
            _pc.Wait(3);
            Assert.That(_pc.Title, Is.EqualTo("Activate this computer"));
        }

        [Test]
        public void AWrongDateIsNamedAsTheReason()
        {
            _pc.ServerGivesCodes();
            _pc.Press("Accept");
            _pc.Server.Says(Computer.Token, body => _pc.Tokens(body));
            _pc.Device.Now += 31 * Moment.Day;
            _pc.Wait(6);
            Assert.That(_pc.Title, Is.EqualTo("Check this computer's date"));
            _pc.Device.Now -= 31 * Moment.Day;
            _pc.Press("Try again");
            _pc.Wait(10);
            Assert.That(_pc.Front.Ready, Is.True);
        }

        [Test]
        public void ALicenceThatIsNotOursIsNoReasonToBlameTheDate()
        {
            _pc.ServerGivesCodes();
            _pc.Press("Accept");
            _pc.Server.Says(Computer.Token, _ => _pc.Tokens(new JsonObject { ["install_id"] = Request.NewId() }));
            _pc.Wait(6);
            Assert.That(_pc.Title, Is.EqualTo("The activation didn't work"));
        }

        [Test]
        public void WithoutAConnectionItSaysSoAndGoesOnByItself()
        {
            _pc.Device.Network = false;
            _pc.ServerGivesCodes();
            _pc.Wait(5);
            Assert.That(_pc.Title, Is.EqualTo("Connect to the internet"));
            Assert.That(_pc.Buttons, Is.EqualTo("Quit game"));
            _pc.Device.Network = true;
            _pc.Wait(2);
            Assert.That(_pc.Title, Is.EqualTo("Game Licence"));
        }

        [Test]
        public void WhenNobodyAnswersThePlayerDoesNotHaveToWaitForTheNextTry()
        {
            _pc.Wait(130);
            Assert.That(_pc.Title, Is.EqualTo("Can't reach StreamerPay"));
            _pc.ServerGivesCodes();
            _pc.Press("Try again now");
            _pc.Wait(3);
            Assert.That(_pc.Title, Is.EqualTo("Game Licence"));
        }

        [Test]
        public void WhenTheOfflineTimeIsOverItAsksForAConnectionAndNotForAnActivation()
        {
            _pc.HasLicence(days: 0.01);
            _pc.Device.Network = false;
            _pc.Device.Now += Moment.Day;
            _pc.Restart();
            _pc.Wait(5);
            Assert.That(_pc.Title, Is.EqualTo("Go online once"));
            Assert.That(_pc.Front.Ready, Is.False);
            _pc.Server.Says(Computer.Refresh, body => _pc.Tokens(body));
            _pc.Device.Network = true;
            _pc.Wait(2);
            Assert.That(_pc.Front.Ready, Is.True);
            Assert.That(_pc.Server.Times(Computer.Codes), Is.Zero);
        }

        [Test]
        public void ACopyOnHoldSaysSoInsteadOfWaitingForEver()
        {
            _pc.HasLicence(days: 0.01);
            _pc.Device.Now += Moment.Day;
            _pc.Server.Refuses(Computer.Refresh, "licence_suspended", 403);
            _pc.Restart();
            _pc.Wait(5);
            Assert.That(_pc.Title, Is.EqualTo("This copy is on hold"));
            _pc.Server.Says(Computer.Refresh, body => _pc.Tokens(body));
            _pc.Press("Try again");
            _pc.Wait(3);
            Assert.That(_pc.Front.Ready, Is.True);
        }

        [Test]
        public void AnEndedLicenceIsTriedOnceMoreBeforeItAsksForAnActivation()
        {
            _pc.HasLicence();
            var file = _pc.Device.Vault.ReadLicence();
            file.LicenceToken = null;
            _pc.Device.Vault.WriteLicence(file);
            _pc.ServerGivesCodes().Server.Refuses(Computer.Refresh, "licence_ended", 403);
            _pc.Restart();
            _pc.Wait(2);
            Assert.That(_pc.Title, Is.EqualTo("Game Licence"));
            Assert.That(_pc.Server.Asked.IndexOf(Computer.Refresh), Is.LessThan(_pc.Server.Asked.IndexOf(Computer.Codes)));
            // The refund has failed.
            _pc.Server.Says(Computer.Refresh, body => _pc.Tokens(body));
            _pc.Restart();
            _pc.Wait(2);
            Assert.That(_pc.Front.Ready, Is.True);
        }

        [Test]
        public void ACrashIsAskedAboutBeforeAnythingElse()
        {
            _pc.ServerGivesCodes();
            _pc.Wait(5);
            _pc.Device.LastLog = "FATAL".Utf8();
            _pc.Launch();
            _pc.Wait(5);
            Assert.That(_pc.Title, Is.EqualTo("The game stopped without warning"));
            _pc.Front.Back();
            _pc.Wait(5);
            Assert.That(_pc.Title, Is.EqualTo("The game stopped without warning"), "leaving is no answer");
            _pc.Press("Don't send it");
            Assert.That(_pc.Client.Crashes.Asks, Is.False);
            Assert.That(_pc.Device.Vault.ReadCrashLog(), Is.Empty);
            Assert.That(_pc.Title, Is.EqualTo("Game Licence"));
            Assert.That(_pc.Server.Times("crashes"), Is.Zero);
        }

        [Test]
        public void AnUpdateIsOfferedInAMenuAndNeverDuringPlay()
        {
            _pc.HasLicence().ServerPublishes("1.3.0").ServerHasDownload();
            _pc.Wait(5);
            Assert.That(_pc.Front.Page, Is.Null);
            _pc.Front.InMenu = true;
            _pc.Wait();
            Assert.That(_pc.Title, Is.EqualTo("Update ready: v1.3.0"));
            Assert.That(_pc.Front.Page!.Notes, Is.EqualTo("The door opens again."));
            Assert.That(_pc.Buttons, Is.EqualTo("Download | Later"));
            _pc.Front.InMenu = false;
            _pc.Wait();
            Assert.That(_pc.Front.Page, Is.Null);
            _pc.Front.InMenu = true;
            _pc.Press("Download");
            Assert.That(_pc.Device.Opened, Is.EqualTo(new[] { "http://127.0.0.1:4010/file" }));
            Assert.That(_pc.Buttons, Is.EqualTo("Download again | Quit game | Later"));
            _pc.Front.Back();
            _pc.Wait(60);
            Assert.That(_pc.Front.Page, Is.Null, "\"Later\" holds until the next start");
        }

        [Test]
        public void ARequiredUpdateLeavesNoWayAroundIt()
        {
            _pc.HasLicence().ServerPublishes("1.3.0", required: true);
            _pc.Front.InMenu = true;
            _pc.Wait(2);
            Assert.That(_pc.Front.Page!.Text, Is.EqualTo("This version is no longer supported. Download v1.3.0 to keep playing."));
            Assert.That(_pc.Buttons, Is.EqualTo("Download | Quit game"));
            _pc.Front.Back();
            _pc.Wait();
            Assert.That(_pc.Title, Is.EqualTo("Update ready: v1.3.0"));
            _pc.Press("Download");
            Assert.That(_pc.Front.Page!.Text, Does.StartWith("We couldn't get the download."));
            _pc.Press("Quit game");
            Assert.That(_pc.Front.WantsToQuit, Is.True);
        }

        [TestCase("steam://run/1")]
        [TestCase("file:///C:/Windows/System32/calc.exe")]
        [TestCase("https://127.0.0.1:4010/file")]
        public void ADownloadThatIsNoAddressOfOursDoesNotOpen(string url)
        {
            _pc.HasLicence().ServerPublishes("1.3.0").ServerHasDownload(url);
            _pc.Front.InMenu = true;
            _pc.Wait(2);
            _pc.Press("Download");
            Assert.That(_pc.Device.Opened, Is.Empty);
        }

        [Test]
        public void TheEndOfALicenceAndOfTheOfflineTimeAreSaidOnceInAMenu()
        {
            _pc.HasLicence(days: 2.5);
            _pc.Device.Network = false;
            _pc.Front.InMenu = true;
            _pc.Wait(2);
            Assert.That(_pc.Front.Page!.Text, Does.StartWith("Your offline time is over in 2 days."));
            _pc.Press("OK");
            _pc.Wait(5);
            Assert.That(_pc.Front.Page, Is.Null);

            _pc.Device.Network = true;
            _pc.Server.Refuses(Computer.Manifest, "licence_ended", 403).Refuses(Computer.Refresh, "licence_ended", 403);
            _pc.Wait(10);
            Assert.That(_pc.Title, Is.EqualTo("This copy has ended"));
            _pc.Press("OK");
            _pc.Wait(5);
            Assert.That(_pc.Front.Page, Is.Null);
            Assert.That(_pc.Client.Playtime.Playing, Is.True);
        }

        [Test]
        public void ACreatorCanSwitchTheBadgeWithoutAKeyboard()
        {
            _pc.HasLicence("creator").ServerHasBadge();
            _pc.Wait(2);
            Assert.That(_pc.Client.ShownBadge?.Code, Is.EqualTo("MAYA"));
            _pc.Front.OpenBadgeSettings();
            _pc.Press("Hide the badge");
            Assert.That(_pc.Client.ShownBadge, Is.Null);
            Assert.That(_pc.Front.Focus, Is.Zero);
            _pc.Press("Show the badge");
            Assert.That(_pc.Client.ShownBadge, Is.Not.Null);
            _pc.Press("Done");
            Assert.That(_pc.Front.Page, Is.Null);
        }

        [Test]
        public void NoOtherCopyHasABadgeOrSettingsForIt()
        {
            _pc.HasLicence("review").ServerHasBadge();
            _pc.Wait(2);
            _pc.Front.OpenBadgeSettings();
            _pc.Wait();
            Assert.That(_pc.Client.ShownBadge, Is.Null);
            Assert.That(_pc.Front.Page, Is.Null);
            Assert.That(_pc.Server.Times(Computer.Badge), Is.Zero);
        }

        [Test]
        public void TheFocusStaysOnThePageAndFollowsThePointer()
        {
            _pc.ServerGivesCodes();
            _pc.Wait();
            var front = _pc.Front;
            Assert.That(front.Focus, Is.Zero);
            front.Move(-1);
            Assert.That(front.Focus, Is.Zero);
            for (var i = 0; i < 9; i += 1) front.Move(1);
            Assert.That(front.Focus, Is.EqualTo(2));
            front.Point(1);
            Assert.That(front.Focus, Is.EqualTo(1));
            front.Point(7);
            front.Point(-1);
            Assert.That(front.Focus, Is.EqualTo(1));
        }

        [TestCase("Xbox Wireless Controller", "A", "B")]
        [TestCase("Controller (XBOX 360 For Windows)", "A", "B")]
        [TestCase("DualSense Wireless Controller", "\u2715", "\u25EF")]
        [TestCase("Wireless Controller", "\u2715", "\u25EF")]
        [TestCase("Sony Interactive Entertainment DUALSHOCK\u00AE4", "\u2715", "\u25EF")]
        [TestCase("", "A", "B")]
        public void TheGlyphsAreThoseOfTheController(string name, string confirm, string back)
        {
            Assert.That(Glyphs.Confirm(Glyphs.Of(name)), Is.EqualTo(confirm));
            Assert.That(Glyphs.Back(Glyphs.Of(name)), Is.EqualTo(back));
        }

        /// <summary>The rules of design 9.1 that a machine can check.</summary>
        [Test]
        public void TheWordsKeepTheRulesOfTheHouse()
        {
            var pages = new[]
            {
                Pages.Crash(), Pages.GettingCode(), Pages.TurnedDown(), Pages.WrongDate(), Pages.Failed(), Pages.NoNetwork(),
                Pages.NobodyAnswers(), Pages.Checking(), Pages.OnHold(), Pages.OfflineTimeOver(), Pages.OfflineTimeEnds(0),
                Pages.OfflineTimeEnds(1), Pages.OfflineTimeEnds(2), Pages.LicenceOver(), Pages.Badge(true, "F8"), Pages.Badge(false, "F8"),
            };
            foreach (var page in pages)
            {
                Assert.That(page.Buttons, Is.Not.Empty, page.Title);
                var words = page.Title + " " + page.Text + " " + string.Join(" ", page.Buttons.Select(one => one.Label));
                Assert.That(words, Does.Not.Contain("!").And.Not.Contain("$").And.Not.Contain("\u2014"), page.Title);
                Assert.That(words, Does.Not.Contain("server").And.Not.Contain("token").And.Not.Contain("entitlement"), page.Title);
            }
        }
    }
}
