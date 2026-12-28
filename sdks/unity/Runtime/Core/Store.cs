#nullable enable
using System.Collections.Generic;

namespace StreamerPaySdk.Core
{
    /// <summary>What the licence consists of on the device. Its two tokens are secrets.</summary>
    internal sealed class LicenceFile
    {
        public LicenceFile(string installId)
        {
            InstallId = installId;
        }

        /// <summary>Random, and made once for each install: never from anything about the device.</summary>
        public string InstallId { get; set; }

        /// <summary>The version of the licence agreement that the player has accepted on this install.</summary>
        public string? Eula { get; set; }

        public string? LicenceToken { get; set; }

        public string? RefreshToken { get; set; }

        /// <summary>
        /// Another computer has a copy of this install, so the next activation takes a new install ID.
        /// </summary>
        public bool Copied { get; set; }

        public JsonObject Write() =>
            new JsonObject
            {
                ["install_id"] = InstallId,
                ["eula"] = Eula,
                ["licence_token"] = LicenceToken,
                ["refresh_token"] = RefreshToken,
                ["copied"] = Copied,
            };

        /// <summary>Null if that is no licence file.</summary>
        public static LicenceFile? Read(byte[]? bytes)
        {
            if (bytes == null || !Json.TryRead(bytes, out var value) || !(value is JsonObject saved)) return null;
            var installId = saved.Text("install_id");
            if (!Shape.IsUuid(installId)) return null;
            return new LicenceFile(installId!)
            {
                Eula = saved.Text("eula"),
                LicenceToken = saved.Text("licence_token"),
                RefreshToken = saved.Text("refresh_token"),
                Copied = saved.Flag("copied") == true,
            };
        }
    }

    /// <summary>Time without a break in which the game was played.</summary>
    internal readonly struct Played
    {
        public Played(long from, long to)
        {
            From = from;
            To = to;
        }

        public long From { get; }

        public long To { get; }
    }

    /// <summary>A session that the server does not know all about yet.</summary>
    internal sealed class StoredSession
    {
        public StoredSession(string id, string version, long startedAt)
        {
            Id = id;
            Version = version;
            StartedAt = startedAt;
        }

        public string Id { get; }

        public string Version { get; }

        public long StartedAt { get; set; }

        /// <summary>Null while it runs, and for ever if the game crashed.</summary>
        public long? EndedAt { get; set; }

        public bool Running { get; set; }

        /// <summary>Whether the server has heard of it.</summary>
        public bool Known { get; set; }

        /// <summary>Time that no heartbeat has counted.</summary>
        public List<Played> Played { get; } = new List<Played>();

        /// <summary>Whether it has ended, and none of its time waits.</summary>
        public bool IsDone => !Running && EndedAt != null && Played.Count == 0;
    }

    /// <summary>A chapter that a streamer has reached.</summary>
    internal sealed class StoredEvent
    {
        public StoredEvent(string id, string chapter, long at)
        {
            Id = id;
            Chapter = chapter;
            At = at;
        }

        public string Id { get; }

        public string Chapter { get; }

        public long At { get; }
    }

    /// <summary>A crash whose log the player has not refused, and that is not sent yet.</summary>
    internal sealed class StoredCrash
    {
        public StoredCrash(string id, string installId, string version, long at, string signature)
        {
            Id = id;
            InstallId = installId;
            Version = version;
            At = at;
            Signature = signature;
        }

        /// <summary>Stays the same for as long as it takes, so one crash is counted once.</summary>
        public string Id { get; }

        public string InstallId { get; }

        /// <summary>The version that crashed.</summary>
        public string Version { get; }

        public long At { get; }

        /// <summary>The same for the same crash on every device.</summary>
        public string Signature { get; }

        /// <summary>Whether the player has said yes. Nothing is sent before that.</summary>
        public bool Agreed { get; set; }
    }

    /// <summary>
    /// A run of the game, for as long as it goes on. One that is still there at the next start died.
    /// </summary>
    internal sealed class StoredRun
    {
        public StoredRun(string version, long seenAt)
        {
            Version = version;
            SeenAt = seenAt;
        }

        public string Version { get; }

        /// <summary>When it was last known to run.</summary>
        public long SeenAt { get; set; }
    }

    /// <summary>What waits on the device to be sent, and what the game has to remember.</summary>
    internal sealed class Queue
    {
        public StoredRun? Run { get; set; }

        public List<StoredSession> Sessions { get; } = new List<StoredSession>();

        public List<StoredEvent> Events { get; } = new List<StoredEvent>();

        public StoredCrash? Crash { get; set; }

        /// <summary>The highest <c>manifest_seq</c> accepted so far, for each channel.</summary>
        public Dictionary<string, double> ManifestSequences { get; } = new Dictionary<string, double>();

