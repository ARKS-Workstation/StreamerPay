#include "Tests.h"

#include "Crypto.h"
#include "Text.h"
#include "Tokens.h"

#include <set>

using namespace StreamerPay;

void TestText()
{
	Testing::Begin("Text: base64, written the one right way");
	const std::string Bytes("\x00\xFF\x10 any\xFE", 8);
	for (size_t Length = 0; Length <= Bytes.size(); ++Length)
	{
		const std::string Part = Bytes.substr(0, Length);
		EXPECT(FromBase64(ToBase64(Part)) == Part);
		EXPECT(FromBase64Url(ToBase64Url(Part)) == Part);
	}
	EXPECT_SAME(ToBase64("any carnal pleas"), "YW55IGNhcm5hbCBwbGVhcw==");
	for (const char* Wrong :
		{"YQ", "YQ=", "YR==", "Y===", "====", "YWI", "YW J", "YQ==YQ==", "_-_-", "YQ==\n"})
	{
		Testing::Check(!FromBase64(Wrong), "refused", __FILE__, __LINE__, Wrong);
	}
	EXPECT(FromBase64Url("YQ") && !FromBase64Url("YR") && !FromBase64Url("YQ==") && !FromBase64Url("+/+/"));

	Testing::Begin("Text: times");
	EXPECT_SAME(ToTimestamp(1803902400000), "2027-03-01T12:00:00.000Z");
	EXPECT_SAME(ToTimestamp(-1), "1969-12-31T23:59:59.999Z");
	EXPECT_SAME(ToTimestamp(951782400123), "2000-02-29T00:00:00.123Z");
	EXPECT(FromTimestamp("2027-03-01T12:00:00Z") == 1803902400000);
	EXPECT(FromTimestamp("2027-03-01T12:00:00.5Z") == 1803902400500);
	EXPECT(FromTimestamp("2027-03-01T12:00:00.123456789Z") == 1803902400123);
	EXPECT(FromTimestamp("2028-02-29T00:00:00Z").has_value());
	for (const char* Wrong : {"", "2027-03-01", "2027-02-29T00:00:00Z", "2027-13-01T00:00:00Z",
			 "2027-00-01T00:00:00Z", "2027-03-01T24:00:00Z", "2027-03-01T12:60:00Z", "2027-03-01T12:00:60Z",
			 "2027-03-01T12:00:00", "2027-03-01T12:00:00.Z", "2027-03-01T12:00:00+01:00",
			 "2027-03-01 12:00:00Z", "+027-03-01T12:00:00Z"})
	{
		Testing::Check(!FromTimestamp(Wrong), "refused", __FILE__, __LINE__, Wrong);
	}
	for (Millis Time = -90 * DayMs * 365; Time < 200 * DayMs * 365; Time += 11 * DayMs + 12345)
	{
		if (FromTimestamp(ToTimestamp(Time)) != Time)
		{
			EXPECT(!"a time that is written and read again is the same");
			break;
		}
	}
	EXPECT(FromHttpDate("Mon, 01 Mar 2027 12:00:00 GMT") == 1803902400000);
	EXPECT(!FromHttpDate("Mon, 1 Mar 2027 12:00:00 GMT") && !FromHttpDate("Monday, 01-Mar-27 12:00:00 GMT"));
	EXPECT(!FromHttpDate("Mon, 31 Feb 2027 12:00:00 GMT") && !FromHttpDate("") &&
		   !FromHttpDate("Mon, 01 arM 2027 12:00:00 GMT"));

	Testing::Begin("Text: UTF-8, and the name of a device");
	EXPECT_SAME(CleanUtf8("Maya\xE2\x80\x99s PC", 100), "Maya\xE2\x80\x99s PC");
	EXPECT_SAME(CleanUtf8("a\tb\nc\x7F"
						  "d\xFF\xC3",
					100),
		"a b c d??");
	EXPECT_SAME(CleanUtf8("\xF0\x9F\x8E\xAE\xF0\x9F\x8E\xAE", 3), "\xF0\x9F\x8E\xAE");
	EXPECT(CountCharacters("\xF0\x9F\x8E\xAE"
						   "a\xC3\xA5") == 3);

	Testing::Begin("Text: web addresses");
	EXPECT(WebScheme("https://a.example/x?y=1#z") == "https" && WebScheme("http://127.0.0.1:4010") == "http");
	for (const char* Wrong : {"", "https://", "https:///x", "https:x", "file:///C:/Windows/System32/calc.exe",
			 "HTTPS://a.example", "javascript:alert(1)", "https://a.example/\" --run",
			 "https://a.example/a b", "https://a.example/\n", "https://good.example@bad.example/",
			 "steam://run/1", "https://a.example/\xC3\xA5"})
	{
		Testing::Check(WebScheme(Wrong).empty(), "refused", __FILE__, __LINE__, Wrong);
	}
	EXPECT_SAME(EncodeForUrl("1.3.0+7 \xC3\xA5/&"), "1.3.0%2B7%20%C3%A5%2F%26");

	Testing::Begin("Text: random IDs");
	std::set<std::string> Seen;
	for (int Count = 0; Count < 1000; ++Count)
	{
		const std::string Id = RandomUuid();
		EXPECT(IsUuid(Id) && Id[14] == '4' && std::string("89ab").find(Id[19]) != std::string::npos);
		Seen.insert(Id);
		const double Fraction = RandomFraction();
		EXPECT(Fraction >= 0 && Fraction < 1);
	}
	EXPECT(Seen.size() == 1000);

	Testing::Begin("Text: the order of versions");
	const char* Versions[] = {"0.9.0", "1.0.0-1", "1.0.0-2", "1.0.0-10", "1.0.0-alpha", "1.0.0-alpha.1",
		"1.0.0-alpha.beta", "1.0.0-early.2", "1.0.0-early.10", "1.0.0-rc-1", "1.0.0", "1.0.1", "1.2.0",
		"1.10.0", "10.0.0", "18446744073709551616.0.0"};
	const int Count = static_cast<int>(sizeof(Versions) / sizeof(*Versions));
	for (int First = 0; First < Count; ++First)
	{
		for (int Second = 0; Second < Count; ++Second)
		{
			const int Expected = First < Second ? -1 : First > Second ? 1 : 0;
			Testing::Check(CompareVersions(Versions[First], Versions[Second]) == Expected, "the order",
				__FILE__, __LINE__, std::string(Versions[First]) + " and " + Versions[Second]);
		}
	}
	EXPECT(CompareVersions("1.3.0+7", "1.3.0") == 0 && CompareVersions("1.3.0+7", "1.3.0+8-x") == 0);
	EXPECT(CompareVersions("1.03.0", "1.3.0") == 0);
	EXPECT(IsVersion("1.3.0") && IsVersion("1.3.0-early.2") && IsVersion("1.3.0+7"));
	EXPECT(!IsVersion("1.3") && !IsVersion("1.3.0-") && !IsVersion("v1.3.0") && !IsVersion("1.3.0 ") &&
		   !IsVersion("1..0"));
}
