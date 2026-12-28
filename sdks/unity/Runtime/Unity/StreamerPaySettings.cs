#nullable enable
using System;
using System.Collections.Generic;
using UnityEngine;

namespace StreamerPaySdk
{
    /// <summary>
    /// One of our public keys, as <c>packages/config/signing-keys.json</c> lists it. There is no private
    /// key that a game ever needs.
    /// </summary>
    public sealed class StreamerPayKey
    {
        /// <param name="kid">The ID of the key.</param>
        /// <param name="n">Its modulus.</param>
        /// <param name="e">Its exponent.</param>
        public StreamerPayKey(string kid, string n, string e = "AQAB")
        {
            Kid = kid;
            N = n;
            E = e;
        }

        /// <summary>The ID of the key.</summary>
        public string Kid { get; }

        /// <summary>Its modulus.</summary>
        public string N { get; }

        /// <summary>Its exponent.</summary>
        public string E { get; }
    }

    /// <summary>A corner of the screen.</summary>
    public enum BadgeCorner
    {
        /// <summary>At the top on the left.</summary>
        TopLeft,

        /// <summary>At the top on the right.</summary>
        TopRight,

        /// <summary>At the bottom on the left.</summary>
        BottomLeft,

        /// <summary>At the bottom on the right.</summary>
        BottomRight,
    }

    /// <summary>What is built into a game. The README has them all in a table.</summary>
    public sealed class StreamerPaySettings
    {
        /// <summary>Where our API is, without a path. A release build takes nothing but <c>https</c>.</summary>
        public string Api { get; set; } = "";

        /// <summary>The permanent ID of the game, such as <c>horror</c>.</summary>
        public string Game { get; set; } = "";

        /// <summary><c>streamerpay</c>, or <c>streamerpay-staging</c> for staging.</summary>
        public string Issuer { get; set; } = "streamerpay";

        /// <summary>Which releases this build follows: <c>stable</c>, <c>playtest</c> or <c>early</c>.</summary>
        public string Channel { get; set; } = "stable";

        /// <summary>
        /// The version of this build, such as <c>1.3.0</c>: the one that goes to <c>release-cli</c>. It is
        /// the "Version" of the Player settings unless you set another one.
        /// </summary>
        public string Version { get; set; } = Application.version;

        /// <summary>The current and the next public key for licences.</summary>
        public List<StreamerPayKey> LicenceKeys { get; } = new List<StreamerPayKey>();

        /// <summary>The current and the next public key for releases.</summary>
        public List<StreamerPayKey> ReleaseKeys { get; } = new List<StreamerPayKey>();

        /// <summary>
        /// Where your HUD leaves room for the badge of a creator copy. The streamer can choose another
        /// corner in the dashboard.
        /// </summary>
        public BadgeCorner BadgeCorner { get; set; } = BadgeCorner.BottomLeft;

        /// <summary>
        /// Hides the badge and shows it again: a function key or a letter, F8 unless your game uses that.
        /// </summary>
        public KeyCode BadgeKey { get; set; } = KeyCode.F8;
    }
}
