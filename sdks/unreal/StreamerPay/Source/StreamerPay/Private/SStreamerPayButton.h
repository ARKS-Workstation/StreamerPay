#pragma once

#include "Brushes/SlateRoundedBoxBrush.h"
#include "CoreMinimal.h"
#include "StreamerPayStyle.h"
#include "Widgets/DeclarativeSyntaxSupport.h"
#include "Widgets/SCompoundWidget.h"

/**
 * A button on a screen of the SDK (design 8.4). The one with the focus has a ring in the accent, another
 * fill, and is a little larger. The screen says which one that is.
 */
class SStreamerPayButton : public SCompoundWidget
{
public:
	SLATE_BEGIN_ARGS(SStreamerPayButton)
	{
	}
	SLATE_ARGUMENT(TSharedPtr<const FStreamerPayStyle>, Style)
	SLATE_ATTRIBUTE(FText, Label)
	/** The key that presses it now. Empty for none. */
	SLATE_ATTRIBUTE(FText, Hint)
	SLATE_EVENT(FSimpleDelegate, OnPress)
	/** The mouse is on it. */
	SLATE_EVENT(FSimpleDelegate, OnPoint)
	SLATE_END_ARGS()

	SStreamerPayButton();
	void Construct(const FArguments& InArgs);

	/** `bMoves` is false where the player wants less motion: then it does not grow. */
	void SetFocused(bool bNow, bool bMoves);

	//~ SWidget
	virtual void OnMouseEnter(const FGeometry& MyGeometry, const FPointerEvent& MouseEvent) override;
	virtual FReply OnMouseButtonDown(const FGeometry& MyGeometry, const FPointerEvent& MouseEvent) override;
	virtual FReply OnMouseButtonUp(const FGeometry& MyGeometry, const FPointerEvent& MouseEvent) override;
	virtual FCursorReply OnCursorQuery(
		const FGeometry& MyGeometry, const FPointerEvent& CursorEvent) const override;

private:
	EActiveTimerReturnType Grow(double CurrentTime, float DeltaTime);
	void ShowGrowth();
	const FSlateBrush* GetRing() const;
	const FSlateBrush* GetFill() const;

	const FSlateRoundedBoxBrush Ring;
	const FSlateRoundedBoxBrush NoRing;
	const FSlateRoundedBoxBrush Fill;
	const FSlateRoundedBoxBrush FocusedFill;
	const FSlateRoundedBoxBrush KeyFill;
	FSimpleDelegate OnPress;
	FSimpleDelegate OnPoint;
	bool bFocused = false;
	/** From 0 to 1: how far it has grown. */
	float Growth = 0.0F;
};
