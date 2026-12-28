#include "Tests.h"

using StreamerPay::Json;

namespace
{

bool Refuses(const std::string& Source)
{
	return !Json::Read(Source);
}

/** The whole number that this is; -1 for one that is none. */
int64_t Whole(const std::string& Source)
{
	const std::optional<Json> Value = Json::Read(Source);
	return Value ? Value->AsWhole().value_or(-1) : -2;
}

std::string Text(const std::string& Source)
{
	const std::optional<Json> Value = Json::Read(Source);
	return Value && Value->AsText() ? *Value->AsText() : "<none>";
}

std::string Nested(int Depth)
{
	return std::string(static_cast<size_t>(Depth), '[') + std::string(static_cast<size_t>(Depth), ']');
}

}

void TestJson()
{
	Testing::Begin("JSON: it reads what is JSON");
	const std::optional<Json> Value =
		Json::Read(" {\"a\" : [1, true, null, \"x\"],\r\n\t\"b\": {\"c\": -7}, \"\": false} ");
	EXPECT(Value && Value->IsObject() && Value->Items().size() == 3);
	EXPECT(Value->Find("a")->Items().size() == 4 && Value->Find("a")->Items()[2].IsNull());
	EXPECT(Value->Find("b")->Find("c")->AsWhole() == -7);
	EXPECT(Value->Find("")->AsFlag() == false);
	EXPECT(!Value->Find("c") && !Value->Find("a")->Find("0"));
	EXPECT_SAME(Value->Write(), "{\"a\":[1,true,null,\"x\"],\"b\":{\"c\":-7},\"\":false}");
	EXPECT(Json::Read("[]") && Json::Read("{}") && Json::Read("\"\"") && Json::Read("[[],{}]"));

	Testing::Begin("JSON: it refuses what is none");
	for (const char* Source : {"", " ", "{", "[", "[1,]", "[,1]", "{\"a\":1,}", "{\"a\"}", "{\"a\" 1}",
			 "{a:1}", "{'a':1}", "[1 2]", "tru", "True", "nul", "\"a", "\"\t\"", "\"\\x\"", "\"\\u12\"",
			 "\"\\u12g4\"", "1 2", "[1]]", "// x\n1", "\xEF\xBB\xBF{}", "{\"a\":1,\"b\":2,\"a\":3}", "NaN",
			 "-", "+1", ".5", "1.", "01", "-01", "1e", "1e+", "0x10", "\\u0031"})
	{
		Testing::Check(Refuses(Source), "refused", __FILE__, __LINE__, Source);
	}
	EXPECT(Refuses(std::string("[1]\0", 4)));

	Testing::Begin("JSON: how deep and how long it may be");
	EXPECT(Json::Read(Nested(Json::MostDepth)));
	EXPECT(Refuses(Nested(Json::MostDepth + 1)));
	EXPECT(Refuses(std::string(300000, '[')));
	EXPECT(Refuses(std::string(300000, '{')));
	EXPECT(Json::Read("\"" + std::string(98, 'x') + "\"", 100));
	EXPECT(!Json::Read("\"" + std::string(99, 'x') + "\"", 100));

	Testing::Begin("JSON: numbers");
	EXPECT(Whole("0") == 0 && Whole("-0") == 0 && Whole("42") == 42 && Whole("1803902400") == 1803902400);
	EXPECT(Whole("9007199254740991") == 9007199254740991 && Whole("9007199254740992") == -1);
	EXPECT(Whole("99999999999999999999999999") == -1 && Whole("1e400") == -1);
	EXPECT(Whole("1.0") == 1 && Whole("1.50e1") == 15 && Whole("100e-2") == 1 && Whole("2E3") == 2000);
	EXPECT(Whole("1.5") == -1 && Whole("1e-1") == -1 && Whole("0.0e99999999999999999999") == 0);
	EXPECT(Whole("1e99999999999999999999") == -1 && Whole("0.000") == 0);

	Testing::Begin("JSON: text");
	EXPECT_SAME(Text("\"\\\"\\\\\\/\\b\\f\\n\\r\\t\\u0041\""), "\"\\/\b\f\n\r\tA");
	EXPECT_SAME(Text("\"\\u00e5\\u20AC\""), "\xC3\xA5\xE2\x82\xAC");
	EXPECT_SAME(Text("\"\\ud83c\\udfae \xF0\x9F\x8E\xAE\""), "\xF0\x9F\x8E\xAE \xF0\x9F\x8E\xAE");
	for (const char* Half : {"\"\\ud83c\"", "\"\\udfae\"", "\"\\ud83cx\"", "\"\\ud83c\\n\"",
			 "\"\\ud83c\\u0041\"", "\"\\udfae\\ud83c\"", "\"\xED\xA0\xBC\"", "\"\xC0\xAF\"",
			 "\"\xF4\x90\x80\x80\"", "\"\xE2\x82\"", "\"\xFF\""})
	{
		Testing::Check(Refuses(Half), "half a character is refused", __FILE__, __LINE__, Half);
	}
	Json Written = Json::Object();
	Written.Set("a \"b\"", std::string("\\ \n \x01 \xC3\xA5"));
	EXPECT_SAME(Written.Write(), "{\"a \\\"b\\\"\":\"\\\\ \\u000a \\u0001 \xC3\xA5\"}");
	EXPECT(Json::Read(Written.Write())->Items()[0].AsText()->size() == 8);
}
