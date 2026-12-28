#include "Tests.h"

#include "StreamerPayCore/Log.h"

using namespace StreamerPay;

namespace
{

/** The end of a log as Unreal writes it. The names, addresses and lines are those of one device. */
std::string UnrealLog(const std::string& Folder, const std::string& Address, const std::string& Reason,
	const std::string& Function)
{
	const std::string Start =
		"[2027.03.01-18.30.00:0" + Address.substr(0, 2) + "][" + Address.substr(1, 3) + "]";
	const std::string Error = Start + "LogWindows: Error: ";
	return Start + "LogInit: Display: Engine is initialized. Error: 0\r\n" + Error +
		   "=== Critical error: ===\r\n" + Error + "\r\n" + Error + "Fatal error!\r\n" + Error + "\r\n" +
		   Error + Reason + "\r\n" + Error + "\r\n" + Error + "[Callstack] 0x00007ff7" + Address +
		   " Horror-Win64-Shipping.exe!" + Function + " [" + Folder + "Door.cpp:" + Address.substr(5) +
		   "]\r\n" + Error + "[Callstack] 0x00007ff8" + Address +
		   " Horror-Win64-Shipping.exe!AActor::Tick() []\r\n" + Error + "[Callstack] 0x00007ff9" + Address +
		   " kernel32.dll!UnknownFunction []\r\n" + Error + "[Callstack] 0x00007ffa" + Address +
		   " ntdll.dll!Other" + Address + " []\r\n" + Error + "\r\n" + Error + "Crash in runnable thread " +
		   Address + "\r\n" + Start + "LogExit: Executing StaticShutdownAfterError\r\n" + Start +
		   "Log file closed, 03/01/27 18:30:00\r\n";
}

const std::string Violation =
	"Unhandled Exception: EXCEPTION_ACCESS_VIOLATION reading address 0x0000000000000020";

}

void TestLog()
{
	Testing::Begin("Log: the one of the last run, among those that Unreal keeps");
	EXPECT_SAME(
		FindLastLog({"Horror.log", "Horror-backup-2027.02.28-23.59.59.log",
						"Horror_2-backup-2027.03.02-10.00.00.log", "Horror-backup-2027.03.01-18.30.00.log",
						"Horror-backup-2026.12.31-18.30.00.log", "HorrorDemo-backup-2027.03.03-18.30.00.log",
						"Horror-backup-2027.03.04-18.30.00.txt", "cef3.log", "Horror-backup-.log"},
			"Horror"),
		"Horror-backup-2027.03.01-18.30.00.log");
	EXPECT_SAME(FindLastLog({"Horror.log"}, "Horror"), "");
	EXPECT_SAME(FindLastLog({}, "Horror"), "");

	Testing::Begin("Log: one crash has one signature on every device");
	const std::string Door =
		CrashSignature(UnrealLog("C:\\build\\Horror\\", "a1b2c342", Violation, "ADoor::Open()"));
	EXPECT(Door.size() == 64);
	EXPECT_SAME(
		CrashSignature(UnrealLog("D:/other place/Horror/", "00112257", Violation, "ADoor::Open()")), Door);
	EXPECT(CrashSignature(UnrealLog("C:\\build\\", "a1b2c342", Violation, "ALadder::Climb()")) != Door);
	EXPECT(CrashSignature(UnrealLog(
			   "C:\\build\\", "a1b2c342", "Assertion failed: Door != nullptr", "ADoor::Open()")) != Door);
	EXPECT_SAME(CrashSignature(UnrealLog("C:\\a\\", "a1b2c342",
					"Assertion failed: Door [File:D:\\a b\\Door.cpp] [Line: 42]", "ADoor::Open()")),
		CrashSignature(UnrealLog("C:\\a\\", "a1b2c342",
			"Assertion failed: Door [File:E:/c/Door.cpp] [Line: 57]", "ADoor::Open()")));

	Testing::Begin("Log: without Unreal's report, the last line with an error counts");
	const std::string Plain =
		CrashSignature("Loading\nIOException: no file at C:\\a\\b.wav, 0x00ff\nCrash!!!\n");
	EXPECT_SAME(CrashSignature("Loading 7\nIOException: no file at /home/x/b.wav, 0x1\nCrash!!!\n"), Plain);
	EXPECT(CrashSignature("Loading\nIOException: no memory\n") != Plain);
	EXPECT_SAME(CrashSignature("one\ntwo 7\n\n"), CrashSignature("two 12"));
	EXPECT(CrashSignature("").size() == 64);

	Testing::Begin("Log: what could tell about a person is taken out");
	EXPECT_SAME(CleanLog("LogInit: Computer: MAYAS-PC\nLogInit: User: maya\nmayas maya_ xmaya Maya.",
					{"maya", "Mayas-PC"}),
		"LogInit: Computer: <name>\nLogInit: User: <name>\nmayas maya_ xmaya <name>.");
	EXPECT_SAME(CleanLog("Base Directory: C:/Users/Some One/AppData/Local/Horror/", {}),
		"Base Directory: C:/Users/<user>/AppData/Local/Horror/");
	EXPECT_SAME(CleanLog("C:\\Users\\someone\\x and /Users/someone/x and /home/someone\n", {}),
		"C:\\Users\\<user>\\x and /Users/<user>/x and /home/<user>\n");
	EXPECT_SAME(CleanLog("C:/Users//Some One/x /home/ /home", {}), "C:/Users//<user>/x /home/ /home");
	EXPECT_SAME(CleanLog("\"C:\\\\Users\\\\Some One\\\\x\"", {}), "\"C:\\\\Users\\\\<user>\\\\x\"");
	EXPECT_SAME(
		CleanLog("I am MAYAS-PC (192.168.1.34:0), 10.0.0.7. [2001:db8::17]:80 fe80::1%3 ::1 1:2:3:4:5:6:7:8",
			{"Mayas-PC"}),
		"I am <name> (<address>), <address>. [<address>]:80 <address>%3 <address> <address>");
	const std::string NoAddress =
		"18:30:00 5.3.2 v5.3.2.1 10.0.19045.1 ADoor::Open Fade::Add 1.2.3.4.5 a:b 7::";
	EXPECT_SAME(
		CleanLog(NoAddress.substr(0, NoAddress.size() - 4), {}), NoAddress.substr(0, NoAddress.size() - 4));
	EXPECT_SAME(CleanLog("write to maya.k+x@mail.example.com, or @maya", {}), "write to <email>, or @maya");
	EXPECT_SAME(
		CleanLog("Bearer eyJhbGciOiJSUzI1NiJ9.eyJpc3MiOiJ4In0.c2ln-_x end", {}), "Bearer <token> end");
	EXPECT_SAME(CleanLog("PUT https://logs.example/a?X-Amz-Signature=abc \"http://x/?a\" what? yes?no", {}),
		"PUT https://logs.example/a?<query> \"http://x/?<query>\" what? yes?no");
	const std::string Harmless =
		"[2027.03.01-18.30.00:000][  7]LogInit: OS: Windows 11, CPU: 8 cores, GPU: x (users/7)\r\n";
	EXPECT_SAME(CleanLog(Harmless, {"ab", ""}), Harmless.substr(0, Harmless.find("7)")) + "7)\r\n");
}
