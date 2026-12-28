#nullable enable
using System;
using System.Threading.Tasks;

namespace StreamerPaySdk.Core
{
    /// <summary>Why the last activation came to nothing.</summary>
    internal enum Trouble
    {
        None,

        /// <summary>Somebody chose "That's not me" on the activation page.</summary>
        TurnedDown,

        /// <summary>
        /// The device's clock is so far ahead that a new licence token has run out by it already.
        /// </summary>
        WrongDate,

        /// <summary>Anything else. A new activation may work.</summary>
        Failed,
    }

    /// <summary>
    /// The licence of this install (plan 8.3): activating it, checking its token, and renewing that in
    /// the background. A token that holds is all it takes to play, so no server is asked for that.
    /// <para>
    /// It ends when the server says so for good: the copy was refunded or withdrawn, or the device was
    /// removed. Nobody is stopped in the middle of play for that. The game says it in a menu, forgets
    /// the token on the disk, and asks for an activation once the session is over.
    /// </para>
    /// </summary>
    internal sealed class Licence
    {
        private const double Hour = 3600;
        private const double Day = 24 * Hour;

        /// <summary>From here on, a player without a connection is asked to go online once.</summary>
        private const double NearTheEnd = 3 * Day;

        /// <summary>Seconds between two tries to read what could not be read at the start.</summary>
        private const double ReadAgainEvery = 5;

        /// <summary>The longest wait between two polls when nobody answers them.</summary>
        private const double LongestPollWait = 60;

        private readonly GameConfig _config;
        private readonly IDevice _device;
        private readonly Server _server;
        private readonly Func<bool> _playing;
        private readonly Errand _ask;
        private readonly Errand _poll;
        private readonly Errand _renew;

        /// <summary>As it was on the disk when it was last read or written.</summary>
        private LicenceFile _file;

        private string? _token;

        /// <summary>The key for the next device code, while the player wants one.</summary>
        private string? _wanted;
        private Activation? _activation;

        /// <summary>The refresh token that is being exchanged, and the key for that.</summary>
        private string? _exchanged;
        private string? _exchangeKey;

        /// <summary>Whether there is a refresh token that nobody has refused.</summary>
        private bool _renewable;

        /// <summary>Why the server did not take the licence token, though it holds.</summary>
        private string? _doubt;
        private bool _serversDown;
        private double _readAgainAt;

        public Licence(GameConfig config, IDevice device, Background background, Server server, Func<bool> playing)
        {
            _config = config;
            _device = device;
            _server = server;
            _playing = playing;
            _ask = new Errand(device, background);
            _poll = new Errand(device, background);
            _renew = new Errand(device, background);
            _file = device.Vault.ReadLicence();
            Open();
        }

        /// <summary>Goes by what the file says.</summary>
        private void Open()
        {
            _token = _file.LicenceToken;
            Claims = _token == null ? null : Read(_token, 0);
            _renewable = _file.RefreshToken != null;
        }

        /// <summary>
        /// Another window of the game may have changed the file. Or it could not be read before, and can be
        /// now: then this is the install that the game really is.
        /// </summary>
        private void ReadAgain()
        {
            _readAgainAt = _device.Uptime + ReadAgainEvery;
            var stoodIn = _device.Vault.StandsIn;
            _file = _device.Vault.ReadLicence();
            if (!stoodIn || _device.Vault.StandsIn) return;
            Open();
            if (_activation != null) StartAgain();
        }

        public string InstallId => _file.InstallId;

        /// <summary>What the token says, once its signature is checked. It may have run out.</summary>
        public LicenceClaims? Claims { get; private set; }

        /// <summary>
        /// The server has said that this licence is over. The session that is running may finish. A menu
        /// says that the game will ask for an activation afterwards.
        /// </summary>
        public bool Over { get; private set; }

        public Trouble Trouble { get; private set; }

        /// <summary>Whether an activation is under way, with a code or on its way to one.</summary>
        public bool Activating => _wanted != null || _activation != null;

        /// <summary>Whether it gets no code because nobody answers.</summary>
        public bool Unanswered => _wanted != null && _ask.Failures > 0;

        /// <summary>
        /// Whether a renewal may still bring a licence, so that it is too early to ask for an activation.
        /// </summary>
        public bool MayBeRenewed => _renewable;

        /// <summary>Whether the server has not answered a renewal.</summary>
        public bool RenewalUnanswered => _renewable && _renew.Failures > 0;

        /// <summary>
        /// Whether the server has said no to a renewal without ending the licence, as while its payment is
        /// disputed. It may say yes later.
        /// </summary>
        public bool OnHold { get; private set; }

        private double Now => _device.Now / 1000.0;

        private double Age => Claims == null ? 0 : Now - Claims.IssuedAt;

        /// <summary>For how many seconds the token still holds.</summary>
        public double Left => Claims == null ? 0 : Claims.ExpiresAt - Now;

        /// <summary>Whether there is a token that holds now, and that the server may still take.</summary>
        public bool Holds => Left > 0 && !Over;

