#include "Fake.h"
#include "Tests.h"

#include "Text.h"

#include <memory>

using namespace StreamerPay;

namespace
{

/** A game on a device of its own. */
struct Game
{
	GameConfig Config = FakeServer::Config();
	FakeEngine Device;
	std::unique_ptr<GameClient> Client;

	void Launch()
	{
		Client = std::make_unique<GameClient>(Config, Device);
		Client->Update();
	}
	void Update()
	{
		Client->Update();
	}
	/** Time passes, and nobody answers what is asked in it. */
	void Pass(double Seconds)
	{
		for (double Left = Seconds; Left > 0; Left -= 5)
		{
			Device.Pass(Left < 5 ? Left : 5);
			Client->Update();
		}
	}
	/** The player asks for a code and accepts the agreement, until the code is shown. */
	void ShowCode()
	{
		Client->Activate();
		Update();
		Device.Answer("/device-codes", 200, FakeServer::Codes());
		Update();
		Client->AcceptEula();
		Device.Pass(5);
		Update();
	}
	void Activate(const std::string& Kind = "purchase")
	{
		Launch();
		FakeServer::Activate(Device, *Client, Kind);
	}
	std::string InstallId() const
	{
		return Testing::Text(Device.Body("/device-codes"), "install_id");
	}
};

void TestActivations()
{
	Testing::Begin("Activation: a date that is far ahead is named as the reason");
	{
		Game Horror;
		Horror.Device.Ahead = -40 * DaySeconds;
		Horror.Launch();
		Horror.ShowCode();
		const int64_t Theirs = Horror.Device.Clock - 40 * DayMs;
		Horror.Device.Answer("/token", 200, FakeServer::Tokens(Theirs, Horror.InstallId()));
		Horror.Update();
		EXPECT(Horror.Client->See().Activation == EActivation::WrongDate && !Horror.Client->MayPlay());
		// Set right, the next one goes well.
		Horror.Device.Clock = Theirs;
		Horror.ShowCode();
		Horror.Device.Answer("/token", 200, FakeServer::Tokens(Theirs, Horror.InstallId()));
		Horror.Update();
		EXPECT(Horror.Client->MayPlay() && Horror.Client->See().Activation == EActivation::None);
	}

	Testing::Begin("Activation: it says why it came to nothing");
	const std::pair<const char*, EActivation> Ends[] = {{"access_denied", EActivation::TurnedDown},
		{"licence_suspended", EActivation::OnHold}, {"licence_ended", EActivation::CopyEnded},
		{"invalid_grant", EActivation::Failed}, {"a_later_code", EActivation::Failed}};
	for (const auto& [Code, Expected] : Ends)
	{
		Game Horror;
		Horror.Launch();
		Horror.ShowCode();
		Horror.Device.Answer("/token", 400, FakeServer::Error(Code));
		Horror.Update();
		EXPECT(Horror.Client->See().Activation == Expected && !Horror.Client->See().Code);
		Horror.Client->Activate();
		EXPECT(Horror.Client->See().Activation == EActivation::GetsCode);
	}

	Testing::Begin("Activation: when the server gives no code, it waits, and the player can hurry it up");
	{
		Game Horror;
		Horror.Launch();
		Horror.Client->Activate();
		Horror.Update();
		Horror.Device.Drop();
		Horror.Update();
		EXPECT(Horror.Client->See().Activation == EActivation::GetsCode);
		EXPECT(Horror.Client->See().RetrySeconds == 2 && !Horror.Device.Waits("/device-codes"));
		Horror.Client->HurryUp();
		Horror.Update();
		EXPECT(Horror.Device.Waits("/device-codes"));
		Horror.Device.Answer("/device-codes", 404, FakeServer::Error("game_not_found"));
		Horror.Update();
		EXPECT(Horror.Client->See().Activation == EActivation::Failed);
		// By itself nobody asks again after a no. When the player wants another code, that is at once.
		Horror.Pass(60);
		EXPECT(!Horror.Device.Waits("/device-codes"));
		Horror.Client->Activate();
		Horror.Update();
		EXPECT(Horror.Device.Waits("/device-codes"));
	}

	Testing::Begin("Activation: a late answer about an old code does not end the new one");
	{
		Game Horror;
		Horror.Launch();
		Horror.ShowCode();
		EXPECT(Horror.Device.Waits("/token"));
		Horror.Device.Pass(900);
		Horror.Update();
		Horror.Device.Answer("/device-codes", 200, FakeServer::Codes());
		Horror.Update();
		EXPECT(Horror.Client->See().Code.has_value());
		Horror.Device.Answer("/token", 400, FakeServer::Error("access_denied"));
		Horror.Update();
		EXPECT(Horror.Client->See().Code.has_value());
	}

	Testing::Begin("Activation: the name of the device is one that the server takes");
	{
		Game Horror;
		Horror.Device.Name = std::string(99, 'x') + "\xF0\x9F\x8E\xAE";
		Horror.Launch();
		Horror.Client->Activate();
		Horror.Update();
		EXPECT_SAME(Testing::Text(Horror.Device.Body("/device-codes"), "device_name"), std::string(99, 'x'));
		Game Nameless;
		Nameless.Device.Name = "";
		Nameless.Launch();
		Nameless.Client->Activate();
		Nameless.Update();
		EXPECT_SAME(Testing::Text(Nameless.Device.Body("/device-codes"), "device_name"), "Computer");
	}
}

void TestLicences()
{
	Testing::Begin("Licence: why this session is the last one");
	const std::pair<const char*, EEnding> Ends[] = {
		{"licence_ended", EEnding::CopyEnded}, {"refresh_token_reused", EEnding::UsedElsewhere}};
	for (const auto& [Code, Expected] : Ends)
	{
		Game Horror;
		Horror.Activate();
		Horror.Client->Play();
		Horror.Device.Pass(static_cast<double>(DaySeconds) + 1);
		Horror.Update();
		Horror.Device.Answer("/token/refresh", 400, FakeServer::Error(Code));
		Horror.Update();
		EXPECT(Horror.Client->See().bLicenceOver && Horror.Client->See().Ending == Expected);
		EXPECT(Horror.Client->MayPlay());
	}
	{
		Game Horror;
		Horror.Activate();
		Horror.Client->Play();
		Horror.Device.Answer("/manifest", 401, FakeServer::Error("licence_revoked"));
		Horror.Update();
		Horror.Update();
		Horror.Device.Answer("/token/refresh", 400, FakeServer::Error("invalid_grant"));
		Horror.Update();
		EXPECT(Horror.Client->See().bLicenceOver && Horror.Client->See().Ending == EEnding::DeviceRemoved);
	}

	Testing::Begin("Licence: an answer that comes when the game is gone does no harm");
	{
		Game Horror;
		Horror.Activate();
		EXPECT(Horror.Device.Waits("/manifest"));
		Horror.Client.reset();
		Horror.Device.Drop();
		// The next one that starts knows nothing of it.
		Horror.Launch();
		EXPECT(Horror.Client->MayPlay());
	}

	Testing::Begin("Licence: one that comes back by itself ends the activation that was to replace it");
	for (const bool bApproved : {false, true})
	{
		Game Horror;
		Horror.Activate();
		Horror.Device.Pass(static_cast<double>(DaySeconds) + 1);
		Horror.Update();
		Horror.Device.Answer("/token/refresh", 400, FakeServer::Error("licence_ended"));
		Horror.Update();
		Horror.Client->Quit();
		Horror.Device.Waiting.clear();
		Horror.Launch();
		EXPECT(!Horror.Client->MayPlay() && Horror.Client->See().Activation == EActivation::Renews);
		// The first try gets no answer, so the player asks for a code. The second one brings the licence
		// back.
		Horror.Device.Drop();
		Horror.Update();
		Horror.ShowCode();
		EXPECT(Horror.Client->See().Code && Horror.Device.Waits("/v1/game/token"));
		Horror.Device.Answer(
			"/token/refresh", 200, FakeServer::Tokens(Horror.Device.Clock, Horror.InstallId()));
		const std::string Back = FakeServer::LastTokenId();
		Horror.Update();
		EXPECT(Horror.Client->MayPlay() && !Horror.Client->See().Code);
		EXPECT(Horror.Client->See().Activation == EActivation::None);
		EXPECT_SAME(Horror.Client->See().LicenceId, Back);
		if (bApproved)
		{
			// Somebody approved it in the moment in which the licence came back. The server has ended the
			// older tokens with that, so these are the ones to keep.
			Horror.Device.Answer(
				"/v1/game/token", 200, FakeServer::Tokens(Horror.Device.Clock, Horror.InstallId()));
			Horror.Update();
			EXPECT(FakeServer::LastTokenId() != Back);
			EXPECT_SAME(Horror.Client->See().LicenceId, FakeServer::LastTokenId());
			EXPECT(Horror.Client->MayPlay() && Horror.Client->See().Activation == EActivation::None);
		}
		const size_t Asked = Horror.Device.Count("/device-codes") + Horror.Device.Count("/v1/game/token");
		Horror.Pass(1000);
		EXPECT(Horror.Device.Count("/device-codes") + Horror.Device.Count("/v1/game/token") == Asked);
	}

	Testing::Begin("Licence: how many days it still holds");
	{
		Game Horror;
		Horror.Activate();
		Horror.Client->Quit();
		Horror.Device.bNetwork = false;
		Horror.Device.Pass(28.5 * static_cast<double>(DaySeconds));
		Horror.Launch();
		EXPECT(Horror.Client->See().bGoOnline && Horror.Client->See().DaysLeft == 1);
		Horror.Device.Pass(2 * static_cast<double>(DaySeconds));
		EXPECT(Horror.Client->See().bGoOnline && Horror.Client->See().DaysLeft == 0 &&
			   !Horror.Client->MayPlay());
	}

	for (const bool bProtects : {true, false})
	{
		Testing::Begin("Licence: a file that cannot be read for a moment is not taken for none");
		Game Horror;
		Horror.Device.bProtects = bProtects;
		Horror.Activate();
		const auto Before = Horror.Device.Files;
		Horror.Device.Pass(25 * 3600);
		Horror.Device.bCanLoad = false;
		Horror.Update();
		EXPECT(
			Horror.Device.Files[EStored::Licence] == Before.at(EStored::Licence) && Horror.Client->MayPlay());
		EXPECT(Horror.Device.Waits("/token/refresh"));
		Horror.Device.bCanLoad = true;
		Horror.Device.Drop();
		Horror.Client->Quit();
		Horror.Launch();
		EXPECT(Horror.Client->MayPlay());

		Testing::Begin("Licence: one that cannot be read at the start stays, until there is a new one");
		Horror.Client->Quit();
		Horror.Device.Waiting.clear();
		Horror.Device.bCanLoad = false;
		Horror.Launch();
		EXPECT(!Horror.Client->MayPlay());
		Horror.ShowCode();
		EXPECT(Horror.Client->See().Code &&
			   Horror.Device.Files[EStored::Licence] == Before.at(EStored::Licence));
		Horror.Device.Answer(
			"/v1/game/token", 200, FakeServer::Tokens(Horror.Device.Clock, Horror.InstallId()));
		Horror.Update();
		EXPECT(
			Horror.Client->MayPlay() && Horror.Device.Files[EStored::Licence] != Before.at(EStored::Licence));
		Horror.Device.bCanLoad = true;
		Horror.Launch();
		EXPECT(Horror.Client->MayPlay());
	}

	const std::vector<std::pair<EStored, bool>> Held = {
		{EStored::Licence, true}, {EStored::Licence, false}, {EStored::Install, false}};
	for (const auto& Case : Held)
	{
		Testing::Begin("Licence: a single load that fails costs nothing, in play or at the start");
		Game Horror;
		Horror.Device.bProtects = Case.second;
		Horror.Activate();
		const std::string Before = Horror.Device.Files[EStored::Licence];
		Horror.Device.Pass(25 * 3600);
		Horror.Device.FailingLoads[Case.first] = 1;
		Horror.Update();
		EXPECT(Horror.Device.FailingLoads[Case.first] == 0 && Horror.Client->MayPlay());
		EXPECT(Horror.Device.Files[EStored::Licence] == Before);
		Horror.Device.Drop();
		Horror.Client->Quit();
		Horror.Device.Waiting.clear();
		Horror.Device.FailingLoads[Case.first] = 1;
		Horror.Launch();
		Horror.ShowCode();
		EXPECT(Horror.Device.Files[EStored::Licence] == Before);
		Horror.Client->Quit();
		Horror.Device.Waiting.clear();
		Horror.Launch();
		EXPECT(Horror.Client->MayPlay());
	}

	Testing::Begin("Licence: no token is in an address or in the queue");
	{
		Game Horror;
		Horror.Activate("creator");
		Horror.Client->Play();
		Horror.Client->Chapter("ch1");
		Horror.Pass(200);
		for (const HttpRequest& Request : Horror.Device.Sent)
		{
			EXPECT(Request.Url.find("eyJ") == std::string::npos &&
				   Request.Url.find("refresh.") == std::string::npos);
		}
		EXPECT(Horror.Device.Files[EStored::Queue].find("eyJ") == std::string::npos);
		EXPECT(Horror.Device.Files[EStored::Queue].find("refresh.") == std::string::npos);
	}
}

void TestUpdates()
{
	Testing::Begin("Update: what becomes of a download");
	Game Horror;
	Horror.Activate();
	Horror.Device.Answer("/manifest", 200, FakeServer::Manifest(1, "1.3.0"));
	Horror.Update();
	EXPECT(Horror.Client->See().Update && Horror.Client->See().Download == EDownload::None);
	Horror.Client->Download();
	Horror.Client->Download();
	EXPECT(Horror.Device.Count("/downloads") == 1 && Horror.Client->See().Download == EDownload::Asks);
	Horror.Device.Drop();
	Horror.Update();
	EXPECT(Horror.Client->See().Download == EDownload::Failed && Horror.Device.Opened.empty());
	const std::string Start = "{\"url\":\"";
	const std::string End =
		"\",\"expires_at\":\"2027-03-01T12:15:00Z\",\"file_name\":\"setup.exe\",\"size\":5,\"sha256\":\"" +
		std::string(64, 'a') + "\"}";
	Horror.Client->Download();
	Horror.Device.Answer("/downloads", 200, Start + "https://files.example/setup.exe" + End);
	Horror.Update();
	// The API of this build is on `http`, so this address is of another kind.
	EXPECT(Horror.Client->See().Download == EDownload::Failed && Horror.Device.Opened.empty());
	Horror.Client->Download();
	Horror.Device.Answer("/downloads", 200, Start + "http://files.example/setup.exe" + End);
	Horror.Update();
	EXPECT(Horror.Client->See().Download == EDownload::Opened && Horror.Device.Opened.size() == 1);
	EXPECT(Horror.Device.Body("/downloads").Find("version") != nullptr);

	Testing::Begin("Update: another version has a download of its own");
	Horror.Device.Pass(6 * 3600 + 1);
	Horror.Update();
	EXPECT(Horror.Device.Answer("/manifest", 200, FakeServer::Manifest(2, "1.4.0", true)));
	Horror.Update();
	EXPECT(Horror.Client->See().Download == EDownload::None && Horror.Client->See().Update->bRequired);
}

void TestPlay()
{
	Testing::Begin("Chapters: an ID that is none never spoils the others");
	Game Horror;
	Horror.Activate("creator");
	EXPECT(Horror.Client->Chapter("ch1") && Horror.Client->Chapter("The_Attic.2-b"));
	EXPECT(!Horror.Client->Chapter("") && !Horror.Client->Chapter("chapter 1") &&
		   !Horror.Client->Chapter("\xC3\xA5"));
	EXPECT(!Horror.Client->Chapter(std::string(65, 'x')));
	Horror.Update();
	EXPECT(Testing::At(Horror.Device.Body("/events"), "events").Items().size() == 2);

	Testing::Begin("Chapters: after 30 days they are dropped");
	Horror.Client->Quit();
	Horror.Device.Pass(31 * static_cast<double>(DaySeconds));
	Horror.Launch();
	Horror.Device.Answer(
		"/token/refresh", 200, FakeServer::Tokens(Horror.Device.Clock, Horror.InstallId(), "creator"));
	Horror.Client->Chapter("ch9");
	Horror.Update();
	EXPECT(Testing::At(Horror.Device.Body("/events"), "events").Items().size() == 1);
	EXPECT_SAME(
		Testing::Text(Testing::At(Horror.Device.Body("/events"), "events").Items()[0], "chapter_id"), "ch9");

	Testing::Begin("Chapters and play: after 30 days they are gone, also without a connection");
	Game Away;
	Away.Activate("creator");
	Away.Device.bNetwork = false;
	Away.Client->Play();
	Away.Client->Chapter("ch1");
	Away.Pass(130);
	Away.Client->Quit();
	const auto Kept = [&Away](const char* What)
	{ return Away.Device.Files[EStored::Queue].find(What) != std::string::npos; };
	EXPECT(Kept("ch1") && Kept("\"played\":[1"));
	Away.Device.Pass(30 * static_cast<double>(DaySeconds) - 200);
	Away.Launch();
	EXPECT(Kept("ch1") && Kept("\"played\":[1"));
	Away.Device.Pass(300);
	Away.Update();
	EXPECT(!Kept("ch1") && !Kept("\"played\":[1"));
	// A clock that is set back brings nothing back.
	Away.Client->Quit();
	Away.Device.Clock -= 2 * DayMs;
	Away.Device.bNetwork = true;
	Away.Launch();
	Away.Device.Answer(
		"/token/refresh", 200, FakeServer::Tokens(Away.Device.Clock, Away.InstallId(), "creator"));
	Away.Pass(20);
	EXPECT(Away.Device.Count("/events") == 0 && Away.Device.Count("/sessions/batch") == 0);

	Testing::Begin(
		"Play: a clock that is far ahead does not make it old, if the server can say what time it is");
	Game Ahead;
	Ahead.Activate();
	Ahead.Device.bNetwork = false;
	Ahead.Client->Play();
	Ahead.Pass(130);
	Ahead.Client->Quit();
	Ahead.Device.Clock += 60 * DayMs;
	Ahead.Device.Ahead = -60 * DaySeconds;
	Ahead.Device.bNetwork = true;
	Ahead.Launch();
	EXPECT(Ahead.Device.Files[EStored::Queue].find("\"played\":[1") != std::string::npos);
	Ahead.Device.Answer("/token/refresh", 429, FakeServer::Error("rate_limited"));
	Ahead.Update();
	EXPECT(Ahead.Device.Files[EStored::Queue].find("\"played\":[1") != std::string::npos);

	Testing::Begin("Play: a session that has another's ID goes on under a new one");
	Game Cozy;
	Cozy.Activate();
	Cozy.Client->Play();
	const std::string First = Testing::Text(Cozy.Device.Body("/sessions"), "session_id");
	Cozy.Device.Answer("/v1/game/sessions", 200,
		"{\"session_id\":\"" + First +
			"\",\"started_at\":\"2027-03-01T12:00:00Z\",\"last_seq\":0,\"ended_at\":null}");
	Cozy.Pass(60);
	EXPECT(Cozy.Device.Answer("/heartbeat", 409, FakeServer::Error("session_conflict")));
	Cozy.Update();
	const std::string Second =
		Testing::Text(Cozy.Device.Body("/v1/game/sessions/batch").Find("sessions")->Items()[0], "session_id");
	EXPECT(First != Second && Cozy.Client->See().bPlays);
}

void TestCrashes()
{
	Testing::Begin("Crash: a log goes only where the API could be, with headers that are some");
	for (const char* Upload : {"{\"method\":\"PUT\",\"url\":\"https://logs.example/"
							   "x\",\"headers\":{},\"expires_at\":\"2027-03-01T12:15:00Z\"}",
			 "{\"method\":\"PUT\",\"url\":\"file:///etc/"
			 "x\",\"headers\":{},\"expires_at\":\"2027-03-01T12:15:00Z\"}",
			 "{\"method\":\"PUT\",\"url\":\"http://logs.example/x\",\"headers\":{\"a\":\"b\\r\\nc: "
			 "d\"},\"expires_at\":\"2027-03-01T12:15:00Z\"}",
			 "{\"method\":\"POST\",\"url\":\"http://logs.example/"
			 "x\",\"headers\":{},\"expires_at\":\"2027-03-01T12:15:00Z\"}"})
	{
		Game Horror;
		Horror.Launch();
		Horror.Device.Log = "Error: gone";
		Horror.Launch();
		EXPECT(Horror.Client->See().bAsksForCrashLog);
		Horror.Client->SendCrashLog(true);
		Horror.Update();
		const std::string Id = Testing::Text(Horror.Device.Body("/crashes"), "crash_id");
		Horror.Device.Answer("/crashes", 200, "{\"crash_id\":\"" + Id + "\",\"upload\":" + Upload + "}");
		Horror.Update();
		EXPECT(Horror.Device.Count("logs.example") == 0 && Horror.Device.Files.count(EStored::CrashLog) == 1);
	}

	Testing::Begin("Crash: one without a log is reported all the same");
	Game Horror;
	Horror.Launch();
	Horror.Launch();
	Horror.Client->SendCrashLog(true);
	Horror.Update();
	const Json Report = Horror.Device.Body("/crashes");
	EXPECT(Report.IsObject() && !Report.Find("log"));
	Horror.Device.Answer(
		"/crashes", 200, "{\"crash_id\":\"" + Testing::Text(Report, "crash_id") + "\",\"upload\":null}");
	Horror.Update();
	EXPECT(Horror.Device.Files.count(EStored::CrashLog) == 0);

	Testing::Begin("Crash: the log of an answer that never came is still there at the next start");
	Horror.Device.Log = "Error: gone";
	Horror.Launch();
	Horror.Client->SendCrashLog(true);
	Horror.Update();
	Horror.Client->Quit();
	Horror.Device.Drop();
	Horror.Launch();
	EXPECT(!Horror.Client->See().bAsksForCrashLog && Horror.Device.Waits("/crashes"));
	EXPECT_SAME(Horror.Device.Files[EStored::CrashLog], "Error: gone");
}

void TestBadges()
{
	Testing::Begin("Badge: the player's key hides it, also after a cutscene");
	Game Horror;
	Horror.Activate();
	EXPECT(!Horror.Client->ToggleBadge());
	Horror.Client->Play();
	EXPECT(!Horror.Client->ToggleBadge() && !Horror.Client->IsBadgeHidden());

	Game Creator;
	Creator.Activate("creator");
	Creator.Device.Answer("/creator-badge", 200, FakeServer::Badge(true));
	Creator.Update();
	EXPECT(!Creator.Client->ToggleBadge());
	Creator.Client->Play();
	EXPECT(Creator.Client->See().Badge && Creator.Client->See().Badge->Opacity == 90);
	EXPECT(Creator.Client->ToggleBadge() && !Creator.Client->See().Badge && Creator.Client->IsBadgeHidden());
	Creator.Client->ShowBadge(false);
	Creator.Client->ShowBadge(true);
	EXPECT(!Creator.Client->See().Badge);

	Testing::Begin("Badge: nobody asks for sales while it is hidden");
	Creator.Pass(60);
	EXPECT(Creator.Device.Count("/creator-badge/events") == 0);
	EXPECT(Creator.Client->ToggleBadge() && Creator.Client->See().Badge);
	Creator.Update();
	EXPECT(Creator.Device.Count("/creator-badge/events") == 1);

	Testing::Begin("Badge: a sale does not flash once the player wants less of that");
	const std::string Event =
		"{\"id\":\"c2\",\"game\":\"cozy\",\"occurred_at\":\"2027-03-01T12:00:00Z\",\"test\":false}";
	Creator.Device.Answer("/creator-badge/events", 200, "{\"cursor\":\"c1\",\"interval\":30,\"events\":[]}");
	Creator.Pass(35);
	EXPECT(!Creator.Client->TakeFlash());
	Creator.Client->ReduceFlashing(true);
	EXPECT(Creator.Device.Answer(
		"/creator-badge/events", 200, "{\"cursor\":\"c2\",\"interval\":30,\"events\":[" + Event + "]}"));
	Creator.Update();
	EXPECT(!Creator.Client->TakeFlash());
	Creator.Client->ReduceFlashing(false);
	Creator.Pass(35);
	EXPECT(Creator.Device.Answer("/creator-badge/events", 200,
		"{\"cursor\":\"c3\",\"interval\":30,\"events\":[" + Event + "," + Event + "]}"));
	Creator.Update();
	EXPECT(Creator.Client->TakeFlash() && !Creator.Client->TakeFlash());
}

}

void TestClient()
{
	TestActivations();
	TestLicences();
	TestUpdates();
	TestPlay();
	TestCrashes();
	TestBadges();
}
