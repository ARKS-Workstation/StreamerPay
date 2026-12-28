#pragma once

#include "StreamerPayCore/Api.h"
#include "StreamerPayCore/Client.h"

#include <cstdint>
#include <functional>
#include <string>
#include <string_view>
#include <vector>

namespace StreamerPay
{

/** What a button on one of the SDK's screens does. */
enum class EPress : uint8_t
{
	AcceptEula,
	ReadEula,
	OpenActivationPage,
	GetNewCode,
	RetryNow,
	Download,
	OpenLibrary,
	SendCrashLog,
	KeepCrashLog,
	ToggleBadge,
	/** Closes what is only good to know, or can wait. */
	Close,
	QuitGame
};

struct ViewButton
{
	EPress Does = EPress::Close;
	std::string Label;
	/** The key for "back" presses it, too. At most one button of a screen has that. */
	bool bBack = false;
};

enum class EBlock : uint8_t
{
	/** A sentence or two. */
	Line,
	/** What the player types elsewhere: large, and in the font for codes. */
	Code,
	/** Where they type or read it, without `https://`, and in that font, too. */
	Address,
	/** A longer text, in a box of its own that can be scrolled. */
	Document
};

struct ViewBlock
{
	EBlock Kind = EBlock::Line;
	std::string Text;
};

/** One screen of the SDK in words, from the top to the bottom. */
struct View
{
	/** Another name is another screen: the focus starts at the first button again. Empty for none. */
	std::string Name;
	std::string Heading;
	std::vector<ViewBlock> Blocks;
	/** One below the other. The first one is what most people want, and has the focus at first. */
	std::vector<ViewButton> Buttons;
	/** Whether the game stands still behind it. If not, the screen stands before a menu of the game. */
	bool bCovers = false;

	bool IsEmpty() const
	{
		return Name.empty();
	}
	/** Whether only words have changed since then, and everything is still in its place. */
	STREAMERPAYCORE_API bool HasPlacesOf(const View& Other) const;
};

/** What the player has in their hands. */
enum class EInput : uint8_t
{
	Keyboard,
	Xbox,
	PlayStation
};

/** What kind of a gamepad this is, by the name that the engine has for it. An unknown one is like Xbox. */
STREAMERPAYCORE_API EInput GamepadNamed(std::string_view Hardware);
/** What stands in the label of a button, such as `Enter` or `B`: the key that presses it now, if one does. */
STREAMERPAYCORE_API std::string KeyHint(const ViewButton& Button, bool bHasFocus, EInput Input);
/** How to scroll a document that is longer than its box. */
STREAMERPAYCORE_API std::string ScrollHint(EInput Input);

/** What a game can tell the screens of the SDK about itself. */
struct FrontOptions
{
	/** The library page of the store, for when a download does not start. Empty for none. */
	std::string LibraryAddress;
	/** The text of this version of the licence agreement, if it is built into the game. */
	std::function<std::string(const std::string& Version)> EulaText;
	/** The key that hides the badge, such as `F8`. */
	std::string BadgeKey;
};

/**
 * What the SDK shows, and when (design 8.4). The engine draws it word for word, and says what was
 * pressed. What needs an answer before anybody can play comes before the game's own menu. Everything
 * else waits for a menu, and is never shown during play.
 */
class Front
{
public:
	/** Both have to outlive this. */
	STREAMERPAYCORE_API Front(GameClient& InClient, Engine& InDevice, FrontOptions InOptions);

	/** Call it after the client's `Update`: it asks for an activation where there has to be one. */
	STREAMERPAYCORE_API void Update();
	/** The screen to show now. */
	STREAMERPAYCORE_API View Look();
	/**
	 * A button of the last `Look` was pressed. Gives true for `QuitGame`, which only the engine can do. In
	 * the first half second of a screen it does nothing: that press was meant for something else.
	 */
	STREAMERPAYCORE_API bool Press(EPress Which);

	/**
	 * The game wants to open its main menu. True once it may: then somebody plays from now on, since
	 * menus and pauses count as play (Refund Policy 4.2). Ask again until then.
	 */
	STREAMERPAYCORE_API bool Start();
	/** Whether the game shows a menu of its own now. It does until it says otherwise. */
	STREAMERPAYCORE_API void SetInMenu(bool bNow);
	STREAMERPAYCORE_API void OpenBadgeSettings();

	/** What to show in a build whose settings are wrong. Nobody can play it, so somebody notices. */
	STREAMERPAYCORE_API static View DescribeProblem(const std::string& Problem);

private:
	View Choose(const Screen& Seen);
	View LookAtActivation(const Screen& Seen);
	View LookAtEula(const Eula& Shown);
	View LookAtUpdate(const Screen& Seen) const;
	View LookAtBadge(const Screen& Seen) const;

	GameClient& Client;
	Engine& Device;
	const FrontOptions Options;
	bool bInMenu = true;
	bool bBadgeSettings = false;
	/** What the player has closed in this run. */
	std::string ClosedUpdate;
	bool bClosedOnline = false;
	bool bClosedEnding = false;
	/** The built-in text of the agreement, and the version that it was asked for. */
	std::string EulaVersion;
	std::string EulaText;
	/** The screen that a press is meant for, and since when it is there, by the engine's uptime. */
	View Last;
	double ShownAt = 0;
};

}