        /// <summary>
        /// One that has run out is enough too, while our servers are down: the player cannot help that
        /// (Buyer Terms 10.7).
        /// </summary>
        public bool MayPlay => Left > 0 || (Claims != null && _serversDown && _device.Network);

        public bool GoOnline => Claims != null && Left < NearTheEnd && !_device.Network;

        /// <summary>The licence agreement to accept before the user code is shown.</summary>
        public Eula? Eula =>
            _activation != null && _activation.Codes.Eula.Version != _file.Eula ? _activation.Codes.Eula : null;

        /// <summary>The code to type and where, while the player should do that.</summary>
        public DeviceCodes? Codes => Eula == null ? _activation?.Codes : null;

        /// <summary>The claims of a token of ours for this install, if it holds at this time.</summary>
        private LicenceClaims? Read(string token, long now) =>
            LicenceTokens.Verify(token, _config.LicenceKeys, _config.Issuer, _config.Game, InstallId, now);

        private void Change(Action<LicenceFile> change)
        {
            ReadAgain();
            change(_file);
            _device.Vault.WriteLicence(_file);
        }

        /// <summary>The player wants to activate the game.</summary>
        public void Activate()
        {
            Trouble = Trouble.None;
            if (_activation != null || _wanted != null) return;
            _wanted = Request.NewId();
            _ask.Hurry();
        }

        public void AcceptEula()
        {
            if (Eula is { } eula) Change(file => file.Eula = eula.Version);
        }

        /// <summary>The player does not want to wait for the next try.</summary>
        public void Hurry()
        {
            _ask.Hurry();
            _renew.Hurry();
        }

        /// <summary>
        /// Sends a request with the licence token, if there is one that holds. When the server does not
        /// take it, the same request may go out again, with the next token.
        /// </summary>
        public async Task<Answer<TBody>> Send<TBody>(Operation<TBody> operation, Request request)
            where TBody : class
        {
            var answer = await _server.Call(operation, request, Holds ? _token : null);
            if (answer.Ok || !IsDoubt(answer.Code)) return answer;
            _doubt = answer.Code;
            if (!_renewable) Judge();
            return new Answer<TBody>(answer.Code, _renewable, answer.RetryAfterSeconds);
        }

        public void Update()
        {
            if (_device.Vault.StandsIn && _device.Uptime >= _readAgainAt) ReadAgain();
            if (Over && !_playing()) Forget();
            // A renewal can bring back a licence that had ended. Then nobody has to type a code any more.
            if (Holds)
            {
                _wanted = null;
                _activation = null;
            }

            if (_activation != null && _device.Uptime >= _activation.ExpiresAt) StartAgain();
            if (_wanted != null && _ask.Ready) _ask.Attempt(GetCodes);
            if (_activation != null && _poll.Ready && Eula == null) _poll.Attempt(Poll);
            // Without a licence token there is one try at each start: a refund can fail, and then it is back.
            var due = Claims == null || Age > Day || _doubt != null;
            if (_renewable && due && _renew.Ready) _renew.Attempt(Renew);
        }

        /// <summary>
        /// There is no next token, and the server does not take this one. If the copy has ended or the
        /// device was removed, it is over. Any other no leaves the player their token until it runs out.
        /// </summary>
        private void Judge()
        {
            var final = _doubt == "licence_revoked" || _doubt == "licence_ended" || _doubt == "refresh_token_reused";
            if (!final || Claims == null) return;
            Over = true;
            Change(file => file.LicenceToken = null);
            if (!_playing()) Forget();
        }

        /// <summary>The session is over, or there was none.</summary>
        private void Forget()
        {
            Over = false;
            _doubt = null;
            Claims = null;
            _token = null;
        }

        /// <summary>The codes no longer work, so the player gets new ones.</summary>
        private void StartAgain()
        {
            _activation = null;
            Activate();
        }

        private async Task<Answer> GetCodes()
        {
            // Another computer goes on with a copy of this install, so this one becomes a device of its own.
            ReadAgain();
            if (_file.Copied)
            {
                Change(file =>
                {
                    file.InstallId = Request.NewId();
                    file.Copied = false;
                });
            }

            var body = new JsonObject
            {
                ["game"] = _config.Game,
                ["install_id"] = InstallId,
                ["platform"] = _config.Platform,
                ["device_name"] = DeviceName(),
            };
            var answer = await _server.Call(GameApi.CreateDeviceCode, new Request(body: body, key: _wanted));
            if (answer.Body is { } codes)
            {
                _activation = new Activation(codes, _device.Uptime + codes.ExpiresIn);
                _poll.Rest(codes.Interval);
            }

            if (answer.Again) return answer;
            _wanted = null;
            if (!answer.Ok) Trouble = Trouble.Failed;
            return answer;
        }