        /// <summary>The last answer about the badge, for when there is no connection.</summary>
        public BadgeSettings? Badge { get; set; }

        public JsonObject Write()
        {
            var (sessions, events) = (new List<object?>(), new List<object?>());
            foreach (var one in Sessions)
            {
                var played = new List<object?>();
                foreach (var time in one.Played) played.Add(new List<object?> { time.From, time.To });
                sessions.Add(new JsonObject
                {
                    ["id"] = one.Id,
                    ["version"] = one.Version,
                    ["started_at"] = one.StartedAt,
                    ["ended_at"] = one.EndedAt,
                    ["running"] = one.Running,
                    ["known"] = one.Known,
                    ["played"] = played,
                });
            }

            foreach (var one in Events)
            {
                events.Add(new JsonObject { ["id"] = one.Id, ["chapter"] = one.Chapter, ["at"] = one.At });
            }

            var sequences = new JsonObject();
            foreach (var one in ManifestSequences) sequences[one.Key] = one.Value;
            return new JsonObject
            {
                ["run"] = Run == null ? null : new JsonObject { ["version"] = Run.Version, ["seen_at"] = Run.SeenAt },
                ["sessions"] = sessions,
                ["events"] = events,
                ["crash"] = Crash == null
                    ? null
                    : new JsonObject
                    {
                        ["id"] = Crash.Id,
                        ["install_id"] = Crash.InstallId,
                        ["version"] = Crash.Version,
                        ["at"] = Crash.At,
                        ["signature"] = Crash.Signature,
                        ["agreed"] = Crash.Agreed,
                    },
                ["manifest_seq"] = sequences,
                ["badge"] = Badge?.Said,
            };
        }

        /// <summary>An empty one if there is none. What a later version has written differently is left out.</summary>
        public static Queue Read(byte[]? bytes)
        {
            var queue = new Queue();
            if (bytes == null || !Json.TryRead(bytes, out var value) || !(value is JsonObject saved)) return queue;
            if (saved.Object("run") is { } run && run.Text("version") is { } ran && At(run, "seen_at") is { } seenAt)
            {
                queue.Run = new StoredRun(ran, seenAt);
            }

            foreach (var one in Objects(saved, "sessions"))
            {
                var (id, version, startedAt) = (one.Text("id"), one.Text("version"), At(one, "started_at"));
                if (id == null || version == null || startedAt == null) continue;
                var session = new StoredSession(id, version, startedAt.Value)
                {
                    EndedAt = At(one, "ended_at"),
                    Running = one.Flag("running") == true,
                    Known = one.Flag("known") == true,
                };
                foreach (var time in one.List("played") ?? new List<object?>())
                {
                    if (time is List<object?> { Count: 2 } ends && ends[0] is double from && ends[1] is double to)
                    {
                        session.Played.Add(new Played((long)from, (long)to));
                    }
                }

                queue.Sessions.Add(session);
            }

            foreach (var one in Objects(saved, "events"))
            {
                var (id, chapter, at) = (one.Text("id"), one.Text("chapter"), At(one, "at"));
                if (id != null && chapter != null && at != null) queue.Events.Add(new StoredEvent(id, chapter, at.Value));
            }

            if (saved.Object("crash") is { } crash)
            {
                var (id, install) = (crash.Text("id"), crash.Text("install_id"));
                var (version, at, signature) = (crash.Text("version"), At(crash, "at"), crash.Text("signature"));
                if (id != null && install != null && version != null && at != null && signature != null)
                {
                    queue.Crash = new StoredCrash(id, install, version, at.Value, signature)
                    {
                        Agreed = crash.Flag("agreed") == true,
                    };
                }
            }

            foreach (var one in saved.Object("manifest_seq") ?? new JsonObject())
            {
                if (one.Value is double sequence) queue.ManifestSequences[one.Key] = sequence;
            }

            queue.Badge = BadgeSettings.Read(saved.Object("badge"));
            return queue;
        }

        private static long? At(JsonObject saved, string name) => (long?)saved.Number(name);

        private static IEnumerable<JsonObject> Objects(JsonObject saved, string name)
        {
            foreach (var one in saved.List(name) ?? new List<object?>())
            {
                if (one is JsonObject item) yield return item;
            }
        }
    }

    /// <summary>The queue of this run, and the file it lives in.</summary>
    internal sealed class Store
    {
        /// <summary>What waits longer than this is dropped (plan 8.3).</summary>
        public const long Kept = 30 * Moment.Day;

        private readonly Vault _vault;

        public Store(Vault vault)
        {
            _vault = vault;
            Queue = vault.ReadQueue();
        }

        public Queue Queue { get; }

        public void Save() => _vault.WriteQueue(Queue);
    }
}
