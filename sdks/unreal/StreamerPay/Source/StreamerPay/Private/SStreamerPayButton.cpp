#include "SStreamerPayButton.h"

#include "InputCoreTypes.h"
#include "Widgets/Layout/SBorder.h"
#include "Widgets/Layout/SBox.h"
#include "Widgets/SBoxPanel.h"
#include "Widgets/Text/STextBlock.h"

namespace Design = StreamerPay::Design;

SStreamerPayButton::SStreamerPayButton()
	: Ring(FLinearColor::Transparent, Design::RadiusMedium + Design::FocusGap + Design::FocusWidth,
		  FStreamerPayStyle::GetColor(Design::Accent), Design::FocusWidth)
	, NoRing(FLinearColor::Transparent, Design::RadiusMedium)
	, Fill(FStreamerPayStyle::GetColor(Design::Surface2), Design::RadiusMedium,
		  FStreamerPayStyle::GetColor(Design::BorderStrong), 1.0F)
	, FocusedFill(FStreamerPayStyle::GetColor(Design::Surface3), Design::RadiusMedium,
		  FStreamerPayStyle::GetColor(Design::BorderStrong), 1.0F)
	, KeyFill(FStreamerPayStyle::GetColor(Design::Surface1), Design::RadiusMedium,
		  FStreamerPayStyle::GetColor(Design::BorderStrong), 1.0F)
{
}

void SStreamerPayButton::Construct(const FArguments& InArgs)
{
	OnPress = InArgs._OnPress;
	OnPoint = InArgs._OnPoint;
	const TAttribute<FText> Hint = InArgs._Hint;
	const FSlateFontInfo Font = InArgs._Style->GetFont(FStreamerPayStyle::EFont::Strong, Design::TextSize);
	SetRenderTransformPivot(FVector2D(0.5, 0.5));

	// clang-format off
	ChildSlot
	[
		SNew(SBorder)
		.BorderImage(this, &SStreamerPayButton::GetRing)
		.Padding(FMargin(Design::FocusWidth + Design::FocusGap))
		[
			SNew(SBorder)
			.BorderImage(this, &SStreamerPayButton::GetFill)
			.Padding(FMargin(Design::Space24, Design::Space8))
			[
				SNew(SBox)
				.MinDesiredHeight(Design::FocusHeight - 2 * Design::Space8)
				.VAlign(VAlign_Center)
				[
					SNew(SHorizontalBox)
					+ SHorizontalBox::Slot()
					.FillWidth(1.0F)
					.VAlign(VAlign_Center)
					[
						SNew(STextBlock)
						.Text(InArgs._Label)
						.Font(Font)
						.ColorAndOpacity(FSlateColor(FStreamerPayStyle::GetColor(Design::Text)))
						.AutoWrapText(true)
					]
					+ SHorizontalBox::Slot()
					.AutoWidth()
					.VAlign(VAlign_Center)
					.Padding(FMargin(Design::Space16, 0.0F, 0.0F, 0.0F))
					[
						SNew(SBorder)
						.BorderImage(&KeyFill)
						.Padding(FMargin(Design::Space12, 0.0F))
						.Visibility_Lambda([Hint]
						{
							return Hint.Get().IsEmpty() ? EVisibility::Collapsed : EVisibility::HitTestInvisible;
						})
						[
							SNew(STextBlock)
							.Text(Hint)
							.Font(Font)
							.ColorAndOpacity(FSlateColor(FStreamerPayStyle::GetColor(Design::Text2)))
						]
					]
				]
			]
		]
	];
	// clang-format on
}

void SStreamerPayButton::SetFocused(bool bNow, bool bMoves)
{
	if (bNow == bFocused)
	{
		return;
	}
	bFocused = bNow;
	if (bNow && bMoves)
	{
		RegisterActiveTimer(0.0F, FWidgetActiveTimerDelegate::CreateSP(this, &SStreamerPayButton::Grow));
	}
	else
	{
		Growth = 0.0F;
		ShowGrowth();
	}
	Invalidate(EInvalidateWidgetReason::Paint);
}

EActiveTimerReturnType SStreamerPayButton::Grow(double, float DeltaTime)
{
	if (!bFocused)
	{
		return EActiveTimerReturnType::Stop;
	}
	Growth = FMath::Min(Growth + DeltaTime / Design::FocusSeconds, 1.0F);
	ShowGrowth();
	return Growth < 1.0F ? EActiveTimerReturnType::Continue : EActiveTimerReturnType::Stop;
}

void SStreamerPayButton::ShowGrowth()
{
	const float Scale = 1.0F + (Design::FocusScale - 1.0F) * Design::Ease(Design::EaseOut, Growth);
	SetRenderTransform(TOptional<FSlateRenderTransform>(FSlateRenderTransform(Scale)));
}

const FSlateBrush* SStreamerPayButton::GetRing() const
{
	return bFocused ? &Ring : &NoRing;
}

const FSlateBrush* SStreamerPayButton::GetFill() const
{
	return bFocused ? &FocusedFill : &Fill;
}

void SStreamerPayButton::OnMouseEnter(const FGeometry& MyGeometry, const FPointerEvent& MouseEvent)
{
	SCompoundWidget::OnMouseEnter(MyGeometry, MouseEvent);
	OnPoint.ExecuteIfBound();
}

FReply SStreamerPayButton::OnMouseButtonDown(const FGeometry&, const FPointerEvent& MouseEvent)
{
	const bool bLeft = MouseEvent.GetEffectingButton() == EKeys::LeftMouseButton;
	return bLeft ? FReply::Handled().CaptureMouse(SharedThis(this)) : FReply::Handled();
}

FReply SStreamerPayButton::OnMouseButtonUp(const FGeometry& MyGeometry, const FPointerEvent& MouseEvent)
{
	if (!HasMouseCapture())
	{
		return FReply::Handled();
	}
	// Whoever leaves the button before they let go has changed their mind.
	if (MyGeometry.IsUnderLocation(MouseEvent.GetScreenSpacePosition()))
	{
		OnPress.ExecuteIfBound();
	}
	return FReply::Handled().ReleaseMouseCapture();
}

FCursorReply SStreamerPayButton::OnCursorQuery(const FGeometry&, const FPointerEvent&) const
{
	return FCursorReply::Cursor(EMouseCursor::Hand);
}
