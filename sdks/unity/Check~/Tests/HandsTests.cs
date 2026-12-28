using System.Linq;
using NUnit.Framework;
using StreamerPaySdk.Core;

namespace StreamerPaySdk.Tests
{
    /// <summary>Keyboard, mouse and controller on the screens (design 8.4), whatever the engine calls them.</summary>
    internal sealed class HandsTests
    {
        private const string Sony = "DualSense Wireless Controller";
        private Hands _hands = new Hands();

        [SetUp]
        public void OpenAScreen()
        {
            _hands = new Hands();
            _hands.Read(default, true);
        }

        [Test]
        public void AStickMakesOneStepForEachPush()
        {
            var steps = new[] { 0f, 0.4f, 0.6f, 1f, 0.45f, 0.7f, 0.1f, 0.9f, -1f, -0.2f, 0f };
            Assert.That(
                steps.Select(stick => _hands.Read(new Raw { PadStick = stick }, true).Move),
                Is.EqualTo(new[] { 0, 0, -1, 0, 0, 0, 0, -1, 1, 0, 0 }));
        }

        [Test]
        public void AKeyThatIsHeldDownMakesOneStep()
        {
            var down = new Raw { Down = true };
            Assert.That(_hands.Read(down, true).Move, Is.EqualTo(1));
            Assert.That(_hands.Read(down, true).Move, Is.Zero);
            Assert.That(_hands.Read(default, true).Move, Is.Zero);
            Assert.That(_hands.Read(new Raw { Up = true }, true).Move, Is.EqualTo(-1));
        }

        /// <summary>The player runs through the game with the stick when a screen comes up.</summary>
        [Test]
        public void WhatWasHeldWhenTheScreenCameUpDoesNotCount()
        {
            _hands.Read(default, false);
            var running = new Raw { PadStick = -1, PointerX = 700, PointerY = 300 };
            var did = _hands.Read(running, true);
            Assert.That(did.Move, Is.Zero);
            Assert.That(did.Pointed, Is.False);
            Assert.That(_hands.Read(running, true).Move, Is.Zero);
            _hands.Read(new Raw { PointerX = 700, PointerY = 300 }, true);
            Assert.That(_hands.Read(running, true).Move, Is.EqualTo(1));
        }

        /// <summary>It would accept the licence agreement, or send the log of a crash.</summary>
        [Test]
        public void AltAndEnterSwitchTheFullScreenAndConfirmNothing()
        {
            Assert.That(_hands.Read(new Raw { Enter = true, Alt = true }, true).Confirmed, Is.False);
            Assert.That(_hands.Read(new Raw { Enter = true }, true).Confirmed, Is.True);
            Assert.That(_hands.Read(new Raw { PadSouth = true, Alt = true }, true).Confirmed, Is.True);
        }

        [Test]
        public void OutsideOfTheScreensOnlyTheKeyOfTheBadgeCounts()
        {
            var did = _hands.Read(new Raw { BadgeKey = true, Enter = true, Down = true, Click = true, Wheel = 1 }, false);
            Assert.That(did.BadgeKey, Is.True);
            Assert.That(did.Confirmed || did.Clicked || did.Move != 0 || did.Scrolled != 0, Is.False);
        }

        [Test]
        public void TheControlsAreThoseUsedLast()
        {
            _hands.Read(new Raw { PadSouth = true, Pad = Sony }, true);
            Assert.That(_hands.Controls, Is.EqualTo(Controls.PlayStation));
            _hands.Read(new Raw { Pad = Sony }, true);
            Assert.That(_hands.Controls, Is.EqualTo(Controls.PlayStation), "nothing was used in this frame");
            _hands.Read(new Raw { Up = true, PadStick = 1, Pad = Sony }, true);
            Assert.That(_hands.Controls, Is.EqualTo(Controls.Keyboard), "the older system has W and S in the axis of the stick");
            _hands.Read(new Raw { PadStick = -0.8f, Pad = "Xbox Controller" }, true);
            Assert.That(_hands.Controls, Is.EqualTo(Controls.Xbox));
            _hands.Read(new Raw { Click = true }, true);
            Assert.That(_hands.Controls, Is.EqualTo(Controls.Keyboard));
        }

        [Test]
        public void TheLongTextScrollsWithTheWheelTheKeysAndTheRightStick()
        {
            float Scrolled(Raw raw)
            {
                raw.Seconds = 0.1f;
                return _hands.Read(raw, true).Scrolled;
            }

            Assert.That(Scrolled(new Raw { Wheel = -120 }), Is.EqualTo(60), "one notch, however much a system calls it");
            Assert.That(Scrolled(new Raw { Wheel = 1 }), Is.EqualTo(-60));
            Assert.That(Scrolled(new Raw { PageDown = true }), Is.EqualTo(90).Within(0.01));
            Assert.That(Scrolled(new Raw { PadScroll = -1 }), Is.EqualTo(90).Within(0.01));
            Assert.That(Scrolled(new Raw { PadScroll = 0.2f }), Is.Zero);
        }

        [TestCase("Xbox Wireless Controller", true, false)]
        [TestCase(Sony, false, true)]
        [TestCase(null, true, false)]
        public void AButtonThatOnlyHasANumberIsTheRightOne(string? pad, bool firstIsSouth, bool secondIsSouth)
        {
            Assert.That(Hands.ByNumber(pad, true, false, false).South, Is.EqualTo(firstIsSouth));
            Assert.That(Hands.ByNumber(pad, false, true, false).South, Is.EqualTo(secondIsSouth));
            Assert.That(Hands.ByNumber(pad, false, true, false).East, Is.EqualTo(!secondIsSouth));
            Assert.That(Hands.ByNumber(pad, false, false, true).East, Is.EqualTo(secondIsSouth));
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
    }
}
