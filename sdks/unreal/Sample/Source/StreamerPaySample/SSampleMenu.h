#pragma once

#include "CoreMinimal.h"
#include "Widgets/DeclarativeSyntaxSupport.h"
#include "Widgets/SCompoundWidget.h"

class SVerticalBox;
class UWorld;

/** The whole game: a menu with one button for each thing that a game tells the SDK. */
class SSampleMenu : public SCompoundWidget
{
public:
	SLATE_BEGIN_ARGS(SSampleMenu)
	{
	}
	SLATE_ARGUMENT(TWeakObjectPtr<UWorld>, World)
	SLATE_END_ARGS()

	void Construct(const FArguments& InArgs);

private:
	void AddButton(SVerticalBox& To, TFunction<FString()> Label, TFunction<void()> Press);

	TWeakObjectPtr<UWorld> World;
	/** Somebody plays. If not, the menu of the game is open. */
	bool bPlays = false;
	bool bCutscene = false;
	bool bLessMotion = false;
	int32 Chapter = 0;
};
