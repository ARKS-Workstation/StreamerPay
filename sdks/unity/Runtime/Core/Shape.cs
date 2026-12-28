#nullable enable
using System;

namespace StreamerPaySdk.Core
{
    /// <summary>
    /// The forms that the contract gives its texts (<c>packages/api-contract</c>). Written out by hand:
    /// in .NET, <c>$</c> lets a line break through, and <c>\d</c> takes the digits of every script.
    /// </summary>
    internal static class Shape
    {
        /// <summary>Consonants only (<c>USER_CODE_ALPHABET</c>).</summary>
        private const string UserCodeLetters = "BCDFGHJKLMNPQRSTVWXZ";

        public static bool IsDigit(char letter) => letter >= '0' && letter <= '9';

        private static bool IsSmall(char letter) => letter >= 'a' && letter <= 'z';

        private static bool IsCapital(char letter) => letter >= 'A' && letter <= 'Z';

        private static bool IsLetterOrDigit(char letter) =>
            IsSmall(letter) || IsCapital(letter) || IsDigit(letter);

        /// <summary>What the digit stands for, or -1 if it is none.</summary>
        public static int HexDigit(char letter)
        {
            if (IsDigit(letter)) return letter - '0';
            if (letter >= 'a' && letter <= 'f') return letter - 'a' + 10;
            if (letter >= 'A' && letter <= 'F') return letter - 'A' + 10;
            return -1;
        }

        private static bool Every(string? text, int least, int most, Func<char, bool> allowed)
        {
            if (text == null || text.Length < least || text.Length > most) return false;
            foreach (var letter in text)
            {
                if (!allowed(letter)) return false;
            }

            return true;
        }

        public static bool IsUuid(string? text)
        {
            if (text == null || text.Length != 36) return false;
            for (var i = 0; i < text.Length; i += 1)
            {
                var hyphen = i == 8 || i == 13 || i == 18 || i == 23;
                if (hyphen ? text[i] != '-' : HexDigit(text[i]) < 0) return false;
            }

            return true;
        }

        public static bool IsSha256(string? text) =>
            Every(text, 64, 64, letter => IsDigit(letter) || (letter >= 'a' && letter <= 'f'));

        public static bool IsGame(string? text) =>
            Every(text, 2, 40, letter => IsSmall(letter) || IsDigit(letter) || letter == '-') && IsSmall(text![0]);

        public static bool IsKeyId(string? text) =>
            Every(text, 1, 64, letter => IsLetterOrDigit(letter) || letter == '_' || letter == '.' || letter == '-');

        /// <summary>The versions of the licence agreement and the names of chapters look the same.</summary>
        public static bool IsName(string? text) => IsKeyId(text);

        /// <summary>A secret that goes back to the server as it came.</summary>
        public static bool IsOpaque(string? text) =>
            Every(
                text,
                16,
                512,
                letter => IsLetterOrDigit(letter) || letter == '.' || letter == '_' || letter == '~' || letter == '-');

        public static bool IsUserCode(string? text) =>
            Every(text, 8, 8, letter => UserCodeLetters.IndexOf(letter) >= 0);

        public static bool IsCreatorCode(string? text) =>
            Every(text, 3, 20, letter => IsCapital(letter) || IsDigit(letter) || letter == '_');

        /// <summary>The cursor and the events of the badge.</summary>
        public static bool IsMark(string? text) =>
            Every(text, 1, 64, letter => IsLetterOrDigit(letter) || letter == '_' || letter == '-');

        /// <summary><c>1.3.0</c>, with an optional suffix: <c>1.3.0-early.2</c>, <c>1.3.0+7</c>.</summary>
        public static bool IsVersion(string? text)
        {
            if (text == null || text.Length > 64) return false;
            var at = 0;
            for (var part = 0; part < 3; part += 1)
            {
                if (part > 0)
                {
                    if (at >= text.Length || text[at] != '.') return false;
                    at += 1;
                }

                var from = at;
                while (at < text.Length && IsDigit(text[at])) at += 1;
                if (at == from) return false;
            }

            if (at == text.Length) return true;
            if (text[at] != '-' && text[at] != '+') return false;
            return Every(
                text.Substring(at + 1),
                1,
                64,
                letter => IsLetterOrDigit(letter) || letter == '.' || letter == '-');
        }

        /// <summary>The <c>iss</c> of a licence token.</summary>
        public static bool IsIssuer(string? text)
        {
            const string company = "streamerpay";
            if (text == company) return true;
            return text != null
                && text.StartsWith(company + "-", StringComparison.Ordinal)
                && Every(text.Substring(company.Length + 1), 1, 64, IsSmall);
        }

        /// <summary>At least one, and at most this many, of what a reader calls a character.</summary>
        public static bool IsText(string? text, int least, int most)
        {
            if (text == null) return false;
            var count = 0;
            foreach (var letter in text)
            {
                if (!char.IsLowSurrogate(letter)) count += 1;
            }

            return count >= least && count <= most;
        }

        /// <summary>An address that a browser opens. Another kind could start a program.</summary>
        public static bool IsWebAddress(string? text) => WebAddress(text) != null;

        public static Uri? WebAddress(string? text) =>
            Uri.TryCreate(text, UriKind.Absolute, out var address)
            && (address.Scheme == Uri.UriSchemeHttps || address.Scheme == Uri.UriSchemeHttp)
                ? address
                : null;

        /// <summary>Standard base64, written the one right way, so no two texts give the same bytes.</summary>
        public static byte[]? FromBase64(string? text)
        {
            if (string.IsNullOrEmpty(text) || text!.Length % 4 != 0) return null;
            byte[] bytes;
            try
            {
                bytes = Convert.FromBase64String(text);
            }
            catch (FormatException)
            {
                return null;
            }

            return Convert.ToBase64String(bytes) == text ? bytes : null;
        }

        /// <summary>The same for base64url without padding, as a JWT has it.</summary>
        public static byte[]? FromBase64Url(string? text)
        {
            if (!Every(text, 1, 8192, letter => IsLetterOrDigit(letter) || letter == '-' || letter == '_')) return null;
            var padding = new string('=', (4 - text!.Length % 4) % 4);
            return FromBase64(text.Replace('-', '+').Replace('_', '/') + padding);
        }
    }
}
