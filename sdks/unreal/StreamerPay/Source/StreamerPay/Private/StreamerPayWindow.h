#pragma once

#include "CoreMinimal.h"
#include "SStreamerPayScreen.h"
#include "StreamerPayCore/Client.h"
#include "StreamerPayCore/Front.h"
#include "StreamerPayKeys.h"

class FStreamerPayStyle;
class SStreamerPayBadge;
class UGameViewportClient;

/**
 * Lays the screens and the badge of the SDK over the game, and lends them the mouse and the keys. It leaves
 * the input mode of the game as it is, so the game finds it that way afterwards.
 */
class FStreamerPayWindow
{
public:
	/** `InCorner` is where the badge goes by default, such as `top_left`. */
	FStreamerPayWindow(const FString& InCorner, const FKey& InBadgeKey, const FStreamerPayOnPress& InOnPress,
		const FStreamerPayOnBadgeKey& InOnBadgeKey);
	~FStreamerPayWindow();

	/** Shows these in the window of the game. There is none in the first moments, and then nothing happens.
	 */
	void Show(UGameViewportClient* InViewport, const StreamerPay::View& View,
		const std::optional<StreamerPay::BadgeLook>& Badge);
	void Flash();
	void SetReduceMotion(bool bNow);

private:
	void Attach(UGameViewportClient& Game);
	void Detach();

	const TSharedRef<FStreamerPayStyle> Style;
	const TSharedRef<SStreamerPayScreen> Screen;
	const TSharedRef<SStreamerPayBadge> Badge;
	const TSharedRef<FStreamerPayKeys> Keys;
	TWeakObjectPtr<UGameViewportClient> Viewport;
};
