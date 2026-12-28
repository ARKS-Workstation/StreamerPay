#include "StreamerPayCore/Front.h"

#include "Text.h"

#include <utility>

namespace StreamerPay
{

namespace
{

/** As people write an address: without the part that every address has. */
std::string WithoutScheme(const std::string& Url)
{
	const size_t Scheme = Url.find("://");
	std::string Out = Scheme == std::string::npos ? Url : Url.substr(Scheme + 3);
	return Out.substr(0, Out.find_last_not_of('/') + 1);
}

ViewButton QuitButton()
{
	return {EPress::QuitGame, "Quit the game", false};
}

/** One that is good to know. The player closes it. */
View Notice(std::string Name, std::string Heading, std::string Line)
{
	View Out;
	Out.Name = std::move(Name);
	Out.Heading = std::move(Heading);
	Out.Lines = {std::move(Line)};
	Out.Buttons = {{EPress::Close, "OK", true}};
	return Out;
}

/** One that stands in the way of playing. */
View Stop(std::string Name, std::string Heading, std::vector<std::string> Lines)
{
	View Out;
	Out.Name = std::move(Name);
	Out.Heading = std::move(Heading);
	Out.Lines = std::move(Lines);
	Out.Buttons = {QuitButton()};
	Out.bCovers = true;
	return Out;
}

/** An activation that came to nothing. */
View NoActivation(EActivation Why)
{
	View Out;
	switch (Why)
	{
	case EActivation::TurnedDown:
		Out = Stop("turned-down", "The activation was turned down",
			{"Somebody chose \"That's not me\" on the activation page. If you want to play here, get a new "
			 "code."});
		break;
	case EActivation::WrongDate:
		Out = Stop("wrong-date", "The date on this computer is wrong",
			{"It is so far ahead that your license looks as if it had run out. Set the date and time right, "
			 "then get "
			 "a new code."});
		break;
	case EActivation::OnHold:
		Out = Stop("on-hold", "This copy is on hold",
			{"There is an open question about the payment for this copy. Once it is settled, you can "
			 "activate the "
			 "game."});
		break;
	case EActivation::CopyEnded:
		Out = Stop("copy-ended", "This copy has ended",
			{"It can't be activated any more. If you have another copy of the game, get a new code for that "
			 "one."});
		break;
	default:
		Out = Stop("no-activation", "The activation didn't work", {"Get a new code and try again."});
		break;
	}
	Out.Buttons.insert(Out.Buttons.begin(), {EPress::GetNewCode, "Get a new code", false});
	return Out;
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
	View Out;
	Out.Name = "crash-log";
	Out.Heading = "The game crashed last time";
	Out.Lines = {
		"May we have its log? It says what the game did before it crashed, and helps us fix it. The names "
		"of your account and your computer are taken out first."};
	Out.Buttons = {
		{EPress::SendCrashLog, "Send the log", false}, {EPress::KeepCrashLog, "Don't send it", true}};
	return Out;
}

View LookAtOnline(const Screen& Seen)
{
	if (!Seen.bLicensed)
	{
		return Stop("go-online", "Go online once",
			{"This computer has been offline for 30 days. Connect it to the internet to play on."});
	}
	const std::string Left = Seen.DaysLeft > 1	  ? "in the next " + std::to_string(Seen.DaysLeft) + " days"
							 : Seen.DaysLeft == 1 ? "by tomorrow"
												  : "today";
	return Notice("go-online", "Go online once",
		"Connect this computer to the internet " + Left +
			". After that you can play offline for another 30 days.");
}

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
	const Screen Seen = Client.See();
	const bool bNewUpdate = Seen.Update && Seen.Update->Version != ClosedUpdate;
	Last = !bInMenu								   ? View()
		   : bBadgeSettings						   ? LookAtBadge(Seen)
		   : Seen.bAsksForCrashLog				   ? AskForLog()
		   : Seen.Update && Seen.Update->bRequired ? LookAtUpdate(Seen)
		   : !Seen.bLicensed					   ? LookAtActivation(Seen)
		   : Seen.bLicenceOver && !bClosedEnding   ? LookAtEnding(Seen.Ending)
		   : Seen.bGoOnline && !bClosedOnline	   ? LookAtOnline(Seen)
		   : bNewUpdate							   ? LookAtUpdate(Seen)
												   : View();
	return Last;
}

View Front::LookAtActivation(const Screen& Seen)
{
	if (Seen.bGoOnline)
	{
		return LookAtOnline(Seen);
	}
	switch (Seen.Activation)
	{
	case EActivation::None:
	case EActivation::Renews:
	case EActivation::GetsCode:
	{
		const bool bRenews = Seen.Activation == EActivation::Renews;
		if (!Seen.bHasNetwork)
		{
			return bRenews ? Stop("offline", "Go online once",
								 {"Connect this computer to the internet, so we can check your copy."})
						   : Stop("offline", "Activate the game",
								 {"This computer is offline. Connect it to the internet, and your code shows "
								  "up here."});
		}
		if (Seen.RetrySeconds == 0)
		{
			return bRenews ? Stop("waits", "One moment", {"We're checking your copy."})
						   : Stop("waits", "Activate the game", {"We're getting your code."});
		}
		View Out = Stop("retries", "Can't reach StreamerPay",
			{"We'll retry in " + std::to_string(Seen.RetrySeconds) +
				(Seen.RetrySeconds == 1 ? " second." : " seconds.")});
		Out.Buttons.insert(Out.Buttons.begin(), {EPress::RetryNow, "Retry now", false});
		return Out;
	}
	case EActivation::ShowsEula:
	{
		const Eula& Shown = *Seen.EulaToAccept;
		if (EulaVersion != Shown.Version)
		{
			EulaVersion = Shown.Version;
			EulaText = Options.EulaText ? Options.EulaText(Shown.Version) : std::string();
		}
		View Out = Stop("eula", "Game Licence", {});
		Out.Document = EulaText;
		Out.Lines = {EulaText.empty()
						 ? "Read the Game Licence, and accept it to play. It is at this address:"
						 : "Read the Game Licence, and accept it to play. It is also at this address:"};
		Out.Address = WithoutScheme(Shown.Url);
		Out.Buttons = {{EPress::AcceptEula, "Accept", false},
			{EPress::ReadEula, "Read it in your browser", false}, QuitButton()};
		return Out;
	}
	case EActivation::ShowsCode:
	{
		View Out =
			Stop("code", "Activate the game", {"Sign in on your phone or computer and type this code."});
		Out.Code = Seen.Code->Code;
		Out.Address = WithoutScheme(Seen.Code->Address);
		Out.Buttons.insert(
			Out.Buttons.begin(), {EPress::OpenActivationPage, "Open the page on this computer", false});
		return Out;
	}
	default:
		return NoActivation(Seen.Activation);
	}
}

View Front::LookAtUpdate(const Screen& Seen) const
{
	const UpdateOffer& Offer = *Seen.Update;
	View Out;
	Out.Name = "update " + Offer.Version;
	Out.Heading = "Update ready: v" + Offer.Version;
	Out.Document = Offer.Notes;
	Out.bCovers = Offer.bRequired;
	if (Offer.bRequired)
	{
		Out.Lines = {"This version is no longer supported. Download v" + Offer.Version + " to keep playing."};
	}
	switch (Seen.Download)
	{
	case EDownload::Asks:
		Out.Lines.emplace_back("Starting the download in your browser.");
		break;
	case EDownload::Opened:
		Out.Lines.emplace_back("Your browser has the download. Quit the game before you install it.");
		break;
	case EDownload::Failed:
		Out.Lines.emplace_back(
			Options.LibraryAddress.empty()
				? "The download didn't start. Try again in a minute."
				: "The download didn't start. Try again in a minute, or get it from your library.");
		break;
	default:
		break;
	}
	Out.Buttons = {{EPress::Download, "Download", false}};
	if (Seen.Download == EDownload::Failed && !Options.LibraryAddress.empty())
	{
		Out.Buttons.push_back({EPress::OpenLibrary, "Open your library", false});
	}
	Out.Buttons.push_back(Offer.bRequired ? QuitButton() : ViewButton{EPress::Close, "Later", true});
	return Out;
}

View Front::LookAtBadge(const Screen& Seen) const
{
	View Out;
	Out.Name = "badge";
	Out.Heading = "Your badge";
	if (Seen.LicenceKind != "creator")
	{
		Out.Lines = {"Only a creator copy of the game shows a badge."};
		Out.Buttons = {{EPress::Close, "Back", true}};
		return Out;
	}
	const bool bHidden = Client.IsBadgeHidden();
	Out.Lines = {bHidden ? "It is hidden until you show it again, or start the game anew."
						 : "Your viewers see your code in a corner of the screen while you play."};
	if (!Options.BadgeKey.empty())
	{
		Out.Lines.push_back(Options.BadgeKey + " hides it and shows it at any time.");
	}
	Out.Lines.emplace_back("You choose its corner and its size in your dashboard.");
	Out.Buttons = {{EPress::ToggleBadge, bHidden ? "Show the badge" : "Hide the badge", false},
		{EPress::Close, "Back", true}};
	return Out;
}

bool Front::Press(EPress Which)
{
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
	if (!Client.MayPlay() || Client.See().bAsksForCrashLog)
	{
		return false;
	}
	Client.Play();
	bInMenu = true;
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
	return Stop("problem", "StreamerPay isn't set up in this build", {Problem});
}

}
