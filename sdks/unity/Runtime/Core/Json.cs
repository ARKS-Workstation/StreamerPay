#nullable enable
using System;
using System.Collections;
using System.Collections.Generic;
using System.Globalization;
using System.Text;

namespace StreamerPaySdk.Core
{
    /// <summary>
    /// JSON (RFC 8259), read strictly, without reflection: IL2CPP leaves out code that only
    /// reflection finds. A value is null, a <c>bool</c>, a <c>double</c>, a <c>string</c>, a
    /// <c>List&lt;object?&gt;</c> or a <see cref="JsonObject"/>. No number of the contract is above
    /// 2^53, up to where a double is exact.
    /// </summary>
    internal static class Json
    {
        /// <summary>Whoever stands on the way can answer too: depth must not end the game.</summary>
        private const int MaxDepth = 32;

        private static readonly UTF8Encoding Utf8 = new UTF8Encoding(false, true);

        /// <summary>False if the bytes are no JSON, or no UTF-8.</summary>
        public static bool TryRead(byte[] utf8, out object? value)
        {
            value = null;
            try
            {
                return TryRead(Utf8.GetString(utf8), out value);
            }
            catch (DecoderFallbackException)
            {
                return false;
            }
        }

        public static bool TryRead(string text, out object? value)
        {
            var reader = new Reader(text);
            return reader.Whole(out value);
        }

        public static byte[] Bytes(object? value) => Encoding.UTF8.GetBytes(Write(value));

        public static string Write(object? value)
        {
            var text = new StringBuilder();
            Append(text, value);
            return text.ToString();
        }

        private static void Append(StringBuilder text, object? value)
        {
            switch (value)
            {
                case null:
                    text.Append("null");
                    break;
                case bool flag:
                    text.Append(flag ? "true" : "false");
                    break;
                case string words:
                    AppendText(text, words);
                    break;
                case int number:
                    text.Append(number.ToString(CultureInfo.InvariantCulture));
                    break;
                case long number:
                    text.Append(number.ToString(CultureInfo.InvariantCulture));
                    break;
                case double number when number == Math.Floor(number) && Math.Abs(number) < 1L << 53:
                    text.Append(((long)number).ToString(CultureInfo.InvariantCulture));
                    break;
                case double number:
                    text.Append(number.ToString("R", CultureInfo.InvariantCulture));
                    break;
                case IDictionary<string, object?> fields:
                {
                    var separator = '{';
                    foreach (var field in fields)
                    {
                        text.Append(separator);
                        AppendText(text, field.Key);
                        text.Append(':');
                        Append(text, field.Value);
                        separator = ',';
                    }

                    text.Append(separator == '{' ? "{}" : "}");
                    break;
                }

                case IEnumerable items:
                {
                    var separator = '[';
                    foreach (var item in items)
                    {
                        text.Append(separator);
                        Append(text, item);
                        separator = ',';
                    }

                    text.Append(separator == '[' ? "[]" : "]");
                    break;
                }

                default:
                    throw new ArgumentException($"JSON has no {value.GetType().Name}");
            }
        }

        private static void AppendText(StringBuilder text, string words)
        {
            text.Append('"');
            for (var i = 0; i < words.Length; i += 1)
            {
                var letter = words[i];
                if (letter == '"' || letter == '\\')
                {
                    text.Append('\\').Append(letter);
                }
                else if (char.IsHighSurrogate(letter) && i + 1 < words.Length && char.IsLowSurrogate(words[i + 1]))
                {
                    text.Append(letter).Append(words[i + 1]);
                    i += 1;
                }
                else if (letter < ' ' || char.IsSurrogate(letter))
                {
                    text.Append("\\u").Append(((int)letter).ToString("x4", CultureInfo.InvariantCulture));
                }
                else
                {
                    text.Append(letter);
                }
            }

            text.Append('"');
        }

        private sealed class Reader
        {
            private readonly string _text;
            private int _at;

            public Reader(string text)
            {
                _text = text;
                // A byte order mark is no part of the text.
                if (text.Length > 0 && text[0] == '\uFEFF') _at = 1;
            }

            private char Next => _at < _text.Length ? _text[_at] : '\0';

            public bool Whole(out object? value)
            {
                if (!Value(0, out value)) return false;
                Skip();
                return _at == _text.Length;
            }

            private void Skip()
            {
                while (Next == ' ' || Next == '\n' || Next == '\r' || Next == '\t') _at += 1;
            }

            private bool Take(char expected)
            {
                Skip();
                if (_at >= _text.Length || _text[_at] != expected) return false;
                _at += 1;
                return true;
            }

