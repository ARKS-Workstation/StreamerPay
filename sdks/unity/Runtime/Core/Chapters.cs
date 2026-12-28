#nullable enable
using System.Collections.Generic;

namespace StreamerPaySdk.Core
{
    /// <summary>Tells the server which chapters a streamer has reached. Only a creator copy does.</summary>
    internal sealed class Chapters
    {
        private const int EventsAtOnce = 500;

        private readonly IDevice _device;
        private readonly Licence _licence;
        private readonly Store _store;
        private readonly Outbox<Results, List<StoredEvent>> _outbox;

        public Chapters(IDevice device, Background background, Licence licence, Store store)
        {
            _device = device;
            _licence = licence;
            _store = store;
            _outbox = new Outbox<Results, List<StoredEvent>>(
                GameApi.SendEvents,
                device,
                background,
                licence,
                Next,
                (sent, code) =>
                {
                    // Any other error is about the licence, and says nothing about them.
                    if (code != null && code != "invalid_request" && code != "wrong_licence_kind") return;
                    store.Queue.Events.RemoveAll(sent.Contains);
                    store.Save();
                });
        }

        /// <summary>
        /// False if that is no ID of a chapter. The server would refuse it, and all that are sent with it.
        /// </summary>
        public bool Reach(string chapter)
        {
            if (!Shape.IsName(chapter)) return false;
            if (_licence.Claims?.IsCreator != true) return true;
            _store.Queue.Events.Add(new StoredEvent(Request.NewId(), chapter, _device.Now));
            _store.Save();
            return true;
        }

        public void Update()
        {
            ForgetOld();
            _outbox.Update();
        }

        /// <summary>A chapter waits for 30 days, with a connection or without one (Privacy Policy 9.3).</summary>
        private void ForgetOld()
        {
            var events = _store.Queue.Events;
            if (events.Count == 0) return;
            var oldest = _device.Now - Store.Kept;
            var before = events.Count;
            for (var i = before - 1; i >= 0; i -= 1)
            {
                if (events[i].At < oldest) events.RemoveAt(i);
            }

            if (events.Count < before) _store.Save();
        }

        private Parcel<List<StoredEvent>>? Next()
        {
            var events = _store.Queue.Events;
            if (events.Count == 0) return null;
            var sent = events.GetRange(0, System.Math.Min(EventsAtOnce, events.Count));
            var list = new List<object?>();
            foreach (var one in sent)
            {
                list.Add(new JsonObject
                {
                    ["event_id"] = one.Id,
                    ["type"] = "chapter",
                    ["chapter_id"] = one.Chapter,
                    ["occurred_at"] = Moment.Write(one.At),
                });
            }

            return new Parcel<List<StoredEvent>>(new Request(body: new JsonObject { ["events"] = list }), sent);
        }
    }
}
