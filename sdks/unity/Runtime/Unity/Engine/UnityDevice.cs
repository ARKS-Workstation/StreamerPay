#nullable enable
using System;
using System.IO;
using StreamerPaySdk.Core;
using UnityEngine;

namespace StreamerPaySdk
{
    /// <summary>The computer the game runs on, as Unity shows it.</summary>
    internal sealed class UnityDevice : IDevice
    {
        private readonly UnityHttp _http = new UnityHttp();
        private readonly SteadyClock _clock = new SteadyClock(Application.platform);

        /// <param name="game">The ID of the game, which names its entry in the Keychain.</param>
        public UnityDevice(string game)
        {
            var folder = new Folder(Path.Combine(Application.persistentDataPath, "StreamerPay"));
            Vault = new Vault(folder, Safes.For(Application.platform, folder, game));
            Update();
        }

        public long Now => Moment.From(DateTime.UtcNow);

        public double Uptime => _clock.Seconds;

        /// <summary>Asked for once in each frame.</summary>
        public bool Network { get; private set; }

        public string Name => SystemInfo.deviceName == SystemInfo.unsupportedIdentifier ? "" : SystemInfo.deviceName;

        public byte[] LastLog => PlayerLog.Previous(Application.consoleLogPath);

        public string Home => Environment.GetFolderPath(Environment.SpecialFolder.UserProfile);

        public IHttp Http => _http;

        public Vault Vault { get; }

        public void OpenUrl(string url) => Application.OpenURL(url);

        /// <summary>
        /// Without the message of the fault: it can name a folder, and that the person. The log may be sent
        /// to us after a crash.
        /// </summary>
        public void Report(Exception fault) =>
            Debug.LogError($"StreamerPay: the SDK has a fault, and the game goes on. {fault.GetType().Name}\n{fault.StackTrace}");

        /// <summary>To be called in every frame. Requests that have an answer go on here.</summary>
        public void Update()
        {
            Network = Application.internetReachability != NetworkReachability.NotReachable;
            _http.Update();
        }
    }
}
