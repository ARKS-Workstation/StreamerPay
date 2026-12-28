#pragma once

#include "Http.h"
#include "Licence.h"
#include "Store.h"

#include <optional>
#include <string>

namespace StreamerPay
{

/** The badge of a creator copy (plan 9.6, P15). Its words come from the server, all of them. */
class Badge
{
public:
	Badge(Engine& Device, Licence& InOwn, Store& InFiles);

	/** False for a cutscene. */
	void Show(bool bInVisible)
	{
		bVisible = bInVisible;
	}
	/** The player's own key. False if there is no badge to hide or to show. */
	bool Toggle(bool bPlaying);
	bool IsHidden() const
	{
		return bHidden;
	}
	/** True while the game's own option for less motion or flashing is on. */
	void ReduceFlashing(bool bOn)
	{
		bCalm = bOn;
	}
	/** What to show now, if anything. */
	const BadgeSettings* Shown(bool bPlaying) const;
	/** Whether it has flashed since the last time that somebody asked. */
	bool TakeFlash();
	void Update(bool bPlaying);

private:
	const BadgeSettings* Settings() const;

	Licence& Own;
	Store& Files;
	Task Reading;
	Task Asking;
	/** The licence token the settings were read with: a new one means to read them again. */
	std::string ReadWith;
	std::string Cursor;
	bool bVisible = true;
	bool bHidden = false;
	bool bCalm = false;
	bool bFlashed = false;
};

}
