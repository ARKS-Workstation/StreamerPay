#include "SStreamerPayScreen.h"

#include "SStreamerPayButton.h"

#include "Widgets/Layout/SBorder.h"
#include "Widgets/Layout/SBox.h"
#include "Widgets/Layout/SDPIScaler.h"
#include "Widgets/Layout/SScrollBox.h"
#include "Widgets/SBoxPanel.h"
#include "Widgets/Text/STextBlock.h"

namespace Design = StreamerPay::Design;

static FText ToScreenText(const std::string& Source)
{
	return FText::FromString(FString(UTF8_TO_TCHAR(Source.c_str())));
}

SStreamerPayScreen::SStreamerPayScreen()
	: White(FLinearColor::White)
	, Paper(FStreamerPayStyle::GetColor(Design::Surface1), Design::RadiusLarge,
		  FStreamerPayStyle::GetColor(Design::BorderStrong), 1.0F)
{
}

void SStreamerPayScreen::Construct(const FArguments& InArgs)
{
	Style = InArgs._Style;
	OnPress = InArgs._OnPress;
	SetVisibility(EVisibility::Collapsed);

	// clang-format off
	ChildSlot
	[
		SNew(SBorder)
		.BorderImage(&White)
		.BorderBackgroundColor(this, &SStreamerPayScreen::GetVeil)
		.HAlign(HAlign_Center)
		.VAlign(VAlign_Center)
		.Padding(FMargin(0.0F))
		[
			SNew(SDPIScaler)
			.DPIScale_Lambda([this] { return FStreamerPayStyle::GetScale(*this); })
			[
				SAssignNew(Column, SBox)
				.WidthOverride(Design::ColumnWidth)
			]
		]
	];
	// clang-format on
}

FSlateColor SStreamerPayScreen::GetVeil() const
{
	return FSlateColor(
		FStreamerPayStyle::GetColor(Design::Background, Shown.bCovers ? 1.0F : Design::VeilAlpha));
}

void SStreamerPayScreen::Show(const StreamerPay::View& Next)
{
	const bool bStays = Next.HasPlacesOf(Shown);
	const bool bOther = Next.Name != Shown.Name;
	Shown = Next;
	if (bStays)
	{
		// The texts are read anew each time that the screen is drawn.
		return;
	}
	const int32 Last = FMath::Max(static_cast<int32>(Shown.Buttons.size()) - 1, 0);
	Focused = bOther ? 0 : FMath::Clamp(Focused, 0, Last);
	SetVisibility(IsShown() ? EVisibility::Visible : EVisibility::Collapsed);
	Build();
}

void SStreamerPayScreen::Build()
{
	Buttons.Reset();
	Document.Reset();
	const TSharedRef<SVerticalBox> Parts = SNew(SVerticalBox);
	// clang-format off
	Parts->AddSlot()
	.AutoHeight()
	[
		SNew(STextBlock)
		.Text_Lambda([this] { return ToScreenText(Shown.Heading); })
		.Font(Style->GetFont(FStreamerPayStyle::EFont::Strong, Design::HeadingSize))
		.ColorAndOpacity(FSlateColor(FStreamerPayStyle::GetColor(Design::Text)))
		.AutoWrapText(true)
	];
	for (int32 At = 0; At < static_cast<int32>(Shown.Blocks.size()); ++At)
	{
		Parts->AddSlot()
		.AutoHeight()
		.Padding(FMargin(0.0F, Design::Space24, 0.0F, 0.0F))
		[
			MakeBlock(At)
		];
	}
	// The ring around a button belongs to it. So that the button itself is in line with the text, it stands out.
	constexpr float Ring = Design::FocusWidth + Design::FocusGap;
	for (int32 At = 0; At < static_cast<int32>(Shown.Buttons.size()); ++At)
	{
		Parts->AddSlot()
		.AutoHeight()
		.Padding(FMargin(-Ring, At == 0 ? Design::Space32 : Design::Space8, -Ring, 0.0F))
		[
			MakeButton(At)
		];
	}
	// clang-format on
	Column->SetContent(Parts);
}

FText SStreamerPayScreen::GetBlockText(int32 At) const
{
	return Shown.Blocks.size() > static_cast<size_t>(At)
			   ? ToScreenText(Shown.Blocks[static_cast<size_t>(At)].Text)
			   : FText::GetEmpty();
}

FText SStreamerPayScreen::GetLabel(int32 At) const
{
	return Shown.Buttons.size() > static_cast<size_t>(At)
			   ? ToScreenText(Shown.Buttons[static_cast<size_t>(At)].Label)
			   : FText::GetEmpty();
}

FText SStreamerPayScreen::GetHint(int32 At) const
{
	return Shown.Buttons.size() > static_cast<size_t>(At)
			   ? ToScreenText(
					 StreamerPay::KeyHint(Shown.Buttons[static_cast<size_t>(At)], At == Focused, Input))
			   : FText::GetEmpty();
}

EVisibility SStreamerPayScreen::GetScrollHintVisibility() const
{
	const bool bLonger = Document.IsValid() && Document->GetScrollOffsetOfEnd() > 0.0F;
	return bLonger ? EVisibility::HitTestInvisible : EVisibility::Collapsed;
}

