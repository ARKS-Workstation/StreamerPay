using System.Collections.Generic;
using System.Text;
using NUnit.Framework;
using StreamerPaySdk.Core;

namespace StreamerPaySdk.Tests
{
    /// <summary>JSON, times and versions: what the contract says, on every player's system.</summary>
    internal sealed class FormTests
    {
        [TestCase("{\"a\":[1,-2.5,1e3,true,false,null,\"x\"]}", "{\"a\":[1,-2.5,1000,true,false,null,\"x\"]}")]
        [TestCase(" [ ] ", "[]")]
        [TestCase("{}", "{}")]
        [TestCase("9007199254740991", "9007199254740991")]
        [TestCase("\"\\u00e5\\n\\\"\\\\\\/\"", "\"\u00e5\\u000a\\\"\\\\/\"")]
        [TestCase("\"\\ud83d\\ude00\"", "\"\ud83d\ude00\"")]
        [TestCase("\"\\ud83d\"", "\"\\ud83d\"")]
        [TestCase("{\"a\":1,\"a\":2}", "{\"a\":2}")]
        public void JsonIsRead(string text, string written)
        {
            Assert.That(Json.TryRead(text, out var value), Is.True);
            Assert.That(Json.Write(value), Is.EqualTo(written));
        }

        [TestCase("")]
        [TestCase("{")]
        [TestCase("{\"a\":1,}")]
        [TestCase("[1,]")]
        [TestCase("[01]")]
        [TestCase("[1.]")]
        [TestCase("[.5]")]
        [TestCase("[+1]")]
        [TestCase("[1e]")]
        [TestCase("[NaN]")]
        [TestCase("'a'")]
        [TestCase("{a:1}")]
        [TestCase("\"a\nb\"")]
        [TestCase("\"\\x\"")]
        [TestCase("\"\\u12g4\"")]
        [TestCase("\"open")]
        [TestCase("true false")]
        [TestCase("<html>")]
        [TestCase("1e999")]
        public void WhatIsNoJsonIsRefused(string text) => Assert.That(Json.TryRead(text, out _), Is.False);

        [Test]
        public void JsonThatWouldEndTheGameIsRefused()
        {
            Assert.That(Json.TryRead(new string('[', 200_000), out _), Is.False);
            Assert.That(Json.TryRead(new byte[] { (byte)'"', 0xC3, 0x28, (byte)'"' }, out _), Is.False);
            Assert.That(Json.TryRead(new byte[] { 0xEF, 0xBB, 0xBF, (byte)'1' }, out var one), Is.True);
            Assert.That(one, Is.EqualTo(1.0));
        }

        // The Hijri calendar, the Buddhist one, a comma in numbers, and another letter for a small I.
        [Test]
        public void TimesAndNumbersAreTheSameOnEverySystem([Values("ar-SA", "th-TH", "sv-SE", "tr-TR")] string culture)
        {
            var before = System.Globalization.CultureInfo.CurrentCulture;
            System.Globalization.CultureInfo.CurrentCulture = new System.Globalization.CultureInfo(culture);
            try
            {
                const string moment = "2027-03-01T18:30:00.250Z";
                var time = Moment.Read(moment)!.Value;
                Assert.That(time, Is.EqualTo(1803925800250));
                Assert.That(Moment.Write(time), Is.EqualTo(moment));
                Assert.That(Moment.ReadHeader("Mon, 01 Mar 2027 18:30:00 GMT"), Is.EqualTo(time - 250));
                Assert.That(Json.Write(new List<object?> { 1.5, -12L }), Is.EqualTo("[1.5,-12]"));
                Assert.That(Json.TryRead("1.5", out var number) && (double)number! == 1.5, Is.True);
                Assert.That("in c:/users/ISI/game".Utf8().WithoutHome(@"C:\Users\ISI"), Is.EqualTo("in ~/game".Utf8()));
            }
            finally
            {
                System.Globalization.CultureInfo.CurrentCulture = before;
            }
        }

