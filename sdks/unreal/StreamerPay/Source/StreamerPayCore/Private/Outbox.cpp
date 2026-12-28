#include "Outbox.h"

#include <utility>

namespace StreamerPay
{

Outbox::Outbox(const Operation& InAsked, const Engine& Device, Licence& InOwn, Source InNext, Reader InDone)
	: Asked(InAsked)
	, Own(InOwn)
	, Next(std::move(InNext))
	, Done(std::move(InDone))
	, Sending(Device)
{
}

void Outbox::Update()
{
	if (!Own.IsHeld() || !Sending.IsReady())
	{
		return;
	}
	if (!Request)
	{
		Request = Next();
		if (!Request)
		{
			return;
		}
		Request->Key = RandomUuid();
	}
	Sending.Attempt(
		[this](const Task::Settle& Settle)
		{
			Own.Send(Asked, *Request,
				[this, Settle](const Answer& Said)
				{
					if (Said.bOk || !Said.bAgain)
					{
						const std::optional<ApiRequest> Sent = std::exchange(Request, std::nullopt);
						Done(*Sent, Said.Code);
					}
					Settle(Said);
				});
		});
}

}
