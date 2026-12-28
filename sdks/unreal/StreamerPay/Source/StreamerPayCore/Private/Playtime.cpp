#include "Playtime.h"

#include <algorithm>
#include <utility>

namespace StreamerPay
{

namespace
{

constexpr double PlayedMinute = 60;
/** The most that one request may hold. */
constexpr size_t SessionsAtOnce = 100;
constexpr size_t IntervalsAtOnce = 500;
/** Far more than anybody starts in a month. */
constexpr size_t MostSessions = 2000;

/** Whether there was something that began before this. */
bool DropOld(StoredSession& Session, Millis Oldest)
{
	std::vector<PlayedInterval>& Played = Session.Played;
	const auto Left = std::remove_if(
		Played.begin(), Played.end(), [Oldest](const PlayedInterval& One) { return One.From < Oldest; });
	const bool bSome = Left != Played.end();
	Played.erase(Left, Played.end());
	return bSome;
}

std::string TextOf(const Json& From, std::string_view Name)
{
	const Json* Found = From.Find(Name);
	return Found && Found->AsText() ? *Found->AsText() : std::string();
}

}

Playtime::Playtime(
	const GameConfig& InConfig, Engine& InDevice, Server& InApi, Licence& InOwn, Store& InFiles)
	: Config(InConfig)
	, Device(InDevice)
	, Api(InApi)
	, Own(InOwn)
	, Files(InFiles)
	, Offline(
		  Operations::UploadOfflineSessions, InDevice, InOwn, [this] { return NextBatch(); },
		  [this](const ApiRequest& Sent, const std::string& Code)
		  {
			  // The server will say the same of the same request, so it is lost.
			  if (Code.empty() || Code == "invalid_request")
			  {
				  ForgetSent(Sent.Body);
			  }
		  })
	, Ends(
		  Operations::EndSession, InDevice, InOwn, [this] { return NextEnd(); },
		  [this](const ApiRequest& Sent, const std::string&)
		  { Drop([&Sent](const StoredSession& One) { return One.Id == Sent.Param; }); })
{
}

StoredSession* Playtime::Find(const std::string& Id)
{
	for (StoredSession& One : Files.Waiting.Sessions)
	{
		if (One.Id == Id)
		{
			return &One;
		}
	}
	return nullptr;
}

template <typename Rule>
void Playtime::Drop(const Rule& Which)
{
	std::vector<StoredSession>& Sessions = Files.Waiting.Sessions;
	const auto Left = std::remove_if(Sessions.begin(), Sessions.end(), Which);
	if (Left != Sessions.end())
	{
		Sessions.erase(Left, Sessions.end());
		Files.SaveQueue();
	}
}

void Playtime::Play()
{
	if (!IsPlaying())
	{
		Start(Device.Uptime());
	}
}

void Playtime::Start(double Uptime)
{
	StoredSession Session;
	Session.Id = RandomUuid();
	Session.Version = Config.Version;
	Session.StartedAt = Api.At(Uptime);
	Session.bRunning = true;
	Session.bGuessed = !Api.Ahead();
	SessionId = Session.Id;
	Sequence = 0;
	MinuteFrom = Device.Uptime();
	LastSeen = MinuteFrom;

	ApiRequest Request;
	Request.Key = RandomUuid();
	Request.Body = Json::Object();
	Request.Body.Set("session_id", Session.Id);
	Request.Body.Set("version", Session.Version);
	Request.Body.Set("platform", Config.Platform);
	Request.Body.Set("started_at", ToTimestamp(Session.StartedAt));

	std::vector<StoredSession>& Sessions = Files.Waiting.Sessions;
	if (Sessions.size() >= MostSessions)
	{
		Sessions.erase(Sessions.begin());
	}
	Sessions.push_back(std::move(Session));
	Files.SaveQueue();
	if (!Device.HasNetwork() || !Own.IsHeld())
	{
		return;
	}
	Own.Send(Operations::StartSession, std::move(Request),
		[this, Id = SessionId](const Answer& Said)
		{
			// If it is not known, its minutes are written down, and their batch makes it known.
			StoredSession* Started = Find(Id);
			if (Said.bOk && Started)
			{
				Started->bKnown = true;
			}
		});
}

void Playtime::Stop()
{
	StoredSession* Session = Find(SessionId);
	if (!Session)
	{
		SessionId.clear();
		return;
	}
	Correct();
	Session->EndedAt = Api.Now();
	Session->bRunning = false;
	SessionId.clear();
	Files.SaveQueue();
	Update();
}

void Playtime::Correct()
{
	const std::optional<Millis>& Ahead = Api.Ahead();
	if (!Ahead)
	{
		return;
	}
	bool bMoved = false;
	for (StoredSession& Session : Files.Waiting.Sessions)
	{
		if (!Session.bGuessed)
		{
			continue;
		}
		Session.StartedAt += *Ahead;
		if (Session.EndedAt)
		{
			*Session.EndedAt += *Ahead;
		}
		for (PlayedInterval& One : Session.Played)
		{
			One.From += *Ahead;
			One.To += *Ahead;
		}
		Session.bGuessed = false;
		bMoved = true;
	}
	if (bMoved)
	{
		Files.SaveQueue();
	}
}

void Playtime::Update()
{
	Correct();
	const double Uptime = Device.Uptime();
	if (IsPlaying())
	{
		// Nothing ran for a while, so the device was asleep. Nobody played in that time.
		if (Uptime - LastSeen > PlayedMinute)
		{
			MinuteFrom = Uptime;
		}
		if (Uptime - MinuteFrom >= PlayedMinute)
		{
			MinuteFrom += PlayedMinute;
			EndMinute(MinuteFrom);
		}
	}
	LastSeen = Uptime;
	ForgetOld();
	// Less than a minute, and the server never heard of it.
	Drop([](const StoredSession& One)
		{ return !One.bRunning && One.Played.empty() && !(One.bKnown && One.EndedAt); });
	Offline.Update();
	Ends.Update();
}

void Playtime::EndMinute(double End)
{
	const StoredSession* Session = Find(SessionId);
	if (!Session || !Session->bKnown || !Device.HasNetwork() || !Own.IsHeld())
	{
		WriteDown(SessionId, End);
		return;
	}
	++Sequence;
	ApiRequest Request;
	Request.Param = SessionId;
	Request.Body = Json::Object();
	Request.Body.Set("seq", Json::Number(Sequence));
	Request.Body.Set("client_time", ToTimestamp(Device.DeviceTime()));
	Own.Send(Operations::SendHeartbeat, std::move(Request),
		[this, Id = SessionId, End](const Answer& Said)
		{
			if (Said.bOk)
			{
				return;
			}
			StoredSession* Beaten = Find(Id);
			if (Beaten && Said.Code == "session_not_found")
			{
				Beaten->bKnown = false;
			}
			if (Beaten && Said.Code == "session_conflict" && Id == SessionId)
			{
				Beaten->bRunning = false;
				Start(End - PlayedMinute);
			}
			WriteDown(IsPlaying() ? SessionId : Id, End);
		});
}

void Playtime::WriteDown(const std::string& Id, double End)
{
	Correct();
	StoredSession* Session = Find(Id);
	if (!Session)
	{
		return;
	}
	const PlayedInterval Minute = {Api.At(End - PlayedMinute), Api.At(End)};
	const Millis Apart = Session->Played.empty() ? KeptMs : Minute.From - Session->Played.back().To;
	if (Apart < SecondMs && Apart > -SecondMs)
	{
		Session->Played.back().To = Minute.To;
	}
	else
	{
		Session->Played.push_back(Minute);
	}
	Files.SaveQueue();
}

void Playtime::ForgetOld()
{
	// The device's clock can be far ahead. Where the server can say what time it is, it has a moment to do
	// so.
	if (!Api.Ahead() && Device.HasNetwork())
	{
		return;
	}
	bool bSome = false;
	for (StoredSession& Session : Files.Waiting.Sessions)
	{
		bSome = DropOld(Session, Api.Now() - KeptMs) || bSome;
	}
	if (bSome)
	{
		Files.SaveQueue();
	}
}

std::optional<ApiRequest> Playtime::NextBatch()
{
	const Millis Oldest = Api.Now() - KeptMs;
	Json Sessions = Json::List();
	for (StoredSession& Session : Files.Waiting.Sessions)
	{
		const std::vector<PlayedInterval>& Played = Session.Played;
		DropOld(Session, Oldest);
		if (Played.empty() || Session.bGuessed || Sessions.Items().size() >= SessionsAtOnce)
		{
			continue;
		}
		Json Intervals = Json::List();
		for (size_t At = 0; At < std::min(Played.size(), IntervalsAtOnce); ++At)
		{
			Json One = Json::Object();
			One.Set("from", ToTimestamp(Played[At].From));
			One.Set("to", ToTimestamp(Played[At].To));
			Intervals.Add(std::move(One));
		}
		Json One = Json::Object();
		One.Set("session_id", Session.Id);
		One.Set("version", Session.Version);
		One.Set("platform", Config.Platform);
		One.Set("started_at", ToTimestamp(Session.StartedAt));
		One.Set("ended_at", Session.EndedAt ? Json::Text(ToTimestamp(*Session.EndedAt)) : Json());
		One.Set("played", std::move(Intervals));
		Sessions.Add(std::move(One));
	}
	if (Sessions.Items().empty())
	{
		return std::nullopt;
	}
	ApiRequest Request;
	Request.Body = Json::Object();
	Request.Body.Set("sessions", std::move(Sessions));
	return Request;
}

std::optional<ApiRequest> Playtime::NextEnd()
{
	for (const StoredSession& Session : Files.Waiting.Sessions)
	{
		if (Session.bKnown && Session.IsDone())
		{
			ApiRequest Request;
			Request.Param = Session.Id;
			Request.Body = Json::Object();
			Request.Body.Set("client_time", ToTimestamp(*Session.EndedAt));
			return Request;
		}
	}
	return std::nullopt;
}

void Playtime::ForgetSent(const Json& Sent)
{
	const Json* Sessions = Sent.Find("sessions");
	if (!Sessions)
	{
		return;
	}
	for (const Json& One : Sessions->Items())
	{
		StoredSession* Session = Find(TextOf(One, "session_id"));
		const Json* Played = One.Find("played");
		if (!Session || !Played)
		{
			continue;
		}
		Session->bKnown = true;
		std::vector<PlayedInterval> Left;
		for (const PlayedInterval& Interval : Session->Played)
		{
			PlayedInterval Rest = Interval;
			for (const Json& Done : Played->Items())
			{
				if (FromTimestamp(TextOf(Done, "from")) == Interval.From)
				{
					// It may have grown since.
					Rest.From = std::max(Rest.From, FromTimestamp(TextOf(Done, "to")).value_or(0));
				}
			}
			if (Rest.To > Rest.From)
			{
				Left.push_back(Rest);
			}
		}
		Session->Played = std::move(Left);
		// The batch has said that it ended.
		if (!TextOf(One, "ended_at").empty() && Session->IsDone())
		{
			Drop([Id = Session->Id](const StoredSession& Other) { return Other.Id == Id; });
		}
	}
	Files.SaveQueue();
}

}
