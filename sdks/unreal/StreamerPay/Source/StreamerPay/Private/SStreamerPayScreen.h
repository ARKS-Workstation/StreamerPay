#pragma once

#include "Brushes/SlateColorBrush.h"
#include "Brushes/SlateRoundedBoxBrush.h"
#include "CoreMinimal.h"
#include "StreamerPayCore/Front.h"
#include "StreamerPayStyle.h"
#include "Widgets/DeclarativeSyntaxSupport.h"
#include "Widgets/SCompoundWidget.h"

class SBox;
class SScrollBox;
class SStreamerPayButton;

DECLARE_DELEGATE_OneParam(FStreamerPayOnPress, StreamerPay::EPress);

/**
 * Draws a screen of the SDK, word for word as the core has it (`StreamerPay::View`): one column, with its
 * buttons one below the other. It covers the window of the game, so the mouse does not reach what is
 * behind it. The keys come from `FStreamerPayKeys`.
 */
class SStreamerPayScreen : public SCompoundWidget
{
public:
	SLATE_BEGIN_ARGS(SStreamerPayScreen)
	{
	}
	SLATE_ARGUMENT(TSharedPtr<const FStreamerPayStyle>, Style)
	SLATE_EVENT(FStreamerPayOnPress, OnPress)
	SLATE_END_ARGS()

	SStreamerPayScreen();
	void Construct(const FArguments& InArgs);

	/** Shows this from now on. An empty one hides the screen. */
	void Show(const StreamerPay::View& Next);
	bool IsShown() const
	{
		return !Shown.IsEmpty();
	}

	/** Up and down in the column. It stops at both ends. */
	void MoveFocus(int32 By);
	void PressFocused();
	/** Presses the button that the key for "back" stands for, if there is one. */
	void PressBack();
	/** Moves a long text by so many pixels of the design. */
	void Scroll(float Pixels);

	/** What the player has in their hands now. The labels name its keys. */
	void SetInput(StreamerPay::EInput Now);
	void SetReduceMotion(bool bNow);

	//~ SWidget
	virtual FReply OnMouseMove(const FGeometry& MyGeometry, const FPointerEvent& MouseEvent) override;
	virtual FReply OnMouseButtonDown(const FGeometry& MyGeometry, const FPointerEvent& MouseEvent) override;
	virtual FReply OnMouseButtonUp(const FGeometry& MyGeometry, const FPointerEvent& MouseEvent) override;
	virtual FReply OnMouseButtonDoubleClick(
		const FGeometry& MyGeometry, const FPointerEvent& MouseEvent) override;
	virtual FReply OnMouseWheel(const FGeometry& MyGeometry, const FPointerEvent& MouseEvent) override;
	virtual FCursorReply OnCursorQuery(
		const FGeometry& MyGeometry, const FPointerEvent& CursorEvent) const override;

private:
	FSlateColor GetVeil() const;
	FText GetBlockText(int32 At) const;
	FText GetLabel(int32 At) const;
	FText GetHint(int32 At) const;
	/** Only a text that is longer than its box needs one. */
	EVisibility GetScrollHintVisibility() const;
	void Build();
	TSharedRef<SWidget> MakeBlock(int32 At);
	TSharedRef<SWidget> MakeButton(int32 At);
	void Focus(int32 At);
	void Press(int32 At);

	const FSlateColorBrush White;
	const FSlateRoundedBoxBrush Paper;
	TSharedPtr<const FStreamerPayStyle> Style;
	FStreamerPayOnPress OnPress;
	StreamerPay::View Shown;
	StreamerPay::EInput Input = StreamerPay::EInput::Keyboard;
	TSharedPtr<SBox> Column;
	TSharedPtr<SScrollBox> Document;
	TArray<TSharedPtr<SStreamerPayButton>> Buttons;
	int32 Focused = 0;
	bool bReduceMotion = false;
};
