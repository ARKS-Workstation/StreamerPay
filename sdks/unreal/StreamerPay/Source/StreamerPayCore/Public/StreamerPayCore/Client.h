#pragma once

#include "StreamerPayCore/Api.h"
#include "StreamerPayCore/Config.h"
#include "StreamerPayCore/Engine.h"

#include <cstdint>
#include <memory>
#include <optional>
#include <string>
#include <string_view>

namespace StreamerPay
{

/** The licence agreement: its version, and the page to read it on. */
struct Eula
{
	std::string Version;
	std::string Url;
};

/** What the player types, such as `WDJB-MJHT`, and where. */
struct UserCode
{
	std::string Code;
	std::string Address;
};

struct UpdateOffer
{
	std::string Version;
	/** The running version is no longer supported, or every player has to update. */
	bool bRequired = false;
	std::string Notes;
};

/** How the badge looks. Its words come from the server, all of them. */
struct BadgeLook
{
	/** The whole line, such as `Code MAYA - streamerpay.example`, and the same in parts. */
	std::string Text;
	std::string Label;
	std::string Code;
	std::string Site;
	std::string Tag;
	/** `top_left` and so on. Empty for the corner that the game has chosen. */
	std::string Position;
	/** `S`, `M` or `L`. */
	std::string Size;
	/** Of the panel, in percent. The words are always solid. */
	int Opacity = 0;

	bool operator==(const BadgeLook& Other) const
	{
		return Text == Other.Text && Label == Other.Label && Code == Other.Code && Site == Other.Site &&
			   Tag == Other.Tag && Position == Other.Position && Size == Other.Size &&
			   Opacity == Other.Opacity;
	}
};

/** Where an activation stands. */
enum class EActivation : uint8_t
{
	None,
	/** It tries the refresh token that it has. */
	Renews,
	GetsCode,
	ShowsEula,
	ShowsCode,
	/** The last one came to nothing: somebody chose "That's not me". */
	TurnedDown,
	/** The device's clock is so far ahead that a new licence has run out by it. */
	WrongDate,
	OnHold,
	CopyEnded,
	Failed
};

/** Why the session that is running is the last one. */
enum class EEnding : uint8_t
{
	CopyEnded,
	DeviceRemoved,
	UsedElsewhere
};

/** What became of "Download". */
enum class EDownload : uint8_t
{
	None,
	Asks,
	Opened,
	Failed
};

/** What the player can see of the client now. */
struct Screen
{
	/** Whether the player can play on this device now. Not under an update that they have to install first.
	 */
	bool bMayPlay = false;
	/** Whether the licence alone lets them. If not, `Activation` says where that stands. */
	bool bLicensed = false;
	bool bPlays = false;
	bool bHasNetwork = false;
	/** The ID and the kind of the licence token that the game goes by. Empty without one. */
	std::string LicenceId;
	std::string LicenceKind;
	EActivation Activation = EActivation::None;
	/** The agreement that the player has to accept before they see the code. */
	std::optional<Eula> EulaToAccept;
	std::optional<UserCode> Code;
	/** Whether nobody has answered yet, and how many seconds it is until the next try. 0 while one is on its
	 * way. */
	bool bRetries = false;
	int RetrySeconds = 0;
	/** The licence token runs out, and there is no connection. */
	bool bGoOnline = false;
	/** Whole days until it does. */
	int DaysLeft = 0;
	/** This session is the last one. */
	bool bLicenceOver = false;
	EEnding Ending = EEnding::CopyEnded;
	std::optional<UpdateOffer> Update;
	EDownload Download = EDownload::None;
	bool bAsksForCrashLog = false;
	/** The badge, while it is on the screen. */
	std::optional<BadgeLook> Badge;
};

/**
 * StreamerPay in a game (plan 8.6). The game makes one when it starts and calls `Update` a few times
 * in a second. Nothing here makes the game wait: requests run in the background, and what they bring
 * shows in `See`. It is written after `sdks/conformance/reference`.
 */
class GameClient
{
public:
	/** Both have to outlive the client. */
	STREAMERPAYCORE_API GameClient(const GameConfig& Config, Engine& Device);
	STREAMERPAYCORE_API ~GameClient();
	GameClient(const GameClient&) = delete;
	GameClient& operator=(const GameClient&) = delete;

	/** Takes in what has come, and does what is due. */
	STREAMERPAYCORE_API void Update();
	/** Only takes in what has come: for the moment between `Quit` and the end. */
	STREAMERPAYCORE_API void Deliver();
	/** Whether a request is on its way. */
	STREAMERPAYCORE_API bool IsBusy() const;

	STREAMERPAYCORE_API bool MayPlay() const;
	STREAMERPAYCORE_API Screen See() const;

	STREAMERPAYCORE_API void Activate();
	STREAMERPAYCORE_API void AcceptEula();
	/** Tries again now what waits for its next try. */
	STREAMERPAYCORE_API void HurryUp();
	/** The player starts to play. If they may not, nothing happens. */
	STREAMERPAYCORE_API void Play();
	/** The player reaches a chapter. False if this can be no ID of one. */
	STREAMERPAYCORE_API bool Chapter(std::string_view Id);
	/** The player chose "Download" in the update prompt. */
	STREAMERPAYCORE_API void Download();
	/** The player's answer to the question about the log of the last crash. */
	STREAMERPAYCORE_API void SendCrashLog(bool bYes);
	/** False for a cutscene. */
	STREAMERPAYCORE_API void ShowBadge(bool bVisible);
	/** The player's own key for the badge. False if this copy has none, so the key is not for us. */
	STREAMERPAYCORE_API bool ToggleBadge();
	/** Whether the player has hidden it with that key. */
	STREAMERPAYCORE_API bool IsBadgeHidden() const;
	/** True while the game's own option for less motion or flashing is on. */
	STREAMERPAYCORE_API void ReduceFlashing(bool bOn);
	/** Whether the badge has to flash, since the last time that somebody asked. */
	STREAMERPAYCORE_API bool TakeFlash();
	/** The player quits. Give it a second or two of `Deliver` after this while it is busy. */
	STREAMERPAYCORE_API void Quit();

private:
	struct Parts;
	std::unique_ptr<Parts> Own;
};

}
