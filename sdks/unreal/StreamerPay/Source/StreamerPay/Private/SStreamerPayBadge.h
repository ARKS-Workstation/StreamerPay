#pragma once

#include "Brushes/SlateColorBrush.h"
#include "Brushes/SlateRoundedBoxBrush.h"
#include "CoreMinimal.h"
#include "StreamerPayCore/Client.h"
#include "StreamerPayStyle.h"
#include "Widgets/DeclarativeSyntaxSupport.h"
#include "Widgets/SCompoundWidget.h"

class SBox;

/**
 * The badge of a creator copy in its corner of the screen (design 8.4). It draws the words of the server
 * and has none of its own, and the mouse goes through it.
 */
class SStreamerPayBadge : public SCompoundWidget
{
public:
	SLATE_BEGIN_ARGS(SStreamerPayBadge)
	{
	}
	SLATE_ARGUMENT(TSharedPtr<const FStreamerPayStyle>, Style)
	/** `top_left` and so on: where the game has room for it, as long as the streamer has not chosen a corner.
	 */
	SLATE_ARGUMENT(FString, Corner)
	SLATE_END_ARGS()

	SStreamerPayBadge();
	void Construct(const FArguments& InArgs);

	/** Shows this from now on. Nothing hides the badge. */
	void Show(const std::optional<StreamerPay::BadgeLook>& Next);
	/** Lights the border once, for a sale. */
	void Flash();

private:
	void Build(const StreamerPay::BadgeLook& Look);
	EActiveTimerReturnType Light(double CurrentTime, float DeltaTime);
	void LightBorder(float Strength);

	const FSlateColorBrush Pixel;
	FSlateRoundedBoxBrush Panel;
	TSharedPtr<const FStreamerPayStyle> Style;
	std::string Corner;
	std::optional<StreamerPay::BadgeLook> Shown;
	TSharedPtr<SBox> Place;
	TWeakPtr<FActiveTimerHandle> Timer;
	/** How much of the flash is over, in seconds. */
	float Lit = 0.0F;
};