TSharedRef<SWidget> SStreamerPayScreen::MakeBlock(int32 At)
{
	const StreamerPay::EBlock Kind = Shown.Blocks[static_cast<size_t>(At)].Kind;
	const bool bCode = Kind == StreamerPay::EBlock::Code;
	const bool bMono = bCode || Kind == StreamerPay::EBlock::Address;
	// A document can be as long as a licence agreement, and does not change while it is shown.
	const TAttribute<FText> Words =
		Kind == StreamerPay::EBlock::Document
			? TAttribute<FText>(GetBlockText(At))
			: TAttribute<FText>::CreateLambda([this, At] { return GetBlockText(At); });
	// clang-format off
	const TSharedRef<SWidget> Text =
		SNew(STextBlock)
		.Text(Words)
		.Font(Style->GetFont(bMono ? FStreamerPayStyle::EFont::Code : FStreamerPayStyle::EFont::Text,
			bCode ? Design::CodeSize : Design::TextSize))
		.ColorAndOpacity(FSlateColor(FStreamerPayStyle::GetColor(bMono ? Design::Text : Design::Text2)))
		.AutoWrapText(!bCode)
		.LineHeightPercentage(1.2F);
	if (Kind != StreamerPay::EBlock::Document)
	{
		return Text;
	}
	return
		SNew(SVerticalBox)
		+ SVerticalBox::Slot()
		.AutoHeight()
		[
			SNew(SBorder)
			.BorderImage(&Paper)
			.Padding(FMargin(Design::Space24))
			[
				SNew(SBox)
				.MaxDesiredHeight(Design::DocumentHeight)
				[
					SAssignNew(Document, SScrollBox)
					+ SScrollBox::Slot()
					[
						Text
					]
				]
			]
		]
		+ SVerticalBox::Slot()
		.AutoHeight()
		.Padding(FMargin(0.0F, Design::Space12, 0.0F, 0.0F))
		[
			SNew(STextBlock)
			.Text_Lambda([this] { return ToScreenText(StreamerPay::ScrollHint(Input)); })
			.Font(Style->GetFont(FStreamerPayStyle::EFont::Text, Design::TextSize))
			.ColorAndOpacity(FSlateColor(FStreamerPayStyle::GetColor(Design::Text2)))
			.Visibility(this, &SStreamerPayScreen::GetScrollHintVisibility)
		];
	// clang-format on
}

TSharedRef<SWidget> SStreamerPayScreen::MakeButton(int32 At)
{
	// clang-format off
	const TSharedRef<SStreamerPayButton> Button =
		SNew(SStreamerPayButton)
		.Style(Style)
		.Label_Lambda([this, At] { return GetLabel(At); })
		.Hint_Lambda([this, At] { return GetHint(At); })
		.OnPoint(FSimpleDelegate::CreateSP(this, &SStreamerPayScreen::Focus, At))
		.OnPress(FSimpleDelegate::CreateSP(this, &SStreamerPayScreen::Press, At));
	// clang-format on
	Button->SetFocused(At == Focused, !bReduceMotion);
	Buttons.Add(Button);
	return Button;
}

void SStreamerPayScreen::Focus(int32 At)
{
	Focused = At;
	for (int32 Other = 0; Other < Buttons.Num(); ++Other)
	{
		Buttons[Other]->SetFocused(Other == At, !bReduceMotion);
	}
}

void SStreamerPayScreen::Press(int32 At)
{
	if (At >= 0 && At < static_cast<int32>(Shown.Buttons.size()))
	{
		OnPress.ExecuteIfBound(Shown.Buttons[static_cast<size_t>(At)].Does);
	}
}

void SStreamerPayScreen::MoveFocus(int32 By)
{
	Focus(FMath::Clamp(Focused + By, 0, FMath::Max(Buttons.Num() - 1, 0)));
}

void SStreamerPayScreen::PressFocused()
{
	Press(Focused);
}

void SStreamerPayScreen::PressBack()
{
	for (int32 At = 0; At < static_cast<int32>(Shown.Buttons.size()); ++At)
	{
		if (Shown.Buttons[static_cast<size_t>(At)].bBack)
		{
			Press(At);
			return;
		}
	}
}

void SStreamerPayScreen::Scroll(float Pixels)
{
	if (Document.IsValid())
	{
		Document->SetScrollOffset(
			FMath::Clamp(Document->GetScrollOffset() + Pixels, 0.0F, Document->GetScrollOffsetOfEnd()));
	}
}

void SStreamerPayScreen::SetInput(StreamerPay::EInput Now)
{
	Input = Now;
}

void SStreamerPayScreen::SetReduceMotion(bool bNow)
{
	bReduceMotion = bNow;
}

FReply SStreamerPayScreen::OnMouseMove(const FGeometry&, const FPointerEvent&)
{
	return FReply::Handled();
}

FReply SStreamerPayScreen::OnMouseButtonDown(const FGeometry&, const FPointerEvent&)
{
	return FReply::Handled();
}

FReply SStreamerPayScreen::OnMouseButtonUp(const FGeometry&, const FPointerEvent&)
{
	return FReply::Handled();
}

FReply SStreamerPayScreen::OnMouseButtonDoubleClick(const FGeometry&, const FPointerEvent&)
{
	return FReply::Handled();
}

FReply SStreamerPayScreen::OnMouseWheel(const FGeometry&, const FPointerEvent&)
{
	return FReply::Handled();
}

FCursorReply SStreamerPayScreen::OnCursorQuery(const FGeometry&, const FPointerEvent&) const
{
	return FCursorReply::Cursor(EMouseCursor::Default);
}
