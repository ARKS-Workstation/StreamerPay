#include "StreamerPayStyle.h"

#include "Fonts/CompositeFont.h"
#include "Interfaces/IPluginManager.h"
#include "Misc/Paths.h"
#include "Styling/CoreStyle.h"
#include "Widgets/SWidget.h"

/** Slate gives the size of a font in points of 1/72 inch, on a screen that has 96 pixels in an inch. */
static constexpr float PointsPerPixel = 72.0F / 96.0F;

FStreamerPayStyle::FStreamerPayStyle()
{
	const TCHAR* const Files[FontCount] = {
		TEXT("FamiljenGrotesk-400.ttf"), TEXT("FamiljenGrotesk-600.ttf"), TEXT("JetBrainsMono-600.ttf")};
	const TSharedPtr<IPlugin> Plugin = IPluginManager::Get().FindPlugin(TEXT("StreamerPay"));
	for (int32 At = 0; Plugin.IsValid() && At < FontCount; ++At)
	{
		const FString Path = Plugin->GetBaseDir() / TEXT("Resources/Fonts") / Files[At];
		if (FPaths::FileExists(Path))
		{
			const TSharedRef<FStandaloneCompositeFont> Font = MakeShared<FStandaloneCompositeFont>(
				NAME_None, Path, EFontHinting::Default, EFontLoadingPolicy::LazyLoad);
			// Letters that these fonts do not have, such as in Japanese patch notes, come from the engine's
			// font.
			Font->FallbackTypeface = FCoreStyle::GetDefaultFont()->FallbackTypeface;
			Fonts[At] = Font;
		}
	}
}

FSlateFontInfo FStreamerPayStyle::GetFont(EFont Which, float Pixels, int32 Tracking) const
{
	const TCHAR* const Names[FontCount] = {TEXT("Regular"), TEXT("Bold"), TEXT("Mono")};
	const int32 At = static_cast<int32>(Which);
	const float Size = Pixels * PointsPerPixel;
	FSlateFontInfo Font = Fonts[At].IsValid() ? FSlateFontInfo(Fonts[At], Size)
											  : FCoreStyle::GetDefaultFontStyle(FName(Names[At]), Size);
	Font.LetterSpacing = Tracking;
	return Font;
}

FLinearColor FStreamerPayStyle::GetColor(const StreamerPay::Design::Color& Source, float Alpha)
{
	FLinearColor Color = FLinearColor::FromSRGBColor(FColor(Source.Red, Source.Green, Source.Blue));
	Color.A = Alpha;
	return Color;
}

float FStreamerPayStyle::GetScale(const SWidget& Root)
{
	const auto Size = Root.GetTickSpaceGeometry().GetLocalSize();
	// There is no size yet before it was drawn for the first time.
	return Size.Y > 0
			   ? StreamerPay::Design::ScreenScale(static_cast<float>(Size.X), static_cast<float>(Size.Y))
			   : 1.0F;
}
