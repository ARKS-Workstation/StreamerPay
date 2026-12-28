#nullable enable
using System;
using System.Collections.Generic;

namespace StreamerPaySdk.Core
{
    /// <summary>What is built into a game (<c>docs/sdk-integration-checklist.md</c>, the settings).</summary>
    internal sealed class GameConfig
    {
        /// <summary>
        /// Refuses settings with a mistake in them, and says which. <paramref name="development"/>: a
        /// development build may talk to the test server, which has no HTTPS, and trust the TEST keys,
        /// whose private halves are published. No other build does either.
        /// </summary>
        public GameConfig(
            string api,
            string game,
            string platform,
            string channel,
            string version,
            string issuer,
            IReadOnlyCollection<PublicKey> licenceKeys,
            IReadOnlyCollection<PublicKey> releaseKeys,
            bool development)
        {
            var address = Shape.WebAddress(api);
            if (address == null || address.PathAndQuery != "/")
            {
                throw new ArgumentException("The API address is an https address without a path.");
            }

            if (address.Scheme != Uri.UriSchemeHttps && !development)
            {
                throw new ArgumentException("A release build needs an https address for the API.");
            }

            if (!Shape.IsGame(game)) throw new ArgumentException("The game ID is not one, such as \"horror\".");
            if (platform != "windows" && platform != "macos") throw new ArgumentException($"There are no builds for {platform}.");
            if (channel != "stable" && channel != "playtest" && channel != "early")
            {
                throw new ArgumentException("The channel is \"stable\", \"playtest\" or \"early\".");
            }

            if (!Shape.IsVersion(version))
            {
                throw new ArgumentException($"The version has to be major.minor.patch, such as 1.3.0. It is \"{version}\".");
            }

            if (!Shape.IsIssuer(issuer)) throw new ArgumentException("The issuer is not one, such as \"streamerpay\".");
            Api = api.TrimEnd('/');
            Scheme = address.Scheme;
            Game = game;
            Platform = platform;
            Channel = channel;
            Version = version;
            Issuer = issuer;
            LicenceKeys = Trust(licenceKeys, "licence", development);
            ReleaseKeys = Trust(releaseKeys, "release", development);
        }

        /// <summary>Where the API is, without a slash at the end.</summary>
        public string Api { get; }

        /// <summary><c>https</c>, but for the test server.</summary>
        public string Scheme { get; }

        public string Game { get; }

        /// <summary><c>windows</c> or <c>macos</c>.</summary>
        public string Platform { get; }

        public string Channel { get; }

        /// <summary>The version this build is.</summary>
        public string Version { get; }

        /// <summary>The <c>iss</c> a licence token must have.</summary>
        public string Issuer { get; }

        public TrustedKeys LicenceKeys { get; }

        public TrustedKeys ReleaseKeys { get; }

        private static TrustedKeys Trust(IReadOnlyCollection<PublicKey> keys, string purpose, bool development)
        {
            if (keys.Count == 0) throw new ArgumentException($"There is no public {purpose} key.");
            foreach (var key in keys)
            {
                if (!development && key.Id.StartsWith("TEST-", StringComparison.Ordinal))
                {
                    throw new ArgumentException($"{key.Id} is a published test key. A release build must not trust it.");
                }
            }

            return new TrustedKeys(keys);
        }
    }
}