        /// <summary>At most 100 characters, and at least one, as the contract has it.</summary>
        private string DeviceName()
        {
            var name = _device.Name.Trim();
            if (name.Length == 0) return _config.Platform == "macos" ? "Mac" : "Windows PC";
            if (name.Length <= 100) return name;
            return name.Substring(0, char.IsHighSurrogate(name[99]) ? 99 : 100);
        }

        private async Task<Answer> Poll()
        {
            var activation = _activation!;
            var body = new JsonObject
            {
                ["device_code"] = activation.Codes.DeviceCode,
                ["install_id"] = InstallId,
                ["eula_version"] = activation.Codes.Eula.Version,
            };
            var request = new Request(body: body, key: activation.Key);
            var answer = await _server.Call(GameApi.ExchangeDeviceCode, request);
            var wait = 0.0;
            if (answer.Body is { } tokens)
            {
                _activation = null;
                if (!Take(tokens)) Trouble = Read(tokens.Licence, _server.Now) == null ? Trouble.Failed : Trouble.WrongDate;
            }
            else if (answer.Again)
            {
                activation.Failures += 1;
                var longer = activation.Interval * Math.Pow(2, activation.Failures);
                wait = Math.Max(answer.RetryAfterSeconds, Math.Min(longer, LongestPollWait));
            }
            else if (answer.Code == "authorization_pending")
            {
                activation.Failures = 0;
            }
            else if (answer.Code == "slow_down")
            {
                activation.Interval += 5;
                wait = answer.RetryAfterSeconds;
            }
            else if (answer.Code == "expired_token" || answer.Code == "eula_outdated")
            {
                StartAgain();
            }
            else
            {
                _activation = null;
                Trouble = answer.Code == "access_denied" ? Trouble.TurnedDown : Trouble.Failed;
            }

            _poll.Rest(Math.Max(wait, activation.Interval));
            return Answer.Done;
        }

        private async Task<Answer> Renew()
        {
            ReadAgain();
            // The one that this run knows may be used up. An old one ends the licence of the whole device.
            if (_device.Vault.CannotRead) return Answer.Nobody;
            var refreshToken = _file.RefreshToken;
            if (refreshToken == null)
            {
                _renewable = false;
                return Answer.Done;
            }

            if (_exchanged != refreshToken)
            {
                _exchanged = refreshToken;
                _exchangeKey = Request.NewId();
            }

            var body = new JsonObject { ["refresh_token"] = refreshToken, ["install_id"] = InstallId };
            var answer = await _server.Call(GameApi.RefreshLicence, new Request(body: body, key: _exchangeKey));
            if (answer.Body is { } tokens ? !Take(tokens) : answer.Again)
            {
                _serversDown = true;
                return answer.Ok ? Answer.Nobody : answer;
            }

            _serversDown = false;
            OnHold = false;
            // If the device's clock is wrong, even a new token looks old. Once an hour is enough.
            _renew.Rest(Hour);
            if (answer.Ok)
            {
                _doubt = null;
            }
            else if (answer.Code == "licence_ended")
            {
                // The refresh token stays where it is, for the next start.
                _renewable = false;
                _doubt = answer.Code;
            }
            else if (answer.Code == "invalid_grant" || answer.Code == "refresh_token_reused")
            {
                _renewable = false;
                var copied = answer.Code == "refresh_token_reused";
                if (copied) _doubt = answer.Code;
                Change(file =>
                {
                    file.RefreshToken = null;
                    file.Copied |= copied;
                });
            }
            else
            {
                _doubt = null;
                OnHold = true;
            }

            if (!_renewable) Judge();
            return Answer.Done;
        }

        /// <summary>Stores what the server gave, if the licence token is good. If not, it keeps none of it.</summary>
        private bool Take(Tokens tokens)
        {
            var claims = Read(tokens.Licence, _device.Now);
            if (claims == null) return false;
            var installId = InstallId;
            Change(file =>
            {
                // The one that these are for, whatever can be read by now.
                file.InstallId = installId;
                file.LicenceToken = tokens.Licence;
                file.RefreshToken = tokens.Refresh;
            });
            Claims = claims;
            _token = tokens.Licence;
            _renewable = true;
            _exchanged = null;
            _doubt = null;
            Over = false;
            Trouble = Trouble.None;
            return true;
        }

        /// <summary>After these the licence token is renewed, once (<c>GAME_ERRORS</c>).</summary>
        private static bool IsDoubt(string? code) =>
            code == "licence_invalid" || code == "licence_expired" || code == "licence_revoked" || code == "licence_ended";

        private sealed class Activation
        {
            public Activation(DeviceCodes codes, double expiresAt)
            {
                Codes = codes;
                ExpiresAt = expiresAt;
                Interval = codes.Interval;
            }

            public DeviceCodes Codes { get; }

            /// <summary>
            /// One for every poll: if the answer with the tokens gets lost, the next poll gets it again.
            /// </summary>
            public string Key { get; } = Request.NewId();

            /// <summary>By the uptime.</summary>
            public double ExpiresAt { get; }

            public double Interval { get; set; }

            public int Failures { get; set; }
        }
    }
}