            private bool Value(int depth, out object? value)
            {
                value = null;
                Skip();
                switch (Next)
                {
                    case '{':
                        return depth < MaxDepth && Fields(depth + 1, out value);
                    case '[':
                        return depth < MaxDepth && Items(depth + 1, out value);
                    case '"':
                        var read = Words(out var words);
                        value = words;
                        return read;
                    case 't':
                        value = true;
                        return Word("true");
                    case 'f':
                        value = false;
                        return Word("false");
                    case 'n':
                        return Word("null");
                    default:
                        return Number(out value);
                }
            }

            private bool Word(string word)
            {
                if (string.CompareOrdinal(_text, _at, word, 0, word.Length) != 0) return false;
                _at += word.Length;
                return true;
            }

            private bool Fields(int depth, out object? value)
            {
                var fields = new JsonObject();
                value = fields;
                _at += 1;
                if (Take('}')) return true;
                do
                {
                    Skip();
                    if (Next != '"' || !Words(out var name) || !Take(':')) return false;
                    if (!Value(depth, out var field)) return false;
                    fields[name] = field;
                }
                while (Take(','));
                return Take('}');
            }

            private bool Items(int depth, out object? value)
            {
                var items = new List<object?>();
                value = items;
                _at += 1;
                if (Take(']')) return true;
                do
                {
                    if (!Value(depth, out var item)) return false;
                    items.Add(item);
                }
                while (Take(','));
                return Take(']');
            }

            private bool Words(out string words)
            {
                words = "";
                var text = new StringBuilder();
                for (_at += 1; _at < _text.Length; _at += 1)
                {
                    var letter = _text[_at];
                    if (letter == '"')
                    {
                        _at += 1;
                        words = text.ToString();
                        return true;
                    }

                    if (letter < ' ') return false;
                    if (letter == '\\' && !Escape(out letter)) return false;
                    text.Append(letter);
                }

                return false;
            }

            /// <summary>Leaves off at the last letter of the escape.</summary>
            private bool Escape(out char letter)
            {
                _at += 1;
                letter = Next;
                switch (letter)
                {
                    case '"':
                    case '\\':
                    case '/':
                        return true;
                    case 'b':
                        letter = '\b';
                        return true;
                    case 'f':
                        letter = '\f';
                        return true;
                    case 'n':
                        letter = '\n';
                        return true;
                    case 'r':
                        letter = '\r';
                        return true;
                    case 't':
                        letter = '\t';
                        return true;
                    case 'u':
                        var code = 0;
                        for (var i = 0; i < 4; i += 1)
                        {
                            _at += 1;
                            var digit = Shape.HexDigit(Next);
                            if (digit < 0) return false;
                            code = code * 16 + digit;
                        }

                        letter = (char)code;
                        return true;
                    default:
                        return false;
                }
            }

            private bool Number(out object? value)
            {
                value = null;
                var from = _at;
                if (Next == '-') _at += 1;
                if (Next == '0') _at += 1;
                else if (!Digits()) return false;
                var whole = true;
                if (Next == '.')
                {
                    whole = false;
                    _at += 1;
                    if (!Digits()) return false;
                }

                if (Next == 'e' || Next == 'E')
                {
                    whole = false;
                    _at += 1;
                    if (Next == '+' || Next == '-') _at += 1;
                    if (!Digits()) return false;
                }

                var digits = _text.Substring(from, _at - from);
                if (whole && digits.Length <= 18)
                {
                    value = (double)long.Parse(digits, CultureInfo.InvariantCulture);
                    return true;
                }

                if (!double.TryParse(digits, NumberStyles.Float, CultureInfo.InvariantCulture, out var number)) return false;
                value = number;
                return !double.IsInfinity(number);
            }

            private bool Digits()
            {
                var from = _at;
                while (Next >= '0' && Next <= '9') _at += 1;
                return _at > from;
            }
        }
    }

    /// <summary>An object in JSON. What is not there, or of another type, is null.</summary>
    internal sealed class JsonObject : Dictionary<string, object?>
    {
        public JsonObject()
            : base(StringComparer.Ordinal)
        {
        }

        public string? Text(string name) => TryGetValue(name, out var value) ? value as string : null;

        public double? Number(string name) => TryGetValue(name, out var value) ? value as double? : null;

        /// <summary>A whole number, from this one on.</summary>
        public double? Whole(string name, double least) =>
            Number(name) is { } number && number == Math.Floor(number) && number >= least ? number : null;

        public bool? Flag(string name) => TryGetValue(name, out var value) ? value as bool? : null;

        public JsonObject? Object(string name) => TryGetValue(name, out var value) ? value as JsonObject : null;

        public List<object?>? List(string name) => TryGetValue(name, out var value) ? value as List<object?> : null;

        /// <summary>Whether it is there, and is null.</summary>
        public bool IsNull(string name) => TryGetValue(name, out var value) && value == null;
    }
}
