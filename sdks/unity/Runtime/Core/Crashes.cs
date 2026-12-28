#nullable enable
using System;
using System.Collections.Generic;
using System.Security.Cryptography;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading.Tasks;

namespace StreamerPaySdk.Core
{
    /// <summary>Notices a crash at the next launch, and reports it if the player says yes (plan 8.6).</summary>
    internal sealed class Crashes
    {
        /// <summary>The most that the server takes (<c>CRASH_LOG_MAX_BYTES</c>). Of a longer log, the end.</summary>
        private const int LogMaxBytes = 5 * 1024 * 1024;
        private const int UploadTimeoutSeconds = 60;

        private readonly GameConfig _config;
        private readonly IDevice _device;
        private readonly Server _server;
        private readonly Licence _licence;
        private readonly Store _store;
        private readonly Errand _errand;

        public Crashes(
            GameConfig config,
            IDevice device,
            Background background,
            Server server,
            Licence licence,
            Store store)
        {
            _config = config;
            _device = device;
            _server = server;
            _licence = licence;
            _store = store;
            _errand = new Errand(device, background);
            // Whoever quits takes this mark away. A game can also die while it loads, or on the screen that
            // asks for an activation: "the game does not start" is what its log is for.
            var died = store.Queue.Run;
            store.Queue.Run = new StoredRun(config.Version, server.Now);
            if (died != null)
            {
                // The engine writes over its last log at the next launch, so it is copied now.
                var log = CrashLog.WithoutHome(CrashLog.End(device.LastLog, LogMaxBytes), device.Home);
                device.Vault.WriteCrashLog(log);
                store.Queue.Crash = new StoredCrash(
                    Request.NewId(),
                    licence.InstallId,
                    died.Version,
                    died.SeenAt,
                    CrashLog.SignatureOf(log));
            }

            store.Save();
            ForgetOld();
        }

        /// <summary>Whether to ask the player for the log.</summary>
        public bool Asks => _store.Queue.Crash?.Agreed == false;

        /// <summary>The player quits, so this run was no crash.</summary>
        public void Quit()
        {
            _store.Queue.Run = null;
            _store.Save();
        }

        public void Answer(bool yes)
        {
            var crash = _store.Queue.Crash;
            if (crash == null) return;
            if (!yes)
            {
                Forget();
                return;
            }

            crash.Agreed = true;
            _store.Save();
        }

        private void Forget()
        {
            _store.Queue.Crash = null;
            _store.Save();
            _device.Vault.WriteCrashLog(null);
        }

        /// <summary>A log waits for 30 days, for the answer or for a connection (Privacy Policy 9.3).</summary>
        private void ForgetOld()
        {
            if (_store.Queue.Crash is { } crash && crash.At < _server.Now - Store.Kept) Forget();
        }

        public void Update()
        {
            var now = _server.Now;
            if (_store.Queue.Run is { } run && Math.Abs(now - run.SeenAt) >= Moment.Minute)
            {
                run.SeenAt = now;
                _store.Save();
            }

            ForgetOld();
            if (_store.Queue.Crash?.Agreed == true && _errand.Ready) _errand.Attempt(Send);
        }

        private async Task<Answer> Send()
        {
            var crash = _store.Queue.Crash!;
            var log = _device.Vault.ReadCrashLog();
            var body = new JsonObject
            {
                ["crash_id"] = crash.Id,
                ["game"] = _config.Game,
                ["install_id"] = crash.InstallId,
                ["platform"] = _config.Platform,
                ["version"] = crash.Version,
                ["occurred_at"] = Moment.Write(crash.At),
                ["signature_hash"] = crash.Signature,
            };
            if (log.Length > 0)
            {
                body["log"] = new JsonObject { ["content_length"] = log.Length, ["content_type"] = "text/plain" };
            }

            // A new key gets a new address, and `crash_id` keeps it one crash.
            var report = new Request(body: body, key: Request.NewId());
            var answer = await _licence.Send(GameApi.ReportCrash, report);
            // A licence that has ended, or is on hold, is no reason to lose the log. Without the token,
            // the install ID is enough.
            var refused = !answer.Ok && !answer.Again;
            if (refused && answer.Code?.StartsWith("licence_", StringComparison.Ordinal) == true)
            {
                answer = await _server.Call(GameApi.ReportCrash, report);
            }

            if (answer.Body?.Url is { } url && !await Put(url, answer.Body.Headers, log)) return Core.Answer.Nobody;
            if (!answer.Again && _store.Queue.Crash == crash) Forget();
            return answer;
        }

