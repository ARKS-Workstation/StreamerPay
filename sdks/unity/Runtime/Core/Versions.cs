#nullable enable
using System;

namespace StreamerPaySdk.Core
{
    internal static class Versions
    {
        /// <summary>
        /// Orders two versions as SemVer 2.0 does: by their numbers, a pre-release
        /// (<c>1.3.0-early.2</c>) before the release it leads to, and a build label (<c>1.3.0+7</c>) as
        /// no difference. Below 0: the first is older.
        /// </summary>
        public static int Compare(string first, string second)
        {
            Split(first, out var numbers, out var labels);
            Split(second, out var otherNumbers, out var otherLabels);
            for (var i = 0; i < 3; i += 1)
            {
                var order = CompareNumbers(numbers[i], otherNumbers[i]);
                if (order != 0) return order;
            }

            if (labels.Length == 0 || otherLabels.Length == 0)
            {
                return Math.Sign(otherLabels.Length - labels.Length);
            }

            for (var i = 0; i < Math.Min(labels.Length, otherLabels.Length); i += 1)
            {
                var order = CompareLabels(labels[i], otherLabels[i]);
                if (order != 0) return order;
            }

            return Math.Sign(labels.Length - otherLabels.Length);
        }

        private static void Split(string version, out string[] numbers, out string[] labels)
        {
            var plus = version.IndexOf('+');
            if (plus >= 0) version = version.Substring(0, plus);
            var hyphen = version.IndexOf('-');
            labels = hyphen < 0 ? Array.Empty<string>() : version.Substring(hyphen + 1).Split('.');
            numbers = (hyphen < 0 ? version : version.Substring(0, hyphen)).Split('.');
        }

        private static int CompareLabels(string first, string second)
        {
            var (number, otherNumber) = (IsNumber(first), IsNumber(second));
            // Numbers come before words.
            if (number != otherNumber) return number ? -1 : 1;
            return number ? CompareNumbers(first, second) : Math.Sign(string.CompareOrdinal(first, second));
        }

        private static bool IsNumber(string label)
        {
            foreach (var letter in label)
            {
                if (!Shape.IsDigit(letter)) return false;
            }

            return label.Length > 0;
        }

        /// <summary>They may have more digits than any type of number.</summary>
        private static int CompareNumbers(string first, string second)
        {
            first = first.TrimStart('0');
            second = second.TrimStart('0');
            return first.Length == second.Length
                ? Math.Sign(string.CompareOrdinal(first, second))
                : Math.Sign(first.Length - second.Length);
        }
    }
}
