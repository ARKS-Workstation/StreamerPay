#pragma once

#include "CoreMinimal.h"
#include "Framework/Application/IInputProcessor.h"
#include "InputCoreTypes.h"
#include "StreamerPayCore/Front.h"

class SStreamerPayScreen;
class SViewport;

DECLARE_DELEGATE_RetVal(bool, FStreamerPayOnBadgeKey);

/**
 * Hears every key before the game does. While a screen of the SDK is up, the keys and the controller
 * belong to that, so the menus of the game do not react. Otherwise it wants one key only: the one for the
 * badge, and only in a copy that has one.
 */
class FStreamerPayKeys : public IInputProcessor
{
public:
	/** `InOnBadgeKey` gives false if there is no badge, and the key is for the game. */
	FStreamerPayKeys(const TSharedRef<SStreamerPayScreen>& InScreen, const FKey& InBadgeKey,
		const FStreamerPayOnBadgeKey& InOnBadgeKey);

	/** The window of the game. In the editor, there are others beside it. */
	void SetViewport(const TSharedPtr<SViewport>& Now)
	{
		Viewport = Now;
	}

	//~ IInputProcessor
	virtual void Tick(
		const float DeltaTime, FSlateApplication& SlateApp, TSharedRef<ICursor> Cursor) override;
	virtual bool HandleKeyDownEvent(FSlateApplication& SlateApp, const FKeyEvent& InKeyEvent) override;
	virtual bool HandleAnalogInputEvent(
		FSlateApplication& SlateApp, const FAnalogInputEvent& InAnalogInputEvent) override;
	virtual bool HandleMouseMoveEvent(FSlateApplication& SlateApp, const FPointerEvent& MouseEvent) override;
	virtual const TCHAR* GetDebugName() const override;

private:
	/** Whether what is pressed now is for the game. */
	bool IsForGame() const;

	TWeakPtr<SViewport> Viewport;
	const TSharedRef<SStreamerPayScreen> Screen;
	const FKey BadgeKey;
	const FStreamerPayOnBadgeKey OnBadgeKey;
};
