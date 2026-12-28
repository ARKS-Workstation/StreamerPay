#include "Chapters.h"

#include "Playtime.h"

#include <algorithm>
#include <utility>

namespace StreamerPay
{

namespace
{

constexpr size_t EventsAtOnce = 500;
/** Far more than anybody reaches in a month. The oldest go first. */
constexpr size_t MostEvents = 5000;

}

Chapters::Chapters(Engine& InDevice, Licence& InOwn, Store& InFiles)
	: Device(InDevice)
	, Own(InOwn)
	, Files(InFiles)
	, Sending(
		  Operations::SendEvents, InDevice, InOwn, [this] { return NextEvents(); },
		  [this](const ApiRequest& Sent, const std::string& Code)
		  {
			  // Any other error is about the licence, and says nothing about them.
			  if (Code.empty() || Code == "invalid_request" || Code == "wrong_licence_kind")
			  {
				  ForgetSent(Sent.Body);
			  }
		  })
{
}

bool Chapters::Reach(std::string_view ChapterId)
{
	if (!IsShortName(ChapterId))
	{
		return false;
	}
	if (Own.IsCreator())
	{
		std::vector<StoredEvent>& Events = Files.Waiting.Events;
		if (Events.size() >= MostEvents)
		{
			Events.erase(Events.begin());
		}
		Events.push_back({RandomUuid(), std::string(ChapterId), Device.DeviceTime()});
		Files.SaveQueue();
	}
	return true;
}

void Chapters::ForgetOld()
{
	std::vector<StoredEvent>& Events = Files.Waiting.Events;
	const Millis Oldest = Device.DeviceTime() - KeptMs;
	const auto Left = std::remove_if(
		Events.begin(), Events.end(), [Oldest](const StoredEvent& One) { return One.OccurredAt < Oldest; });
	if (Left != Events.end())
	{
		Events.erase(Left, Events.end());
		Files.SaveQueue();
	}
}

void Chapters::Update()
{
	ForgetOld();
	Sending.Update();
}

std::optional<ApiRequest> Chapters::NextEvents()
{
	const std::vector<StoredEvent>& Events = Files.Waiting.Events;
	if (Events.empty())
	{
		return std::nullopt;
	}
	Json List = Json::List();
	for (size_t At = 0; At < std::min(Events.size(), EventsAtOnce); ++At)
	{
		Json One = Json::Object();
		One.Set("event_id", Events[At].Id);
		One.Set("type", "chapter");
		One.Set("chapter_id", Events[At].ChapterId);
		One.Set("occurred_at", ToTimestamp(Events[At].OccurredAt));
		List.Add(std::move(One));
	}
	ApiRequest Request;
	Request.Body = Json::Object();
	Request.Body.Set("events", std::move(List));
	return Request;
}

void Chapters::ForgetSent(const Json& Sent)
{
	const Json* List = Sent.Find("events");
	std::vector<StoredEvent>& Events = Files.Waiting.Events;
	for (const Json& One : List ? List->Items() : std::vector<Json>())
	{
		const Json* Id = One.Find("event_id");
		Events.erase(std::remove_if(Events.begin(), Events.end(), [Id](const StoredEvent& Event)
						 { return Id && Id->AsText() && *Id->AsText() == Event.Id; }),
			Events.end());
	}
	Files.SaveQueue();
}

}
