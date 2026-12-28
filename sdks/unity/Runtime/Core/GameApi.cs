#nullable enable
using System;
using System.Collections.Generic;

namespace StreamerPaySdk.Core
{
    /// <summary>
    /// One operation of the game API (<c>packages/api-contract</c>). <c>Read</c> gives the answer, or
    /// null if it does not have the shape of the contract: then it is not from us, whatever its status.
    /// </summary>
    internal sealed class Operation<TAnswer>
        where TAnswer : class
    {
        public Operation(string method, string path, Func<JsonObject, TAnswer?> read)
        {
            Method = method;
            Path = "/v1/game/" + path;
            Read = read;
        }

        public string Method { get; }

        /// <summary>With <c>{}</c> where the ID of the game or the session stands.</summary>
        public string Path { get; }

        public Func<JsonObject, TAnswer?> Read { get; }
    }

    internal static class GameApi
    {
        public static readonly Operation<DeviceCodes> CreateDeviceCode =
            new Operation<DeviceCodes>("POST", "device-codes", DeviceCodes.Read);

        public static readonly Operation<Tokens> ExchangeDeviceCode =
            new Operation<Tokens>("POST", "token", Tokens.Read);

        public static readonly Operation<Tokens> RefreshLicence =
            new Operation<Tokens>("POST", "token/refresh", Tokens.Read);

        public static readonly Operation<SignedManifest> GetManifest =
            new Operation<SignedManifest>("GET", "{}/manifest", SignedManifest.Read);

        public static readonly Operation<Download> CreateDownload =
            new Operation<Download>("POST", "{}/downloads", Download.Read);

        public static readonly Operation<PlaySession> StartSession =
            new Operation<PlaySession>("POST", "sessions", PlaySession.Read);

        public static readonly Operation<PlaySession> SendHeartbeat =
            new Operation<PlaySession>("POST", "sessions/{}/heartbeat", PlaySession.Read);

        public static readonly Operation<PlaySession> EndSession =
            new Operation<PlaySession>("POST", "sessions/{}/end", PlaySession.Read);

        public static readonly Operation<Results> UploadOfflineSessions =
            new Operation<Results>("POST", "sessions/batch", Results.Read);

        public static readonly Operation<Results> SendEvents =
            new Operation<Results>("POST", "events", Results.Read);

        public static readonly Operation<CrashTaken> ReportCrash =
            new Operation<CrashTaken>("POST", "crashes", CrashTaken.Read);

        public static readonly Operation<BadgeSettings> GetCreatorBadge =
            new Operation<BadgeSettings>("GET", "creator-badge", BadgeSettings.Read);

        public static readonly Operation<BadgeEvents> GetCreatorBadgeEvents =
            new Operation<BadgeEvents>("GET", "creator-badge/events", BadgeEvents.Read);
    }

    /// <summary>The licence agreement in force.</summary>
    internal sealed class Eula
    {
        private Eula(string version, string url)
        {
            Version = version;
            Url = url;
        }

        public string Version { get; }

        /// <summary>The page to read it on.</summary>
        public string Url { get; }

        public static Eula? Read(JsonObject? said)
        {
            var (version, url) = (said?.Text("version"), said?.Text("url"));
            return Shape.IsName(version) && Shape.IsWebAddress(url) ? new Eula(version!, url!) : null;
        }
    }

    /// <summary>The start of an activation (<c>DeviceCodeResponse</c>).</summary>
    internal sealed class DeviceCodes
    {
        private DeviceCodes(string deviceCode, string userCode, string page, double expiresIn, double interval, Eula eula)
        {
            DeviceCode = deviceCode;
            UserCode = userCode.Substring(0, 4) + "-" + userCode.Substring(4);
            Page = page;
            ExpiresIn = expiresIn;
            Interval = interval;
            Eula = eula;
        }

        /// <summary>The secret that the game polls with. Never to be shown.</summary>
        public string DeviceCode { get; }

        /// <summary>What the player types, in two groups of four.</summary>
        public string UserCode { get; }

        /// <summary>Where the player types it: <c>verification_uri</c>.</summary>
        public string Page { get; }

        public double ExpiresIn { get; }

        public double Interval { get; }

        public Eula Eula { get; }