        [TestCase("2027-03-01T18:30:00Z", 1803925800000)]
        [TestCase("2027-03-01T18:30:00.1Z", 1803925800100)]
        [TestCase("2027-03-01T18:30:00.123456789Z", 1803925800123)]
        [TestCase("1970-01-01T00:00:00Z", 0)]
        public void ATimestampIsRead(string text, long moment) => Assert.That(Moment.Read(text), Is.EqualTo(moment));

        [TestCase("2027-03-01T18:30:00")]
        [TestCase("2027-03-01T18:30:00+01:00")]
        [TestCase("2027-03-01 18:30:00Z")]
        [TestCase("2027-02-30T18:30:00Z")]
        [TestCase("2027-13-01T18:30:00Z")]
        [TestCase("2027-03-01T24:30:00Z")]
        [TestCase("2027-03-01T18:30:00.Z")]
        [TestCase("2027-03-01T18:30:00.1234567890Z")]
        [TestCase("2027-03-01T18:30:00Z\n")]
        [TestCase("\u0662027-03-01T18:30:00Z")]
        [TestCase("")]
        [TestCase(null)]
        public void WhatIsNoTimestampIsRefused(string? text) => Assert.That(Moment.Read(text), Is.Null);

        [Test]
        public void NoClockOfADeviceIsOutOfBounds()
        {
            Assert.That(Moment.Write(long.MinValue / 20_000), Does.StartWith("0001-01-01"));
            Assert.That(Moment.Write(long.MaxValue / 20_000), Does.StartWith("9999-12-31"));
        }

        [TestCase("1.2.0", "1.10.0", -1)]
        [TestCase("1.3.0", "1.3.0", 0)]
        [TestCase("2.0.0", "1.9.9", 1)]
        [TestCase("1.3.0-early.2", "1.3.0", -1)]
        [TestCase("1.3.0-early.2", "1.3.0-early.10", -1)]
        [TestCase("1.3.0-early", "1.3.0-early.1", -1)]
        [TestCase("1.3.0-1", "1.3.0-early", -1)]
        [TestCase("1.3.0-b", "1.3.0-a", 1)]
        [TestCase("1.3.0+7", "1.3.0+8", 0)]
        [TestCase("01.3.0", "1.3.0", 0)]
        [TestCase("1.99999999999999999999999.0", "1.100000000000000000000000.0", -1)]
        public void VersionsAreOrdered(string first, string second, int order)
        {
            Assert.That(Versions.Compare(first, second), Is.EqualTo(order));
            Assert.That(Versions.Compare(second, first), Is.EqualTo(-order));
        }

        [TestCase("1.3.0", true)]
        [TestCase("1.3.0-early.2", true)]
        [TestCase("1.3.0+7", true)]
        [TestCase("1.3", false)]
        [TestCase("1.3.0.1", false)]
        [TestCase("v1.3.0", false)]
        [TestCase("1.3.0-", false)]
        [TestCase("1.3.0\n", false)]
        [TestCase("1.3.0 beta", false)]
        [TestCase("\u0661.3.0", false)]
        public void OnlyAVersionIsOne(string text, bool isOne) => Assert.That(Shape.IsVersion(text), Is.EqualTo(isOne));

        [TestCase("https://api.example", true)]
        [TestCase("http://127.0.0.1:4010", true)]
        [TestCase("file:///etc/passwd", false)]
        [TestCase("/etc/passwd", false)]
        [TestCase("steam://run/1", false)]
        [TestCase("javascript:alert(1)", false)]
        [TestCase("api.example", false)]
        [TestCase(null, false)]
        public void OnlyAWebAddressIsOpened(string? text, bool isOne) =>
            Assert.That(Shape.IsWebAddress(text), Is.EqualTo(isOne));
    }

    internal static class Texts
    {
        public static byte[] Utf8(this string text) => Encoding.UTF8.GetBytes(text);

        public static byte[] WithoutHome(this byte[] log, string home) => CrashLog.WithoutHome(log, home);
    }
}
