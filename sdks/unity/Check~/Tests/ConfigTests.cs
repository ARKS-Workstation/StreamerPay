using System;
using NUnit.Framework;
using StreamerPaySdk.Core;

namespace StreamerPaySdk.Tests
{
    /// <summary>A build with wrong settings says so at its first start, and not on a player's computer.</summary>
    internal sealed class ConfigTests
    {
        private static readonly PublicKey Test = TestKeys.Public("TEST-release-current");
        private static readonly PublicKey Live = new PublicKey("release-1a2b3c4d5e6f", Test.Modulus, Test.Exponent);

        private static GameConfig Config(
            string api = "https://api.streamerpay.example",
            string game = "horror",
            string platform = "windows",
            string channel = "stable",
            string version = "1.3.0",
            string issuer = "streamerpay",
            PublicKey? key = null,
            bool development = false)
        {
            var keys = new[] { key ?? Live };
            return new GameConfig(api, game, platform, channel, version, issuer, keys, keys, development);
        }

        [Test]
        public void GoodSettingsAreTaken()
        {
            Assert.That(Config().Api, Is.EqualTo("https://api.streamerpay.example"));
            Assert.That(Config("https://api.streamerpay.example/").Api, Is.EqualTo("https://api.streamerpay.example"));
            Assert.That(Config(issuer: "streamerpay-staging", channel: "playtest").Scheme, Is.EqualTo("https"));
        }

        [Test]
        public void OnlyADevelopmentBuildTalksPlainHttpAndTrustsTestKeys()
        {
            Assert.That(() => Config("http://127.0.0.1:4010"), Throws.ArgumentException.With.Message.Contains("https"));
            Assert.That(() => Config(key: Test), Throws.ArgumentException.With.Message.Contains("test key"));
            Assert.That(() => Config("http://127.0.0.1:4010", key: Test, development: true), Throws.Nothing);
        }

        [Test]
        public void EachMistakeIsNamed()
        {
            foreach (var (attempt, word) in new (Func<GameConfig>, string)[]
            {
                (() => Config(""), "address"),
                (() => Config("api.streamerpay.example"), "address"),
                (() => Config("https://api.streamerpay.example/v1"), "path"),
                (() => Config(game: "Horror"), "game ID"),
                (() => Config(platform: "linux"), "linux"),
                (() => Config(channel: "beta"), "channel"),
                (() => Config(version: "1.3"), "major.minor.patch"),
                (() => Config(issuer: "me"), "issuer"),
                (() => Config(key: new PublicKey("release-1a2b3c4d5e6f", "<n>", "AQAB")), "release-1a2b3c4d5e6f"),
                (() => new GameConfig("https://a.example", "horror", "macos", "stable", "1.0.0", "streamerpay", Array.Empty<PublicKey>(), new[] { Live }, false), "licence"),
            })
            {
                Assert.That(() => attempt(), Throws.ArgumentException.With.Message.Contains(word));
            }
        }
    }
}