        private async Task<bool> Put(string url, IEnumerable<KeyValuePair<string, string>> headers, byte[] log)
        {
            var request = new HttpRequest("PUT", url, UploadTimeoutSeconds, log);
            foreach (var header in headers)
            {
                // The engine sets this one itself, from the body.
                if (header.Key.Equals("content-length", StringComparison.OrdinalIgnoreCase)) continue;
                request.Header(header.Key, header.Value);
            }

            return (await _device.Http.Send(request))?.Ok == true;
        }
    }

    internal static class CrashLog
    {
        private static readonly string[] Signs = { "exception", "error", "fatal", "assert" };

        public static byte[] End(byte[] log, int most)
        {
            if (log.Length <= most) return log;
            var end = new byte[most];
            Buffer.BlockCopy(log, log.Length - most, end, 0, most);
            return end;
        }

        /// <summary>
        /// The log with <c>~</c> for the folder of the player's account and for its name, which is often
        /// that of the person. The game's own folder is in there on Windows, and so in many lines. Paths can
        /// have the name in the form of a web address (<c>%20</c>) or cut short (<c>ANNABE~1</c>), and
        /// Unity's report of a crash has it by itself: <c>UserName: 'Anna Berg'</c>.
        /// </summary>
        public static byte[] WithoutHome(byte[] log, string home)
        {
            var parts = home.Split(new[] { '/', '\\' }, StringSplitOptions.RemoveEmptyEntries);
            if (log.Length == 0 || parts.Length < 2) return log;
            const string separator = @"[\\/]+";
            const string end = @"(?![\p{L}\p{Nd}])";
            var forms = Array.ConvertAll(parts, part => $"(?:{Regex.Escape(part)}|{Regex.Escape(Uri.EscapeDataString(part))})");
            var above = (home[0] == '/' ? separator : "") + string.Join(separator, forms, 0, forms.Length - 1) + separator;
            var name = forms[forms.Length - 1] + end;
            var text = Encoding.UTF8.GetString(log);
            var without = Replace(text, above + name, "~");
            without = Replace(without, above + @"[^\\/\s""']{1,6}~[0-9]+" + end, "~");
            without = Replace(without, "UserName: '[^'\r\n]*'", "UserName: '~'");
            // One letter by itself is hardly a name, but in many lines.
            if (parts[parts.Length - 1].Length > 1) without = Replace(without, @"(?<![\p{L}\p{Nd}])" + name, "~");
            return without == text ? log : Encoding.UTF8.GetBytes(without);
        }

        private static string Replace(string text, string pattern, string by) =>
            Regex.Replace(text, pattern, by, RegexOptions.IgnoreCase | RegexOptions.CultureInvariant);

        /// <summary>
        /// The same for the same crash on every device: a hash of the last line with an error in it, or
        /// else of the last line, without paths, addresses and numbers.
        /// </summary>
        public static string SignatureOf(byte[] log)
        {
            var text = Encoding.UTF8.GetString(log);
            var at = -1;
            foreach (var sign in Signs)
            {
                at = Math.Max(at, text.LastIndexOf(sign, StringComparison.OrdinalIgnoreCase));
            }

            var line = at >= 0 ? LineAt(text, at) : LineAt(text, text.TrimEnd().Length - 1);
            line = Regex.Replace(line, @"(?:[A-Za-z]:[\\/]|\\\\|/)[^\s:*?""<>|]*", "<path>", RegexOptions.CultureInvariant);
            line = Regex.Replace(line, "0[xX][0-9a-fA-F]+|[0-9]+", "<number>", RegexOptions.CultureInvariant);
            using (var hash = new SHA256Managed())
            {
                var hex = new StringBuilder(64);
                foreach (var one in hash.ComputeHash(Encoding.UTF8.GetBytes(line.Trim())))
                {
                    hex.Append(one.ToString("x2", System.Globalization.CultureInfo.InvariantCulture));
                }

                return hex.ToString();
            }
        }

        private static string LineAt(string text, int at)
        {
            if (at < 0) return "";
            var from = text.LastIndexOf('\n', at) + 1;
            var to = text.IndexOf('\n', at);
            return text.Substring(from, (to < 0 ? text.Length : to) - from);
        }
    }
}
