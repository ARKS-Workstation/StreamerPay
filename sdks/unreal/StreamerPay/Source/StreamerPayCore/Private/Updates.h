#pragma once

#include "Contract.h"
#include "Http.h"
#include "Licence.h"
#include "Store.h"
#include "StreamerPayCore/Client.h"
#include "StreamerPayCore/Config.h"

#include <optional>
#include <string>

namespace StreamerPay
{

/** Looks for another version (plan 8.4). Whatever goes wrong here, the running one stays. */
class Updates
{
public:
	Updates(const GameConfig& InConfig, Engine& InDevice, Licence& InOwn, Store& InFiles);

	/** The version to offer, if it is not the running one. It can be older: that is a rollback. */
	std::optional<UpdateOffer> Offer() const;
	/** The player chose "Download". The browser gets the file, and the system checks it there. */
	void Download();
	EDownload LastDownload() const
	{
		return Asked;
	}
	void Update();

private:
	/**
	 * The channel to ask for: the build's own, for as long as its licence may follow that. The build of a
	 * playtest that is over, or of an early release that somebody no longer wants, goes on with `stable`.
	 * Otherwise no update would reach it any more.
	 */
	std::string Channel() const;
	Outcome HearManifest(const std::string& From, const Answer& Said);

	const GameConfig& Config;
	Engine& Device;
	Licence& Own;
	Store& Files;
	const TrustedKeys Trusted;
	Task Checking;
	std::optional<ReleaseManifest> Latest;
	/** The licence token under which the server did not let this build follow its own channel. */
	std::string TurnedAway;
	EDownload Asked = EDownload::None;
};

}
