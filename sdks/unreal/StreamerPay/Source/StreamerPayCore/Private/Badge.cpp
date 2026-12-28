#include "Badge.h"

#include <utility>

namespace StreamerPay
{

Badge::Badge(Engine& Device, Licence& InOwn, Store& InFiles)
	: Own(InOwn)
	, Files(InFiles)
	, Reading(Device)
	, Asking(Device)
{
}

const BadgeSettings* Badge::Settings() const
{
	const std::optional<BadgeSettings>& Last = Files.Waiting.Badge;
	return Own.IsCreator() && Last && Last->bEnabled ? &*Last : nullptr;
}

const BadgeSettings* Badge::Shown(bool bPlaying) const
{
	return bPlaying && bVisible && !bHidden ? Settings() : nullptr;
}

bool Badge::Toggle(bool bPlaying)
{
	if (!bPlaying || !Settings())
	{
		return false;
	}
	bHidden = !bHidden;
	return true;
}

bool Badge::TakeFlash()
{
	return std::exchange(bFlashed, false);
}

void Badge::Update(bool bPlaying)
{
	if (!Own.IsCreator() || !Own.IsHeld())
	{
		return;
	}
	if (ReadWith != Own.Claims()->Id)
	{
		Reading.Attempt(
			[this](const Task::Settle& Settle)
			{
				Own.Send(Operations::GetCreatorBadge, {},
					[this, Settle, With = Own.Claims()->Id](const Answer& Said)
					{
						if (Said.bOk)
						{
							ReadWith = With;
							Files.Waiting.Badge = ReadBadgeSettings(Said.Body);
							Files.SaveQueue();
						}
						else if (!Said.bAgain && Said.Code != "licence_suspended")
						{
							// The streamer has left, and their badge goes with that (Creator Terms 30.3).
							Files.Waiting.Badge.reset();
							Files.SaveQueue();
						}
						Settle(Said);
					});
			});
	}
	const BadgeSettings* Now = Shown(bPlaying);
	if (bCalm || !Now || !Now->bSaleFlash)
	{
		return;
	}
	Asking.Attempt(
		[this](const Task::Settle& Settle)
		{
			ApiRequest Request;
			if (!Cursor.empty())
			{
				Request.Query.emplace_back("since", Cursor);
			}
			Own.Send(Operations::GetCreatorBadgeEvents, std::move(Request),
				[this, Settle](const Answer& Said)
				{
					if (const std::optional<BadgeEvents> Events =
							Said.bOk ? ReadBadgeEvents(Said.Body) : std::nullopt)
					{
						Cursor = Events->Cursor;
						// The option may have been switched on while the answer was on its way.
						bFlashed = bFlashed || (Events->Count > 0 && !bCalm);
						Asking.Rest(static_cast<double>(Events->Interval));
					}
					Settle(Said);
				});
		});
}

}
