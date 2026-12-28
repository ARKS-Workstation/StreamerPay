#include "Fake.h"
#include "Tests.h"

#include "StreamerPayCore/Design.h"
#include "StreamerPayCore/Front.h"
#include "Text.h"

#include <memory>

using namespace StreamerPay;

namespace
{

/** A game with the SDK's screens before it. */
struct Shown
{
	FakeEngine Device;
	std::unique_ptr<GameClient> Client;
	std::unique_ptr<Front> Screens;

	explicit Shown(FrontOptions Options = {})
	{
		Launch(std::move(Options));
	}
	void Launch(FrontOptions Options = {})
	{
		Screens.reset();
		// What the run before has asked for went with it.
		Device.Waiting.clear();
		Client = std::make_unique<GameClient>(FakeServer::Config(), Device);
		Screens = std::make_unique<Front>(*Client, Device, std::move(Options));
		// The first one finds that there is no licence, and the second one asks for a code.
		Tick();
		Tick();
	}
	void Tick()
	{
		Client->Update();
		Screens->Update();
	}
	void Pass(double Seconds)
	{
		Device.Pass(Seconds);
		Tick();
	}
	View Look() const
	{
		return Screens->Look();
	}
	/** Presses the button with this label, as a player would: a moment after the screen has come. */
	bool Press(const std::string& Label)
	{
		const View Seen = Look();
		Device.Pass(0.5);
		for (const ViewButton& Button : Seen.Buttons)
		{
			if (Button.Label == Label)
			{
				return Screens->Press(Button.Does);
			}
		}
		Testing::Check(false, "there is such a button", __FILE__, __LINE__, Label);
		return false;
	}
	/** The address that was opened last. */
	std::string Opened() const
	{
		return Device.Opened.empty() ? "" : Device.Opened.back();
	}
	std::string InstallId() const
	{
		return Testing::Text(Device.Body("/device-codes"), "install_id");
	}
	void Activate(const std::string& Kind = "purchase")
	{
		Tick();
		Device.Answer("/device-codes", 200, FakeServer::Codes());
		Tick();
		Client->AcceptEula();
		Pass(5);
		Device.Answer("/token", 200, FakeServer::Tokens(Device.Clock, InstallId(), Kind));
		Tick();
		EXPECT(Client->MayPlay());
	}
};

/** The first block of this kind; empty if there is none. */
std::string Part(const View& Seen, EBlock Kind)
{
	for (const ViewBlock& Block : Seen.Blocks)
	{
		if (Block.Kind == Kind)
		{
			return Block.Text;
		}
	}
	return "";
}

bool Says(const View& Seen, const std::string& Words)
{
	for (const ViewBlock& Block : Seen.Blocks)
	{
		if (Block.Kind == EBlock::Line && Block.Text.find(Words) != std::string::npos)
		{
			return true;
		}
	}
	return Seen.Heading.find(Words) != std::string::npos;
}

/** About how high a text is in the column. A letter is a little over half as wide as it is high. */
float HeightOf(const std::string& Text, float Size)
{
	const float Letters = Design::ColumnWidth / (Size * 0.55F);
	return Size * 1.2F * static_cast<float>(static_cast<int>(static_cast<float>(Text.size()) / Letters) + 1);
}

/** About how high a screen is, in pixels of the design. */
float HeightOf(const View& Seen)
{
	float Height = HeightOf(Seen.Heading, Design::HeadingSize) + Design::Space32;
	for (const ViewBlock& Block : Seen.Blocks)
	{
		Height += Design::Space24;
		Height +=
			Block.Kind == EBlock::Document
				? Design::DocumentHeight + 2 * Design::Space24 + Design::Space12 +
					  HeightOf("Scroll", Design::TextSize)
				: HeightOf(Block.Text, Block.Kind == EBlock::Code ? Design::CodeSize : Design::TextSize);
	}
	const float Button = Design::FocusHeight + 2 * (Design::FocusWidth + Design::FocusGap);
	return Height + static_cast<float>(Seen.Buttons.size()) * (Button + Design::Space8);
}

/** What holds for every screen, whatever it says. */
View Check(const View& Seen)
{
	Testing::Check(HeightOf(Seen) < 1000, "it fits on the screen", __FILE__, __LINE__,
		Seen.Name + " is " + std::to_string(HeightOf(Seen)) + " high");
	int Backs = 0;
	for (const ViewButton& Button : Seen.Buttons)
	{
		Backs += Button.bBack ? 1 : 0;
		EXPECT(!Button.Label.empty() && (Button.Does != EPress::QuitGame || !Button.bBack));
	}
	EXPECT(Backs <= 1 && !Seen.Name.empty() && !Seen.Heading.empty());
	EXPECT(Seen.Buttons.empty() == (Seen.Name == "waits"));
	// Sentence case, and nobody shouts.
	for (const ViewBlock& Block : Seen.Blocks)
	{
		EXPECT(!Block.Text.empty());
		EXPECT(Block.Kind != EBlock::Line || (Block.Text.find('!') == std::string::npos &&
												 (Block.Text.back() == '.' || Block.Text.back() == ':')));
	}
	return Seen;
}

void TestWayIn()
{
	Testing::Begin("Screens: from a new install to the game's menu");
	Shown Game;
	View Seen = Check(Game.Look());
	EXPECT(Seen.bCovers && Says(Seen, "We're getting your code.") && !Game.Screens->Start());
	Game.Device.Answer("/device-codes", 200, FakeServer::Codes("2.0.0"));
	Game.Tick();
	Seen = Check(Game.Look());
	EXPECT_SAME(Seen.Heading, "Game Licence");
	EXPECT_SAME(Part(Seen, EBlock::Address), "streamerpay.example/terms/game-licence");
	EXPECT(Part(Seen, EBlock::Code).empty() && Part(Seen, EBlock::Document).empty() &&
		   Seen.Buttons.front().Label == "Accept");
	Game.Press("Read it in your browser");
	EXPECT(Game.Opened() == "https://streamerpay.example/terms/game-licence");
	Game.Press("Accept");
	Seen = Check(Game.Look());
	EXPECT_SAME(Part(Seen, EBlock::Code), "WDJB-MJHT");
	EXPECT_SAME(Part(Seen, EBlock::Address), "streamerpay.example/activate");
	EXPECT_SAME(Part(Seen, EBlock::Line), "Sign in on your phone or computer and type this code.");
	Game.Press("Open the page on this computer");
	EXPECT(Game.Opened() == "https://streamerpay.example/activate");
	EXPECT(Game.Press("Quit the game"));
	Game.Pass(5);
	EXPECT_SAME(Testing::Text(Game.Device.Body("/token"), "eula_version"), "2.0.0");
	Game.Device.Answer("/token", 200, FakeServer::Tokens(Game.Device.Clock, Game.InstallId()));
	Game.Tick();
	EXPECT(Game.Look().IsEmpty() && !Game.Client->See().bPlays);
	EXPECT(Game.Screens->Start() && Game.Client->See().bPlays && Game.Screens->Start());

	Testing::Begin("Screens: a text of the agreement that is built in is shown");
	FrontOptions Options;
	Options.EulaText = [](const std::string& Version)
	{ return Version == "1.2.0" ? "## 1. The short version" : ""; };
	Shown Built(Options);
	Built.Device.Answer("/device-codes", 200, FakeServer::Codes());
	Built.Tick();
	EXPECT_SAME(Part(Built.Look(), EBlock::Document), "## 1. The short version");
	EXPECT(Says(Check(Built.Look()), "also at this address"));
}

void TestTrouble()
{
	Testing::Begin("Screens: no connection, and nobody who answers");
	Shown Game;
	Game.Device.Drop();
	Game.Tick();
	EXPECT(Says(Check(Game.Look()), "We'll retry in 2 seconds.") &&
		   Says(Game.Look(), "Can't reach StreamerPay"));
	Game.Device.Pass(1);
	EXPECT(Says(Game.Look(), "We'll retry in 1 second."));
	Game.Press("Retry now");
	Game.Tick();
	EXPECT(Game.Device.Waits("/device-codes") && Says(Check(Game.Look()), "We're trying again."));
	EXPECT(Game.Look().Buttons.size() == 2);
	Game.Device.bNetwork = false;
	EXPECT(Says(Check(Game.Look()), "This computer is offline."));
	Game.Device.bNetwork = true;

	Testing::Begin("Screens: an activation that was turned down is not started again by itself");
	Game.Device.Answer("/device-codes", 200, FakeServer::Codes());
	Game.Tick();
	Game.Press("Accept");
	Game.Pass(5);
	Game.Device.Answer("/token", 400, FakeServer::Error("access_denied"));
	Game.Tick();
	const size_t Asked = Game.Device.Count("/device-codes");
	Game.Pass(60);
	EXPECT(Says(Check(Game.Look()), "turned down") && Game.Device.Count("/device-codes") == Asked);
	Game.Press("Get a new code");
	Game.Tick();
	EXPECT(Game.Device.Count("/device-codes") == Asked + 1);

	Testing::Begin("Screens: each end of an activation has words of its own");
	for (const auto& [Code, Words] : {std::pair{"licence_suspended", "on hold"},
			 std::pair{"licence_ended", "has ended"}, std::pair{"a_later_code", "didn't work"}})
	{
		Shown Other;
		Other.Device.Answer("/device-codes", 200, FakeServer::Codes());
		Other.Tick();
		Other.Press("Accept");
		Other.Pass(5);
		Other.Device.Answer("/token", 400, FakeServer::Error(Code));
		Other.Tick();
		EXPECT(Says(Check(Other.Look()), Words));
	}
	Shown Late;
	Late.Device.Answer("/device-codes", 200, FakeServer::Codes());
	Late.Tick();
	Late.Press("Accept");
	Late.Pass(5);
	Late.Device.Answer("/token", 200, FakeServer::Tokens(Late.Device.Clock - 40 * DayMs, Late.InstallId()));
	Late.Tick();
	EXPECT(Says(Check(Late.Look()), "date on this computer is wrong"));

	Testing::Begin("Screens: a build whose settings are wrong says so");
	EXPECT(Says(Check(Front::DescribeProblem("There is no licence key.")), "There is no licence key."));
}

void TestEndings()
{
	Testing::Begin("Screens: the last session is announced in a menu, and never during play");
	Shown Game;
	Game.Activate();
	EXPECT(Game.Screens->Start());
	Game.Screens->SetInMenu(false);
	Game.Device.Pass(static_cast<double>(DaySeconds) + 1);
	Game.Tick();
	Game.Device.Answer("/token/refresh", 400, FakeServer::Error("licence_ended"));
	Game.Tick();
	EXPECT(Game.Look().IsEmpty());
	Game.Screens->SetInMenu(true);
	View Seen = Check(Game.Look());
	EXPECT(Says(Seen, "This copy has ended") && Says(Seen, "You can play until you quit.") && !Seen.bCovers);
	Game.Press("OK");
	EXPECT(Game.Look().IsEmpty() && Game.Client->MayPlay());

	Testing::Begin("Screens: a copy that had ended is tried first at the next start");
	Game.Client->Quit();
	Game.Device.Drop();
	Game.Launch();
	EXPECT(Says(Check(Game.Look()), "We're checking your copy.") && !Game.Device.Waits("/device-codes"));
	Game.Device.Drop();
	Game.Tick();
	EXPECT(Says(Check(Game.Look()), "Can't reach StreamerPay"));
	Game.Press("Retry now");
	Game.Tick();
	Game.Device.Answer("/token/refresh", 403, FakeServer::Error("licence_suspended"));
	Game.Tick();
	EXPECT(Says(Check(Game.Look()), "on hold"));
	Game.Client->Quit();
	Game.Launch();
	Game.Device.bNetwork = false;
	EXPECT(Says(Check(Game.Look()), "so we can check your copy"));
	Game.Device.bNetwork = true;
	Game.Device.Answer("/token/refresh", 400, FakeServer::Error("licence_ended"));
	Game.Tick();
	Game.Tick();
	EXPECT(Game.Device.Waits("/device-codes"));

	Testing::Begin("Screens: going online once, before the licence runs out and after");
	Shown Away;
	Away.Activate();
	Away.Client->Quit();
	Away.Device.bNetwork = false;
	Away.Device.Pass(28 * static_cast<double>(DaySeconds) - 10);
	Away.Launch();
	EXPECT(Says(Check(Away.Look()), "in the next 2 days") && Away.Screens->Start());
	Away.Device.Pass(static_cast<double>(DaySeconds));
	EXPECT(Says(Away.Look(), "by tomorrow"));
	Away.Device.Pass(static_cast<double>(DaySeconds));
	EXPECT(Says(Away.Look(), "today"));
	Away.Press("OK");
	EXPECT(Away.Look().IsEmpty());
	Away.Device.Pass(static_cast<double>(DaySeconds));
	Seen = Check(Away.Look());
	EXPECT(Seen.bCovers && Says(Seen, "offline for 30 days") && !Away.Client->MayPlay());
}

void TestPrompts()
{
	Testing::Begin("Screens: an update that can wait");
	FrontOptions Options;
	Options.LibraryAddress = "https://streamerpay.example/library";
	Shown Game(Options);
	Game.Activate();
	Game.Device.Answer("/manifest", 200, FakeServer::Manifest(1, "1.3.0"));
	Game.Tick();
	View Seen = Check(Game.Look());
	EXPECT_SAME(Seen.Heading, "Update ready: v1.3.0");
	EXPECT_SAME(Part(Seen, EBlock::Document), "Chapter 3 is here.");
	EXPECT(Part(Seen, EBlock::Line).empty() && !Seen.bCovers && Game.Screens->Start());
	Game.Screens->SetInMenu(false);
	EXPECT(Game.Look().IsEmpty());
	Game.Screens->SetInMenu(true);
	Game.Press("Download");
	EXPECT(Says(Check(Game.Look()), "Starting the download"));
	Game.Device.Drop();
	Game.Tick();
	EXPECT(Says(Check(Game.Look()), "didn't start") && Game.Look().Buttons.size() == 3);
	Game.Press("Open your library");
	EXPECT(Game.Opened() == "https://streamerpay.example/library");
	Game.Press("Later");
	EXPECT(Game.Look().IsEmpty());

	Testing::Begin("Screens: the next version asks again, and one that has to be installed stops the game");
	Game.Pass(6 * 3600 + 1);
	Game.Device.Answer("/manifest", 200, FakeServer::Manifest(2, "1.4.0"));
	Game.Tick();
	EXPECT(Says(Game.Look(), "v1.4.0"));
	Game.Pass(6 * 3600 + 1);
	Game.Device.Answer("/manifest", 200, FakeServer::Manifest(3, "1.5.0", true));
	Game.Tick();
	Seen = Check(Game.Look());
	EXPECT_SAME(
		Part(Seen, EBlock::Line), "This version is no longer supported. Download v1.5.0 to keep playing.");
	EXPECT(Seen.bCovers && Seen.Buttons.back().Does == EPress::QuitGame && !Game.Screens->Start());

	Testing::Begin("Screens: an update that has to be installed and came during play is shown at the way "
				   "back to the menu");
	Shown Played;
	Played.Activate();
	EXPECT(Played.Screens->Start());
	Played.Screens->SetInMenu(false);
	Played.Device.Answer("/manifest", 200, FakeServer::Manifest(1, "1.4.0", true));
	Played.Tick();
	EXPECT(Played.Look().IsEmpty());
	// The game loads its menu again, and asks whether that may open. It says nothing else before it does.
	EXPECT(!Played.Screens->Start());
	EXPECT(Says(Check(Played.Look()), "no longer supported"));

	Testing::Begin("Screens: the question about the log comes first");
	Shown Crashed;
	Crashed.Launch();
	Seen = Check(Crashed.Look());
	EXPECT(Says(Seen, "crashed last time") && Seen.Buttons.front().Label == "Send the log");
	Crashed.Activate();
	EXPECT(!Crashed.Screens->Start());
	Crashed.Press("Don't send it");
	EXPECT(Crashed.Look().IsEmpty() && Crashed.Screens->Start() && Crashed.Device.Count("/crashes") == 0);
	Crashed.Launch();
	Crashed.Press("Send the log");
	Crashed.Tick();
	EXPECT(Crashed.Device.Count("/crashes") == 1);

	Testing::Begin("Screens: the badge can be switched off without a keyboard");
	Shown Bought;
	Bought.Activate();
	Bought.Screens->OpenBadgeSettings();
	EXPECT(Says(Check(Bought.Look()), "Only a creator copy"));
	FrontOptions Keys;
	Keys.BadgeKey = "F8";
	Shown Creator(Keys);
	Creator.Activate("creator");
	Creator.Device.Answer("/creator-badge", 200, FakeServer::Badge());
	Creator.Tick();
	EXPECT(Creator.Screens->Start() && Creator.Client->See().Badge);
	Creator.Screens->OpenBadgeSettings();
	EXPECT(Says(Check(Creator.Look()), "F8 hides it"));
	Creator.Press("Hide the badge");
	EXPECT(!Creator.Client->See().Badge && Says(Check(Creator.Look()), "It is hidden"));
	Creator.Press("Show the badge");
	EXPECT(Creator.Client->See().Badge.has_value());
	Creator.Press("Back");
	EXPECT(Creator.Look().IsEmpty());

	Testing::Begin("Screens: the same places as long as only words change");
	View First = Front::DescribeProblem("One.");
	View Second = Front::DescribeProblem("Two.");
	EXPECT(First.HasPlacesOf(Second));
	Second.Buttons.push_back({});
	EXPECT(!First.HasPlacesOf(Second));
	First.Blocks[0].Kind = EBlock::Document;
	Second = First;
	EXPECT(First.HasPlacesOf(Second));
	Second.Blocks[0].Text = "Two.";
	EXPECT(!First.HasPlacesOf(Second) && !First.HasPlacesOf({}));

	Testing::Begin("Screens: a key that was pressed before anybody could read the screen does nothing");
	Shown Fast;
	Fast.Launch();
	EXPECT(Fast.Look().Name == "crash-log");
	Fast.Device.Pass(0.4);
	Fast.Screens->Press(EPress::SendCrashLog);
	EXPECT(Fast.Look().Name == "crash-log" && !Fast.Screens->Press(EPress::QuitGame));
	Fast.Device.Pass(0.1);
	Fast.Screens->Press(EPress::KeepCrashLog);
	Fast.Device.Answer("/device-codes", 200, FakeServer::Codes());
	Fast.Tick();
	EXPECT(Fast.Look().Name == "eula");
	Fast.Screens->Press(EPress::AcceptEula);
	EXPECT(Fast.Look().Name == "eula" && Fast.Press("Quit the game"));

	Testing::Begin("Screens: the keys in the labels");
	EXPECT(ScrollHint(EInput::Keyboard) != ScrollHint(EInput::Xbox));
	const ViewButton Next = {EPress::Download, "Download", false};
	const ViewButton Back = {EPress::Close, "Later", true};
	EXPECT_SAME(KeyHint(Next, true, EInput::Keyboard), "Enter");
	EXPECT_SAME(KeyHint(Next, false, EInput::Keyboard), "");
	EXPECT_SAME(KeyHint(Back, false, EInput::Keyboard), "Esc");
	EXPECT_SAME(KeyHint(Back, false, EInput::Xbox) + KeyHint(Back, true, EInput::Xbox), "BA");
	EXPECT_SAME(
		KeyHint(Back, false, EInput::PlayStation) + KeyHint(Next, true, EInput::PlayStation), "O\xC3\x97");
	EXPECT(GamepadNamed("DualSense") == EInput::PlayStation &&
		   GamepadNamed("PS4Controller") == EInput::PlayStation);
	EXPECT(GamepadNamed("XInputController") == EInput::Xbox && GamepadNamed("") == EInput::Xbox);
}

}

void TestFront()
{
	TestWayIn();
	TestTrouble();
	TestEndings();
	TestPrompts();
}
