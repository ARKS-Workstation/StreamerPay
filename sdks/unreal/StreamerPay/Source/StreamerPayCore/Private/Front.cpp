#include "StreamerPayCore/Front.h"

#include "Text.h"

#include <utility>

namespace StreamerPay
{

namespace
{

/** So long nobody can have read a screen. */
constexpr double ReadingSeconds = 0.5;

/** As people write an address: without the part that every address has. */
std::string WithoutScheme(const std::string& Url)
{
	const size_t Scheme = Url.find("://");
	const std::string Out = Scheme == std::string::npos ? Url : Url.substr(Scheme + 3);
	return Out.substr(0, Out.find_last_not_of('/') + 1);
}

/** A screen with one sentence, for now. */
View MakeView(std::string Name, std::string Heading, std::string Line)
{
	View Out;
	Out.Name = std::move(Name);
	Out.Heading = std::move(Heading);
	Out.Blocks = {{EBlock::Line, std::move(Line)}};
	return Out;
}

/** One that is good to know. The player closes it. */
View Notice(std::string Name, std::string Heading, std::string Line)
{
	View Out = MakeView(std::move(Name), std::move(Heading), std::move(Line));
	Out.Buttons = {{EPress::Close, "OK", true}};
	return Out;
}

/** One that stands in the way of playing. The way out is always there. */
View Stop(std::string Name, std::string Heading, std::string Line, std::vector<ViewButton> Buttons = {})
{
	View Out = MakeView(std::move(Name), std::move(Heading), std::move(Line));
	Out.Buttons = std::move(Buttons);
	Out.Buttons.push_back({EPress::QuitGame, "Quit the game", false});
	Out.bCovers = true;
	return Out;
}

/** An activation that came to nothing. */
View LookAtFailure(EActivation Why)
{
	const std::vector<ViewButton> Again = {{EPress::GetNewCode, "Get a new code", false}};
	switch (Why)
	{
	case EActivation::TurnedDown:
		return Stop("turned-down", "The activation was turned down",
			"Somebody chose \"That's not me\" on the activation page. If you want to play here, get a new "
			"code.",
			Again);
	case EActivation::WrongDate:
		return Stop("wrong-date", "The date on this computer is wrong",
			"It is so far ahead that your license looks as if it had run out. Set the date and time right, "
			"then get a "
			"new code.",
			Again);
	case EActivation::OnHold:
		return Stop("on-hold", "This copy is on hold",
			"There is an open question about the payment for this copy. Once it is settled, you can activate "
			"the game.",
			Again);
	case EActivation::CopyEnded:
		return Stop("copy-ended", "This copy has ended",
			"It can't be activated any more. If you have another copy of the game, get a new code for that "
			"one.",
			Again);
	default:
		return Stop("no-activation", "The activation didn't work", "Get a new code and try again.", Again);
	}
}

View LookAtEnding(EEnding Why)
{
	switch (Why)
	{
	case EEnding::DeviceRemoved:
		return Notice("ending", "This device was removed",
			"You can play until you quit. Next time, the game asks you to activate it again.");
	case EEnding::UsedElsewhere:
		return Notice("ending", "Another computer uses this copy",
			"You can play until you quit. Next time, the game asks you to activate it here, as a device of "
			"its own.");
	default:
		return Notice("ending", "This copy has ended", "You can play until you quit.");
	}
}

View AskForLog()
{
	View Out = MakeView("crash-log", "The game crashed last time",
		"May we have its log? It says what the game did before it crashed, and helps us fix it. The names of "
		"your "
		"account and your computer are taken out first.");
	Out.Buttons = {
		{EPress::SendCrashLog, "Send the log", false}, {EPress::KeepCrashLog, "Don't send it", true}};
	return Out;
}

View LookAtOnline(const Screen& Seen)
{
	if (!Seen.bLicensed)
	{
		return Stop("go-online", "Go online once",
			"This computer has been offline for 30 days. Connect it to the internet to play on.");
	}
	std::string Left = Seen.DaysLeft == 1 ? "by tomorrow" : "today";
	if (Seen.DaysLeft > 1)
	{
		Left = "in the next " + std::to_string(Seen.DaysLeft) + " days";
	}
	return Notice("go-online", "Go online once",
		"Connect this computer to the internet " + Left +
			". After that you can play offline for another 30 days.");
}

/** Neither a code nor a licence is there yet. */
View LookAtWaiting(const Screen& Seen)
{
	const bool bRenews = Seen.Activation == EActivation::Renews;
	if (!Seen.bHasNetwork)
	{
		return bRenews ? Stop("offline", "Go online once",
							 "Connect this computer to the internet, so we can check your copy.")
					   : Stop("offline", "Activate the game",
							 "This computer is offline. Connect it to the internet, and your code shows up "
							 "here.");
	}
	if (!Seen.bRetries)
	{
		// This takes a moment, or ten seconds at most. A button would only be pressed by mistake.
		View Out = bRenews ? MakeView("waits", "One moment", "We're checking your copy.")
						   : MakeView("waits", "Activate the game", "We're getting your code.");
		Out.bCovers = true;
		return Out;
	}
	std::string Line = "We're trying again.";
	if (Seen.RetrySeconds > 0)
	{
		Line = "We'll retry in " + std::to_string(Seen.RetrySeconds) +
			   (Seen.RetrySeconds == 1 ? " second." : " seconds.");
	}
	return Stop("retries", "Can't reach StreamerPay", Line, {{EPress::RetryNow, "Retry now", false}});
}

}

bool View::HasPlacesOf(const View& Other) const
{
	bool bSame = Name == Other.Name && bCovers == Other.bCovers && Blocks.size() == Other.Blocks.size() &&
				 Buttons.size() == Other.Buttons.size();
	for (size_t At = 0; bSame && At < Blocks.size(); ++At)
	{
		// A long text is laid out once, so another one is another place.
		bSame = Blocks[At].Kind == Other.Blocks[At].Kind &&
				(Blocks[At].Kind != EBlock::Document || Blocks[At].Text == Other.Blocks[At].Text);
	}
	return bSame;
}

EInput GamepadNamed(std::string_view Hardware)
{
	const std::string Name = Lower(Hardware);
	for (const std::string_view Word : {"dualsense", "dualshock", "playstation", "ps4", "ps5", "sony"})
	{
		if (Name.find(Word) != std::string::npos)
		{
			return EInput::PlayStation;
		}
	}
	return EInput::Xbox;
}

std::string KeyHint(const ViewButton& Button, bool bHasFocus, EInput Input)
{
	if (!bHasFocus && !Button.bBack)
	{
		return {};
	}
	switch (Input)
	{
	case EInput::Xbox:
		return bHasFocus ? "A" : "B";
	case EInput::PlayStation:
		// The multiplication sign looks like the cross on the button, and every font has it.
		return bHasFocus ? "\xC3\x97" : "O";
	default:
		return bHasFocus ? "Enter" : "Esc";
	}
}

std::string ScrollHint(EInput Input)
{
	return Input == EInput::Keyboard ? "Scroll with Page Up and Page Down." : "Scroll with the right stick.";
}

Front::Front(GameClient& InClient, Engine& InDevice, FrontOptions InOptions)
	: Client(InClient)
	, Device(InDevice)
	, Options(std::move(InOptions))
{
}

void Front::Update()
{
	const Screen Seen = Client.See();
	if (!Seen.bLicensed && Seen.Activation == EActivation::None)
	{
		Client.Activate();
	}
}

View Front::Look()
{
	const std::string Before = Last.Name;
	Last = Choose(Client.See());
	ShownAt = Last.Name == Before ? ShownAt : Device.Uptime();
	return Last;
}

View Front::Choose(const Screen& Seen)
{
	if (!bInMenu)
	{
		return {};
	}
	if (bBadgeSettings)
	{
		return LookAtBadge(Seen);
	}
	// First what stands in the way of playing,
	if (Seen.bAsksForCrashLog)
	{
		return AskForLog();
	}
	if (Seen.Update && Seen.Update->bRequired)
	{
		return LookAtUpdate(Seen);
	}
	if (!Seen.bLicensed)
	{
		return LookAtActivation(Seen);
	}
	// and then what is only good to know.
	if (Seen.bLicenceOver && !bClosedEnding)
	{
		return LookAtEnding(Seen.Ending);
	}
	if (Seen.bGoOnline && !bClosedOnline)
	{
		return LookAtOnline(Seen);
	}
	if (Seen.Update && Seen.Update->Version != ClosedUpdate)
	{
		return LookAtUpdate(Seen);
	}
	return {};
}

View Front::LookAtActivation(const Screen& Seen)
{
	if (Seen.bGoOnline)
	{
		return LookAtOnline(Seen);
	}
	if (Seen.EulaToAccept)
	{
		return LookAtEula(*Seen.EulaToAccept);
	}
	if (Seen.Code)
	{
		View Out = Stop("code", "Activate the game", "Sign in on your phone or computer and type this code.",
			{{EPress::OpenActivationPage, "Open the page on this computer", false}});
		Out.Blocks.insert(Out.Blocks.begin(),
			{{EBlock::Code, Seen.Code->Code}, {EBlock::Address, WithoutScheme(Seen.Code->Address)}});
		return Out;
	}
	const bool bWaits = Seen.Activation == EActivation::None || Seen.Activation == EActivation::Renews ||
						Seen.Activation == EActivation::GetsCode;
	return bWaits ? LookAtWaiting(Seen) : LookAtFailure(Seen.Activation);
}

View Front::LookAtEula(const Eula& Shown)
{
	if (EulaVersion != Shown.Version)
	{
		EulaVersion = Shown.Version;
		EulaText = Options.EulaText ? Options.EulaText(Shown.Version) : std::string();
	}
	View Out = Stop("eula", "Game Licence",
		EulaText.empty() ? "Read the Game Licence, and accept it to play. It is at this address:"
						 : "Read the Game Licence, and accept it to play. It is also at this address:",
		{{EPress::AcceptEula, "Accept", false}, {EPress::ReadEula, "Read it in your browser", false}});
	Out.Blocks.push_back({EBlock::Address, WithoutScheme(Shown.Url)});
	if (!EulaText.empty())
	{
		Out.Blocks.push_back({EBlock::Document, EulaText});
	}
	return Out;
}

View Front::LookAtUpdate(const Screen& Seen) const
{
	const UpdateOffer& Offer = *Seen.Update;
	View Out;
	Out.Name = "update " + Offer.Version;
	Out.Heading = "Update ready: v" + Offer.Version;
	Out.bCovers = Offer.bRequired;
	if (Offer.bRequired)
	{
		Out.Blocks.push_back({EBlock::Line,
			"This version is no longer supported. Download v" + Offer.Version + " to keep playing."});
	}
	if (!Offer.Notes.empty())
	{
		Out.Blocks.push_back({EBlock::Document, Offer.Notes});
	}
	const bool bLibrary = !Options.LibraryAddress.empty();
	switch (Seen.Download)
	{
	case EDownload::None:
		break;
	case EDownload::Asks:
		Out.Blocks.push_back({EBlock::Line, "Starting the download in your browser."});
		break;
	case EDownload::Opened:
		Out.Blocks.push_back(
			{EBlock::Line, "Your browser has the download. Quit the game before you install it."});
		break;
	case EDownload::Failed:
		Out.Blocks.push_back({EBlock::Line,
			bLibrary ? "The download didn't start. Try again in a minute, or get it from your library."
					 : "The download didn't start. Try again in a minute."});
		break;
	}
	Out.Buttons = {{EPress::Download, "Download", false}};
	if (Seen.Download == EDownload::Failed && bLibrary)
	{
		Out.Buttons.push_back({EPress::OpenLibrary, "Open your library", false});
	}
	Out.Buttons.push_back(Offer.bRequired ? ViewButton{EPress::QuitGame, "Quit the game", false}
										  : ViewButton{EPress::Close, "Later", true});
	return Out;
}

View Front::LookAtBadge(const Screen& Seen) const
{
	const ViewButton Back = {EPress::Close, "Back", true};
	if (Seen.LicenceKind != "creator")
	{
		View Out = MakeView("badge", "Your badge", "Only a creator copy of the game shows a badge.");
		Out.Buttons = {Back};
		return Out;
	}
	const bool bHidden = Client.IsBadgeHidden();
	View Out = MakeView("badge", "Your badge",
		bHidden ? "It is hidden until you show it again, or start the game anew."
				: "Your viewers see your code in a corner of the screen while you play.");
	if (!Options.BadgeKey.empty())
	{
		Out.Blocks.push_back({EBlock::Line, Options.BadgeKey + " hides it and shows it at any time."});
	}
	Out.Blocks.push_back({EBlock::Line, "You choose its corner and its size in your dashboard."});
	Out.Buttons = {{EPress::ToggleBadge, bHidden ? "Show the badge" : "Hide the badge", false}, Back};
	return Out;
}

bool Front::Press(EPress Which)
{
	// Whoever pressed a key when this screen had just come meant another one. Nobody accepts an agreement or
	// sends a log like that.
	if (Device.Uptime() - ShownAt < ReadingSeconds)
	{
		return false;
	}
	const Screen Seen = Client.See();
	switch (Which)
	{
	case EPress::AcceptEula:
		Client.AcceptEula();
		break;
	case EPress::ReadEula:
		if (Seen.EulaToAccept)
		{
			Device.OpenUrl(Seen.EulaToAccept->Url);
		}
		break;
	case EPress::OpenActivationPage:
		if (Seen.Code)
		{
			Device.OpenUrl(Seen.Code->Address);
		}
		break;
	case EPress::GetNewCode:
		Client.Activate();
		break;
	case EPress::RetryNow:
		Client.HurryUp();
		break;
	case EPress::Download:
		Client.Download();
		break;
	case EPress::OpenLibrary:
		if (!WebScheme(Options.LibraryAddress).empty())
		{
			Device.OpenUrl(Options.LibraryAddress);
		}
		break;
	case EPress::SendCrashLog:
	case EPress::KeepCrashLog:
		Client.SendCrashLog(Which == EPress::SendCrashLog);
		break;
	case EPress::ToggleBadge:
		Client.ToggleBadge();
		break;
	case EPress::Close:
		bClosedEnding = bClosedEnding || Last.Name == "ending";
		bClosedOnline = bClosedOnline || Last.Name == "go-online";
		bBadgeSettings = false;
		if (Seen.Update && Last.Name == "update " + Seen.Update->Version)
		{
			ClosedUpdate = Seen.Update->Version;
		}
		break;
	case EPress::QuitGame:
		return true;
	}
	return false;
}

bool Front::Start()
{
	// Whoever waits for their main menu is not in play, whatever the game has said last. Otherwise a required
	// update that came during play would leave them with no menu, and with no screen that says why.
	bInMenu = true;
	if (!Client.MayPlay() || Client.See().bAsksForCrashLog)
	{
		return false;
	}
	Client.Play();
	return true;
}

void Front::SetInMenu(bool bNow)
{
	bInMenu = bNow;
}

void Front::OpenBadgeSettings()
{
	bBadgeSettings = true;
}

View Front::DescribeProblem(const std::string& Problem)
{
	return Stop("problem", "StreamerPay isn't set up in this build", Problem);
}

}
