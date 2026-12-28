#nullable enable
using System;
using System.Globalization;

namespace StreamerPaySdk.Core
{
    /// <summary>
    /// Moments in time, as milliseconds since 1970, UTC. They are never written the way the player's
    /// system writes them: it may count its years from another one.
    /// </summary>
    internal static class Moment
    {
        public const long Minute = 60_000;
        public const long Day = 24 * 60 * Minute;

        private static readonly DateTime Zero = new DateTime(1970, 1, 1, 0, 0, 0, DateTimeKind.Utc);

        /// <summary>As the contract has it: <c>2027-03-01T18:30:00.000Z</c>.</summary>
        public static string Write(long moment) =>
            ToDate(moment).ToString("yyyy-MM-dd'T'HH:mm:ss.fff'Z'", CultureInfo.InvariantCulture);

        public static long From(DateTime date) => (date.ToUniversalTime() - Zero).Ticks / TimeSpan.TicksPerMillisecond;

        private static DateTime ToDate(long moment)
        {
            // A device's clock can stand anywhere, but no date is outside of these.
            var least = (DateTime.MinValue - Zero).Ticks / TimeSpan.TicksPerMillisecond;
            var most = (DateTime.MaxValue - Zero).Ticks / TimeSpan.TicksPerMillisecond;
            return Zero.AddTicks(Math.Min(Math.Max(moment, least), most) * TimeSpan.TicksPerMillisecond);
        }

        /// <summary>
        /// Reads what the contract calls a <c>Timestamp</c>: UTC, with a <c>Z</c>, and up to nine digits
        /// of a second.
        /// </summary>
        public static long? Read(string? text)
        {
            const string form = "0000-00-00T00:00:00";
            if (text == null || text.Length <= form.Length || text[text.Length - 1] != 'Z') return null;
            for (var i = 0; i < form.Length; i += 1)
            {
                if (form[i] == '0' ? !Shape.IsDigit(text[i]) : text[i] != form[i]) return null;
            }

            var thousandths = 0;
            var digits = text.Length - form.Length - 2;
            if (digits >= 0)
            {
                if (text[form.Length] != '.' || digits < 1 || digits > 9) return null;
                for (var i = 0; i < digits; i += 1)
                {
                    var digit = text[form.Length + 1 + i];
                    if (!Shape.IsDigit(digit)) return null;
                    if (i < 3) thousandths = thousandths * 10 + (digit - '0');
                }

                for (var i = digits; i < 3; i += 1) thousandths *= 10;
            }

            int Part(int from, int length)
            {
                var number = 0;
                for (var i = from; i < from + length; i += 1) number = number * 10 + (text[i] - '0');
                return number;
            }

            var (year, month, day) = (Part(0, 4), Part(5, 2), Part(8, 2));
            var (hour, minute, second) = (Part(11, 2), Part(14, 2), Part(17, 2));
            if (year < 1 || month < 1 || month > 12 || day < 1 || day > DateTime.DaysInMonth(year, month)) return null;
            if (hour > 23 || minute > 59 || second > 59) return null;
            var date = new DateTime(year, month, day, hour, minute, second, thousandths, DateTimeKind.Utc);
            return (date - Zero).Ticks / TimeSpan.TicksPerMillisecond;
        }

        /// <summary>Reads the header <c>Date</c>: <c>Mon, 01 Mar 2027 08:00:00 GMT</c>.</summary>
        public static long? ReadHeader(string? text)
        {
            const DateTimeStyles utc = DateTimeStyles.AssumeUniversal | DateTimeStyles.AdjustToUniversal;
            return DateTime.TryParseExact(text, "r", CultureInfo.InvariantCulture, utc, out var date)
                ? (long?)((date - Zero).Ticks / TimeSpan.TicksPerMillisecond)
                : null;
        }
    }
}
