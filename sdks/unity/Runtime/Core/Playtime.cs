#nullable enable
using System;
using System.Collections.Generic;

namespace StreamerPaySdk.Core
{
    /// <summary>
    /// Counts play (plan 8.5). Each minute goes to the server as a heartbeat. One that does not get
    /// there is written down on the device, and is sent when the server can be reached.
    /// </summary>
    internal sealed class Playtime
    {
        private const double Minute = 60;

        /// <summary>The most that one request may hold.</summary>
        private const int SessionsAtOnce = 100;
        private const int IntervalsAtOnce = 500;

        private readonly GameConfig _config;
        private readonly IDevice _device;
        private readonly Background _background;
        private readonly Server _server;
        private readonly Licence _licence;
        private readonly Store _store;
        private readonly Outbox<Results, List<Sent>> _offline;
        private readonly Outbox<PlaySession, StoredSession> _ends;

        /// <summary>
        /// Of this run, and written down by the device's clock. They wait until we know how wrong it is:
        /// heartbeats count by our clock, and the same minute must not count at two times.
        /// </summary>
        private readonly HashSet<StoredSession> _guessed = new HashSet<StoredSession>();

        private StoredSession? _session;
        private int _sequence;

        /// <summary>By the uptime: when the running minute began, and when the game last ran.</summary>
        private double _minuteFrom;
        private double _lastSeen;

        public Playtime(
            GameConfig config,
            IDevice device,
            Background background,
            Server server,
            Licence licence,
            Store store)
        {
            _config = config;
            _device = device;
            _background = background;
            _server = server;
            _licence = licence;
            _store = store;
            // The last run died with it.
            foreach (var session in store.Queue.Sessions) session.Running = false;
            _offline = new Outbox<Results, List<Sent>>(
                GameApi.UploadOfflineSessions,
                device,
                background,
                licence,
                Batch,
                (sent, code) =>
                {
                    // The server will say the same of the same request, so it is lost.
                    if (code == null || code == "invalid_request") Forget(sent);
                });
            _ends = new Outbox<PlaySession, StoredSession>(
                GameApi.EndSession,
                device,
                background,
                licence,
                NextEnd,
                (ended, _) => Drop(ended));
        }

        public bool Playing => _session != null;

        public void Play()
        {
            if (_session == null) Start(_device.Uptime);
        }

        private void Start(double uptime)
        {
            var session = new StoredSession(Request.NewId(), _config.Version, _server.At(uptime)) { Running = true };
            _session = session;
            if (_server.Ahead == null) _guessed.Add(session);
            _sequence = 0;
            _minuteFrom = _device.Uptime;
            _store.Queue.Sessions.Add(session);
            _store.Save();
            if (!_device.Network || !_licence.Holds) return;
            var body = new JsonObject
            {
                ["session_id"] = session.Id,
                ["version"] = session.Version,
                ["platform"] = _config.Platform,
                ["started_at"] = Moment.Write(session.StartedAt),
            };
            _background.Run(async () =>
            {
                var answer = await _licence.Send(GameApi.StartSession, new Request(body: body, key: Request.NewId()));
                // If it is not known, its minutes are written down, and their batch makes it known.
                if (answer.Ok) session.Known = true;
            });
        }

        /// <summary>The player stops. What there is to send about it goes out at once, if it can.</summary>
        public void Stop()
        {
            var session = _session;
            if (session == null) return;
            Correct();
            session.EndedAt = _server.Now;
            session.Running = false;
            _session = null;
            _store.Save();
            Update();
        }

        /// <summary>
        /// The server has told us the time, so what was written down before that moves to where it was.
        /// </summary>
        private void Correct()
        {
            if (_guessed.Count == 0 || !(_server.Ahead is { } ahead)) return;
            foreach (var session in _guessed)
            {
                session.StartedAt += ahead;
                session.EndedAt += ahead;
                for (var i = 0; i < session.Played.Count; i += 1)
                {
                    session.Played[i] = new Played(session.Played[i].From + ahead, session.Played[i].To + ahead);
                }
            }

            _guessed.Clear();
            _store.Save();
        }

        public void Update()
        {
            Correct();
            ForgetOld();
            var uptime = _device.Uptime;
            if (_session != null)
            {
                // Nothing ran for a while, so the device was asleep. Nobody played in that time.
                if (uptime - _lastSeen > Minute) _minuteFrom = uptime;
                if (uptime - _minuteFrom >= Minute)
                {
                    _minuteFrom += Minute;
                    MinuteIsOver(_session, _minuteFrom);
                }
            }

            _lastSeen = uptime;
            DropEmpty();
            _offline.Update();
            _ends.Update();
        }

        /// <summary>It ended at this uptime, and was a minute long by the same clock.</summary>
        private void MinuteIsOver(StoredSession session, double end)
        {
            if (!session.Known || !_device.Network || !_licence.Holds)
            {
                WriteDown(session, end);
                return;
            }

            _sequence += 1;
            var body = new JsonObject { ["seq"] = _sequence, ["client_time"] = Moment.Write(_device.Now) };
            _background.Run(async () =>
            {
                var answer = await _licence.Send(GameApi.SendHeartbeat, new Request(session.Id, body));
                if (answer.Ok) return;
                if (answer.Code == "session_not_found") session.Known = false;
                if (answer.Code == "session_conflict" && _session == session)
                {
                    session.Running = false;
                    Start(end - Minute);
                }

                WriteDown(_session ?? session, end);
            });
        }