        public static DeviceCodes? Read(JsonObject said)
        {
            var (deviceCode, userCode) = (said.Text("device_code"), said.Text("user_code"));
            var (page, eula) = (said.Text("verification_uri"), Eula.Read(said.Object("eula")));
            var (expiresIn, interval) = (said.Whole("expires_in", 1), said.Whole("interval", 1));
            var shaped = Shape.IsOpaque(deviceCode)
                && Shape.IsUserCode(userCode)
                && Shape.IsWebAddress(page)
                && expiresIn != null
                && interval != null
                && eula != null;
            return shaped
                ? new DeviceCodes(deviceCode!, userCode!, page!, expiresIn!.Value, interval!.Value, eula!)
                : null;
        }
    }

    /// <summary>A licence token and the refresh token that goes with it (<c>TokenResponse</c>).</summary>
    internal sealed class Tokens
    {
        private Tokens(string licence, string refresh)
        {
            Licence = licence;
            Refresh = refresh;
        }

        public string Licence { get; }

        public string Refresh { get; }

        public static Tokens? Read(JsonObject said)
        {
            var (licence, refresh) = (said.Text("licence_token"), said.Text("refresh_token"));
            var shaped = said.Text("token_type") == "Bearer"
                && licence != null
                && licence.Length <= LicenceTokens.MaxLength
                && Shape.IsOpaque(refresh)
                && said.Whole("expires_in", 1) != null;
            return shaped ? new Tokens(licence!, refresh!) : null;
        }
    }

    /// <summary>A release manifest and its signature, nothing of it checked yet.</summary>
    internal sealed class SignedManifest
    {
        private SignedManifest(string payload, string signature, string keyId)
        {
            Payload = payload;
            Signature = signature;
            KeyId = keyId;
        }

        /// <summary>In standard base64, as the signature.</summary>
        public string Payload { get; }

        public string Signature { get; }

        public string KeyId { get; }

        public static SignedManifest? Read(JsonObject said)
        {
            var (payload, signature) = (said.Text("payload_b64"), said.Text("sig_b64"));
            var key = said.Text("key_id");
            return payload?.Length <= 65_536 && signature?.Length <= 2048 && Shape.IsKeyId(key)
                ? new SignedManifest(payload!, signature!, key!)
                : null;
        }
    }

    /// <summary>Where a build is, for some minutes (<c>DownloadResponse</c>).</summary>
    internal sealed class Download
    {
        private Download(Uri url)
        {
            Url = url;
        }

        public Uri Url { get; }

        public static Download? Read(JsonObject said)
        {
            var shaped = Moment.Read(said.Text("expires_at")) != null
                && Shape.IsText(said.Text("file_name"), 1, 255)
                && said.Whole("size", 1) != null
                && Shape.IsSha256(said.Text("sha256"));
            return shaped && Shape.WebAddress(said.Text("url")) is { } url ? new Download(url) : null;
        }
    }

    /// <summary>A session as the server has it. The game only needs to know that it does.</summary>
    internal sealed class PlaySession
    {
        private static readonly PlaySession Known = new PlaySession();

        public static PlaySession? Read(JsonObject said)
        {
            var shaped = Shape.IsUuid(said.Text("session_id"))
                && Moment.Read(said.Text("started_at")) != null
                && said.Whole("last_seq", 0) != null
                && (said.IsNull("ended_at") || Moment.Read(said.Text("ended_at")) != null);
            return shaped ? Known : null;
        }
    }

    /// <summary>
    /// The answer to a batch. Whatever it says of each item, none is sent again. The reasons in it may
    /// become more, so nothing but the list itself is looked at.
    /// </summary>
    internal sealed class Results
    {
        private static readonly Results Taken = new Results();

        public static Results? Read(JsonObject said) => said.List("results") == null ? null : Taken;
    }

    /// <summary>The answer to a crash report (<c>CrashReportResponse</c>).</summary>
    internal sealed class CrashTaken
    {
        private CrashTaken(string? url, IReadOnlyList<KeyValuePair<string, string>> headers)
        {
            Url = url;
            Headers = headers;
        }

        /// <summary>Where to put the log. Null if nobody wants it.</summary>
        public string? Url { get; }

        /// <summary>To be sent with it, exactly as they are.</summary>
        public IReadOnlyList<KeyValuePair<string, string>> Headers { get; }

