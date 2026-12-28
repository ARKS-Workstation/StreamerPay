#pragma once

#include "StreamerPayCore/Json.h"

#include <string>

/** As much of a test framework as these tests need: it says what is wrong, and goes on. */
namespace Testing
{

/** The name of what is tested now, for whatever goes wrong in it. */
void Begin(const std::string& Name);
void Check(bool bHolds, const char* What, const char* File, int Line, const std::string& Detail = "");
/** How many checks have failed so far. */
int Failures();
int Checks();

/** A file of the repository. */
std::string ReadSource(const std::string& Path);
/** The same as JSON. */
StreamerPay::Json ReadFile(const std::string& Path);
/** What an object of such a file has under this name. */
const StreamerPay::Json& At(const StreamerPay::Json& From, const char* Name);
const std::string& Text(const StreamerPay::Json& From, const char* Name);

}

#define EXPECT(Condition) ::Testing::Check(static_cast<bool>(Condition), #Condition, __FILE__, __LINE__)
#define EXPECT_SAME(Left, Right)                                                                             \
	::Testing::Check(                                                                                        \
		(Left) == (Right), #Left " is " #Right, __FILE__, __LINE__, "it is `" + std::string(Left) + "`")

void TestJson();
void TestText();
void TestVectors();
void TestStorage();
void TestConfig();
void TestLog();
void TestClient();
void TestFront();
void TestDesign();
