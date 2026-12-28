#include "SStreamerPayBadge.h"

#include "Widgets/Images/SImage.h"
#include "Widgets/Layout/SBorder.h"
#include "Widgets/Layout/SBox.h"
#include "Widgets/Layout/SDPIScaler.h"
#include "Widgets/SBoxPanel.h"
#include "Widgets/Text/STextBlock.h"

namespace Design = StreamerPay::Design;

SStreamerPayBadge::SStreamerPayBadge()
	: Pixel(FStreamerPayStyle::GetColor(Design::Accent))
	, Panel(FStreamerPayStyle::GetColor(Design::Background), Design::RadiusMedium,
		  FStreamerPayStyle::GetColor(Design::Text, Design::BadgeBorderAlpha), 1.0F)
{
}

void SStreamerPayBadge::Construct(const FArguments& InArgs)
{
	Style = InArgs._Style;
	Corner = TCHAR_TO_UTF8(*InArgs._Corner);
	SetVisibility(EVisibility::Collapsed);

	// clang-format off
	ChildSlot
	[
		SNew(SDPIScaler)
		.DPIScale_Lambda([this] { return FStreamerPayStyle::GetScale(*this); })
		[
			SAssignNew(Place, SBox)
			.Padding(FMargin(Design::BadgeInset))
		]
	];
	// clang-format on
}

void SStreamerPayBadge::Show(const std::optional<StreamerPay::BadgeLook>& Next)
{
	if (Next == Shown)
	{
		return;
	}
	Shown = Next;
	SetVisibility(Shown ? EVisibility::HitTestInvisible : EVisibility::Collapsed);
	if (Shown)
	{
		Build(*Shown);
	}
}

void SStreamerPayBadge::Build(const StreamerPay::BadgeLook& Look)
{
	const std::string& Where = Look.Position.empty() ? Corner : Look.Position;
	Place->SetHAlign(Where == "top_right" || Where == "bottom_right" ? HAlign_Right : HAlign_Left);
	Place->SetVAlign(Where == "bottom_left" || Where == "bottom_right" ? VAlign_Bottom : VAlign_Top);
	// Only the panel lets the game through. The words on it are always solid.
	Panel.TintColor = FSlateColor(
		FStreamerPayStyle::GetColor(Design::Background, static_cast<float>(Look.Opacity) / 100.0F));

	const Design::BadgeSizes Sizes = Design::BadgeSizesFor(Look.Size);
	const TSharedRef<SHorizontalBox> Words = SNew(SHorizontalBox);
	// clang-format off
	Words->AddSlot()
	.AutoWidth()
	.VAlign(VAlign_Center)
	[
		SNew(SBox)
		.WidthOverride(Design::Space8)
		.HeightOverride(Design::Space8)
		[
			SNew(SImage)
			.Image(&Pixel)
		]
	];
	const auto AddWord = [&Words](const std::string& Word, const FSlateFontInfo& Font, const Design::Color& Color)
	{
		if (!Word.empty())
		{
			Words->AddSlot()
			.AutoWidth()
			.VAlign(VAlign_Center)
			.Padding(FMargin(Design::Space8, 0.0F, 0.0F, 0.0F))
			[
				SNew(STextBlock)
				.Text(FText::FromString(FString(UTF8_TO_TCHAR(Word.c_str()))))
				.Font(Font)
				.ColorAndOpacity(FSlateColor(FStreamerPayStyle::GetColor(Color)))
			];
		}
	};
	const FSlateFontInfo Quiet = Style->GetFont(FStreamerPayStyle::EFont::Strong, Sizes.Words);
	AddWord(Look.Label, Quiet, Design::Text2);
	AddWord(Look.Code, Style->GetFont(FStreamerPayStyle::EFont::Code, Sizes.Code, 40), Design::Text);
	AddWord(Look.Site, Quiet, Design::Text2);
	AddWord(Look.Tag, Style->GetFont(FStreamerPayStyle::EFont::Strong, Sizes.Tag, 80), Design::Text2);

	Place->SetContent(
		SNew(SBox)
		.HeightOverride(Sizes.Height)
		[
			SNew(SBorder)
			.BorderImage(&Panel)
			.VAlign(VAlign_Center)
			.Padding(FMargin(Design::Space12, 0.0F))
			[
				Words
			]
		]);
	// clang-format on
}

void SStreamerPayBadge::Flash()
{
	Lit = 0.0F;
	if (Shown && !Timer.IsValid())
	{
		Timer =
			RegisterActiveTimer(0.0F, FWidgetActiveTimerDelegate::CreateSP(this, &SStreamerPayBadge::Light));
	}
}

EActiveTimerReturnType SStreamerPayBadge::Light(double, float DeltaTime)
{
	Lit += DeltaTime;
	const bool bOver = Lit >= Design::BadgeFlashSeconds;
	LightBorder(bOver ? 0.0F : Design::FlashAt(Lit / Design::BadgeFlashSeconds));
	return bOver ? EActiveTimerReturnType::Stop : EActiveTimerReturnType::Continue;
}

void SStreamerPayBadge::LightBorder(float Strength)
{
	Panel.OutlineSettings.Color =
		FSlateColor(FMath::Lerp(FStreamerPayStyle::GetColor(Design::Text, Design::BadgeBorderAlpha),
			FStreamerPayStyle::GetColor(Design::Accent), Strength));
	Invalidate(EInvalidateWidgetReason::Paint);
}