        public static CrashTaken? Read(JsonObject said)
        {
            var headers = new List<KeyValuePair<string, string>>();
            if (!Shape.IsUuid(said.Text("crash_id"))) return null;
            if (said.IsNull("upload")) return new CrashTaken(null, headers);
            var upload = said.Object("upload");
            var url = upload?.Text("url");
            var shaped = upload?.Text("method") == "PUT"
                && Shape.IsWebAddress(url)
                && Moment.Read(upload.Text("expires_at")) != null;
            if (!shaped || !(upload!.Object("headers") is { } named)) return null;
            foreach (var header in named)
            {
                if (!(header.Value is string value)) return null;
                headers.Add(new KeyValuePair<string, string>(header.Key, value));
            }

            return new CrashTaken(url, headers);
        }
    }

    /// <summary>The badge as the streamer has set it. Its words come from the server, all of them.</summary>
    internal sealed class BadgeSettings
    {
        private BadgeSettings(JsonObject said)
        {
            Enabled = said.Flag("enabled") == true;
            Text = said.Text("text")!;
            Label = said.Text("label")!;
            Code = said.Text("code") ?? "";
            Site = said.Text("site")!;
            Tag = said.Text("tag")!;
            Position = said.Text("position");
            Size = said.Text("size")!;
            Opacity = (int)said.Number("opacity")!.Value;
            SaleFlash = said.Flag("sale_flash") == true;
            Said = said;
        }

        public bool Enabled { get; }

        /// <summary>The whole line.</summary>
        public string Text { get; }

        /// <summary>The word before the code.</summary>
        public string Label { get; }

        public string Code { get; }

        public string Site { get; }

        /// <summary>Tells viewers that the streamer earns from it. Never to be left out.</summary>
        public string Tag { get; }

        /// <summary>Null until the streamer has picked a corner.</summary>
        public string? Position { get; }

        /// <summary><c>S</c>, <c>M</c> or <c>L</c>.</summary>
        public string Size { get; }

        /// <summary>Of the panel, in percent. The text is always opaque.</summary>
        public int Opacity { get; }

        public bool SaleFlash { get; }

        /// <summary>As it came, for the device to keep.</summary>
        public JsonObject Said { get; }

        public static BadgeSettings? Read(JsonObject? said)
        {
            if (said == null) return null;
            var (code, position, size) = (said.Text("code"), said.Text("position"), said.Text("size"));
            var corner = position == "top_left"
                || position == "top_right"
                || position == "bottom_left"
                || position == "bottom_right";
            var shaped = said.Flag("enabled") != null
                && said.Flag("sale_flash") != null
                && Shape.IsText(said.Text("text"), 1, 200)
                && Shape.IsText(said.Text("label"), 1, 40)
                && (said.IsNull("code") || Shape.IsCreatorCode(code))
                && Shape.IsText(said.Text("site"), 1, 100)
                && Shape.IsText(said.Text("tag"), 1, 20)
                && (said.IsNull("position") || corner)
                && (size == "S" || size == "M" || size == "L")
                && said.Whole("opacity", 80) <= 100;
            return shaped ? new BadgeSettings(said) : null;
        }
    }

    /// <summary>The sales since the last question, without a word about any of them.</summary>
    internal sealed class BadgeEvents
    {
        private BadgeEvents(string cursor, double interval, bool any)
        {
            Cursor = cursor;
            Interval = interval;
            Any = any;
        }

        /// <summary>Goes back with the next question.</summary>
        public string Cursor { get; }

        /// <summary>Seconds until that one.</summary>
        public double Interval { get; }

        public bool Any { get; }

        public static BadgeEvents? Read(JsonObject said)
        {
            var (cursor, interval, events) = (said.Text("cursor"), said.Whole("interval", 1), said.List("events"));
            if (!Shape.IsMark(cursor) || interval == null || events == null) return null;
            foreach (var one in events)
            {
                var shaped = one is JsonObject sale
                    && Shape.IsMark(sale.Text("id"))
                    && Shape.IsGame(sale.Text("game"))
                    && Moment.Read(sale.Text("occurred_at")) != null
                    && sale.Flag("test") != null;
                if (!shaped) return null;
            }

            return new BadgeEvents(cursor!, interval.Value, events.Count > 0);
        }
    }
}