        private void WriteDown(StoredSession session, double end)
        {
            Correct();
            var (from, to) = (_server.At(end - Minute), _server.At(end));
            var last = session.Played.Count - 1;
            if (last >= 0 && Math.Abs(from - session.Played[last].To) < 1000)
            {
                session.Played[last] = new Played(session.Played[last].From, to);
            }
            else
            {
                session.Played.Add(new Played(from, to));
            }

            _store.Save();
        }

        /// <summary>What was written down, as the server takes it.</summary>
        private Parcel<List<Sent>>? Batch()
        {
            List<Sent>? batch = null;
            foreach (var session in _store.Queue.Sessions)
            {
                if (session.Played.Count == 0) continue;
                DropOld(session.Played, _server.Now - Store.Kept);
                if (session.Played.Count == 0 || _guessed.Contains(session)) continue;
                batch ??= new List<Sent>();
                if (batch.Count < SessionsAtOnce) batch.Add(new Sent(session, IntervalsAtOnce));
            }

            if (batch == null) return null;
            var sessions = new List<object?>();
            foreach (var one in batch)
            {
                var played = new List<object?>();
                foreach (var time in one.Played)
                {
                    played.Add(new JsonObject { ["from"] = Moment.Write(time.From), ["to"] = Moment.Write(time.To) });
                }

                sessions.Add(new JsonObject
                {
                    ["session_id"] = one.Session.Id,
                    ["version"] = one.Session.Version,
                    ["platform"] = _config.Platform,
                    ["started_at"] = Moment.Write(one.Session.StartedAt),
                    ["ended_at"] = one.Session.EndedAt is { } end ? Moment.Write(end) : null,
                    ["played"] = played,
                });
            }

            return new Parcel<List<Sent>>(new Request(body: new JsonObject { ["sessions"] = sessions }), batch);
        }

        /// <summary>
        /// Play waits for 30 days, with a connection or without one (Privacy Policy 9.3). The device's clock
        /// can be far ahead, so where the server can say what time it is, it has a moment to do so.
        /// </summary>
        private void ForgetOld()
        {
            if (_server.Ahead == null && _device.Network) return;
            var oldest = _server.Now - Store.Kept;
            var forgot = false;
            foreach (var session in _store.Queue.Sessions) forgot |= DropOld(session.Played, oldest);
            if (forgot) _store.Save();
        }

        /// <summary>Whether there was some. Without a lambda, which would cost garbage in every frame.</summary>
        private static bool DropOld(List<Played> played, long oldest)
        {
            var before = played.Count;
            for (var i = before - 1; i >= 0; i -= 1)
            {
                if (played[i].From < oldest) played.RemoveAt(i);
            }

            return played.Count < before;
        }

        /// <summary>Whatever the server says about them, they are not sent again.</summary>
        private void Forget(List<Sent> batch)
        {
            foreach (var sent in batch)
            {
                var session = sent.Session;
                if (!_store.Queue.Sessions.Contains(session)) continue;
                session.Known = true;
                for (var i = session.Played.Count - 1; i >= 0; i -= 1)
                {
                    var time = session.Played[i];
                    foreach (var done in sent.Played)
                    {
                        if (done.From != time.From) continue;
                        // It may have grown since.
                        if (time.To > done.To) session.Played[i] = new Played(done.To, time.To);
                        else session.Played.RemoveAt(i);
                        break;
                    }
                }

                // The batch has said that it ended.
                if (sent.HadEnded && session.IsDone) _store.Queue.Sessions.Remove(session);
            }

            _store.Save();
        }

        private Parcel<StoredSession>? NextEnd()
        {
            foreach (var session in _store.Queue.Sessions)
            {
                if (!session.Known || !session.IsDone) continue;
                var body = new JsonObject { ["client_time"] = Moment.Write(session.EndedAt!.Value) };
                return new Parcel<StoredSession>(new Request(session.Id, body), session);
            }

            return null;
        }

        private void Drop(StoredSession session)
        {
            if (_store.Queue.Sessions.Remove(session)) _store.Save();
        }

        /// <summary>Less than a minute, and the server never heard of it.</summary>
        private void DropEmpty()
        {
            var sessions = _store.Queue.Sessions;
            var dropped = false;
            for (var i = sessions.Count - 1; i >= 0; i -= 1)
            {
                var one = sessions[i];
                if (one.Running || one.Played.Count > 0 || (one.Known && one.EndedAt != null)) continue;
                sessions.RemoveAt(i);
                dropped = true;
            }

            if (dropped) _store.Save();
        }

        /// <summary>A session as it is in a batch. The session itself goes on.</summary>
        private sealed class Sent
        {
            public Sent(StoredSession session, int most)
            {
                Session = session;
                HadEnded = session.EndedAt != null;
                Played = session.Played.GetRange(0, Math.Min(most, session.Played.Count));
            }

            public StoredSession Session { get; }

            public bool HadEnded { get; }

            public List<Played> Played { get; }
        }
    }
}
