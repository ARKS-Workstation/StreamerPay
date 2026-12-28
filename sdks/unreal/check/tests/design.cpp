#include "Tests.h"

#include "StreamerPayCore/Design.h"

#include <cmath>
#include <cstdio>

using namespace StreamerPay;

namespace
{

std::string Hex(const Design::Color& Color)
{
	char Out[8] = {};
	std::snprintf(Out, sizeof(Out), "#%02X%02X%02X", Color.Red, Color.Green, Color.Blue);
	return Out;
}

bool IsNear(float Left, float Right)
{
	return std::fabs(Left - Right) < 0.002F;
}

/** A number of the token file, which may have a fraction. */
float Number(const std::string& Source, const std::string& After)
{
	const size_t At = Source.find(After);
	return At == std::string::npos ? -1 : std::strtof(Source.c_str() + At + After.size(), nullptr);
}

}

void TestDesign()
{
	Testing::Begin("Design: the colors are those of the tokens");
	const Json File = Testing::ReadFile("packages/ui/tokens.engine.json");
	const Json& Dark = Testing::At(Testing::At(File, "color"), "dark");
	const std::pair<const char*, Design::Color> Colors[] = {{"bg", Design::Background},
		{"surface-1", Design::Surface1}, {"surface-2", Design::Surface2}, {"surface-3", Design::Surface3},
		{"border-strong", Design::BorderStrong}, {"text", Design::Text}, {"text-2", Design::Text2},
		{"accent", Design::Accent}};
	for (const auto& [Name, Color] : Colors)
	{
		EXPECT_SAME(Hex(Color), Testing::Text(Testing::At(Dark, Name), "hex"));
	}

	Testing::Begin("Design: the numbers are those of the tokens");
	const std::string Tokens = Testing::ReadSource("packages/ui/tokens.engine.json");
	const std::string Overlay = Tokens.substr(Tokens.find("\"overlay\""));
	EXPECT(Testing::At(Testing::At(File, "radius"), "md").AsWhole() ==
		   static_cast<int64_t>(Design::RadiusMedium));
	EXPECT(Testing::At(Testing::At(File, "radius"), "lg").AsWhole() ==
		   static_cast<int64_t>(Design::RadiusLarge));
	EXPECT(IsNear(Number(Tokens, "\"out\": [\n      "), Design::EaseOut.X1));
	EXPECT(IsNear(Number(Tokens, "\"standard\": [\n      "), Design::EaseStandard.X1));
	EXPECT(Overlay.find("0.92") < Overlay.find("0.12") && Overlay.find("0.12") < Overlay.find("\"badge\""));
	EXPECT(IsNear(Design::VeilAlpha, 0.92F) && IsNear(Design::BadgeBorderAlpha, 0.12F));
	EXPECT(IsNear(Number(Tokens, "\"min\": "), 0.8F));

	Testing::Begin("Design: nothing is smaller than the design allows");
	EXPECT(Design::TextSize >= 28 && Design::HeadingSize >= 40 && Design::CodeSize >= 64 &&
		   Design::FocusHeight >= 64);
	for (const char* Size : {"S", "M", "L", ""})
	{
		const Design::BadgeSizes Sizes = Design::BadgeSizesFor(Size);
		EXPECT(Sizes.Code < Sizes.Height && Sizes.Tag >= 12);
	}
	EXPECT(IsNear(Design::BadgeSizesFor("S").Height, 32) && IsNear(Design::BadgeSizesFor("M").Height, 40));
	EXPECT(IsNear(Design::BadgeSizesFor("L").Height, 52) && IsNear(Design::BadgeSizesFor("L").Tag, 14));

	Testing::Begin("Design: movements start at the start and end at the end");
	EXPECT(IsNear(Design::Ease(Design::EaseOut, 0), 0) && IsNear(Design::Ease(Design::EaseOut, 1), 1));
	EXPECT(IsNear(Design::Ease(Design::EaseOut, -1), 0) && IsNear(Design::Ease(Design::EaseOut, 7), 1));
	EXPECT(Design::Ease(Design::EaseOut, 0.25F) > 0.7F && Design::Ease(Design::EaseStandard, 0.1F) < 0.2F);
	for (float Time = 0; Time < 1; Time += 0.01F)
	{
		EXPECT(Design::Ease(Design::EaseOut, Time + 0.01F) >= Design::Ease(Design::EaseOut, Time));
	}
	EXPECT(IsNear(Design::Ease({1.0F / 3, 1.0F / 3, 2.0F / 3, 2.0F / 3}, 0.4F), 0.4F));
	EXPECT(
		IsNear(Design::FlashAt(0), 0) && IsNear(Design::FlashAt(0.5F), 1) && IsNear(Design::FlashAt(1), 0));

	Testing::Begin("Design: everything grows with the height of the screen");
	EXPECT(IsNear(Design::ScreenScale(1920, 1080), 1) && IsNear(Design::ScreenScale(1280, 720), 2.0F / 3));
	EXPECT(IsNear(Design::ScreenScale(3840, 2160), 2) && IsNear(Design::ScreenScale(3440, 1440), 4.0F / 3));
	EXPECT(IsNear(Design::ScreenScale(1024, 768), 768.0F / 1080) && Design::ScreenScale(600, 1080) < 0.5F);
	EXPECT(Design::ScreenScale(0, 0) > 0);
}
