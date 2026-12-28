#pragma once

#include "CoreMinimal.h"
#include "Fonts/SlateFontInfo.h"
#include "StreamerPayCore/Design.h"

class SWidget;
struct FCompositeFont;

/**
 * The fonts and the colors of the design (`StreamerPayCore/Design.h`) in Slate's terms. The fonts come with
 * the plugin, under the SIL Open Font License. Where they are missing, the engine's own take their place.
 */
class FStreamerPayStyle
{
public:
	enum class EFont : uint8
	{
		/** Familjen Grotesk, regular */
		Text,
		/** Familjen Grotesk, semibold: headings, buttons and the words of the badge */
		Strong,
		/** JetBrains Mono, semibold: codes and addresses */
		Code
	};

	FStreamerPayStyle();

	/** `Pixels` is the height on a screen with 1080 lines, and `Tracking` the space between letters in 1/1000
	 * em. */
	FSlateFontInfo GetFont(EFont Which, float Pixels, int32 Tracking = 0) const;

	static FLinearColor GetColor(const StreamerPay::Design::Color& Source, float Alpha = 1.0F);
	/** How large a pixel of the design is in a widget that fills the window of the game. */
	static float GetScale(const SWidget& Root);

private:
	static constexpr int32 FontCount = 3;
	TSharedPtr<const FCompositeFont> Fonts[FontCount];
};
