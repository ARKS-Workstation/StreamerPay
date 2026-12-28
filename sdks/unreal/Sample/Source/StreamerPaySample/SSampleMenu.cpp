#include "SSampleMenu.h"

#include "StreamerPay.h"

#include "Engine/World.h"
#include "Kismet/KismetSystemLibrary.h"
#include "Widgets/Input/SButton.h"
#include "Widgets/Layout/SBox.h"
#include "Widgets/SBoxPanel.h"
#include "Widgets/Text/STextBlock.h"

void SSampleMenu::Construct(const FArguments& InArgs)
{
	World = InArgs._World;
	const TSharedRef<SVerticalBox> Buttons = SNew(SVerticalBox);
	AddButton(
		*Buttons, [this] { return bPlays ? TEXT("Pause") : TEXT("Play"); },
		[this]
		{
			bPlays = !bPlays;
			UStreamerPay::SetInMenu(!bPlays);
		});
	AddButton(
		*Buttons, [this] { return FString::Printf(TEXT("Get to chapter ch%d"), Chapter + 1); },
		[this]
		{
			++Chapter;
			UStreamerPay::Chapter(FString::Printf(TEXT("ch%d"), Chapter));
		});
	AddButton(
		*Buttons, [this] { return bCutscene ? TEXT("End the cutscene") : TEXT("Start a cutscene"); },
		[this]
		{
			bCutscene = !bCutscene;
			UStreamerPay::SetBadgeVisible(!bCutscene);
		});
	AddButton(
		*Buttons, [this] { return bLessMotion ? TEXT("Less motion: on") : TEXT("Less motion: off"); },
		[this]
		{
			bLessMotion = !bLessMotion;
			UStreamerPay::SetReduceMotion(bLessMotion);
		});
	AddButton(*Buttons, [] { return TEXT("Badge"); }, [] { UStreamerPay::OpenBadgeSettings(); });
	AddButton(
		*Buttons, [] { return TEXT("Quit"); },
		[this] { UKismetSystemLibrary::QuitGame(World.Get(), nullptr, EQuitPreference::Quit, false); });

	// clang-format off
	ChildSlot
	.HAlign(HAlign_Center)
	.VAlign(VAlign_Center)
	[
		SNew(SBox)
		.WidthOverride(420.0F)
		[
			Buttons
		]
	];
	// clang-format on
}

void SSampleMenu::AddButton(SVerticalBox& To, TFunction<FString()> Label, TFunction<void()> Press)
{
	// clang-format off
	To.AddSlot()
	.AutoHeight()
	.Padding(FMargin(0.0F, 4.0F))
	[
		SNew(SButton)
		.OnClicked_Lambda([Press]
		{
			Press();
			return FReply::Handled();
		})
		[
			SNew(STextBlock)
			.Text_Lambda([Label] { return FText::FromString(Label()); })
		]
	];
	// clang-format on
}
