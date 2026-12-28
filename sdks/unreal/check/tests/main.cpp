#include "Tests.h"

#include <cstdio>
#include <cstdlib>
#include <fstream>
#include <iterator>

namespace Testing
{

namespace
{

std::string& Current()
{
	static std::string Name;
	return Name;
}
int Failed = 0;
int Made = 0;

}

void Begin(const std::string& Name)
{
	Current() = Name;
}

void Check(bool bHolds, const char* What, const char* File, int Line, const std::string& Detail)
{
	++Made;
	if (!bHolds)
	{
		++Failed;
		std::printf("FAILED  %s\n        %s:%d: %s%s%s\n", Current().c_str(), File, Line, What,
			Detail.empty() ? "" : ", but ", Detail.c_str());
	}
}

int Failures()
{
	return Failed;
}

int Checks()
{
	return Made;
}

std::string ReadSource(const std::string& Path)
{
	std::ifstream File(std::string(REPOSITORY) + "/" + Path, std::ios::binary);
	return std::string(std::istreambuf_iterator<char>(File), {});
}

StreamerPay::Json ReadFile(const std::string& Path)
{
	std::optional<StreamerPay::Json> Value = StreamerPay::Json::Read(ReadSource(Path));
	if (!Value)
	{
		std::printf("%s is no JSON.\n", Path.c_str());
		std::exit(1);
	}
	return *Value;
}

const StreamerPay::Json& At(const StreamerPay::Json& From, const char* Name)
{
	const StreamerPay::Json* Found = From.Find(Name);
	if (!Found)
	{
		std::printf("There is no `%s` in this file any more.\n", Name);
		std::exit(1);
	}
	return *Found;
}

const std::string& Text(const StreamerPay::Json& From, const char* Name)
{
	const std::string* Found = At(From, Name).AsText();
	if (!Found)
	{
		std::printf("`%s` is no text any more.\n", Name);
		std::exit(1);
	}
	return *Found;
}

}

int main()
{
	TestJson();
	TestText();
	TestVectors();
	TestStorage();
	TestConfig();
	TestLog();
	TestClient();
	TestFront();
	TestDesign();
	std::printf("%d of %d checks hold.\n", Testing::Checks() - Testing::Failures(), Testing::Checks());
	return Testing::Failures() == 0 ? 0 : 1;
}
