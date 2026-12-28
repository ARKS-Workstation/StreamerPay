#pragma once

#include "CoreMinimal.h"
#include "GameFramework/GameModeBase.h"

#include "SampleGameMode.generated.h"

class SSampleMenu;

/**
 * A game as the SDK sees it: it opens its main menu when the player may play, and tells the SDK what goes
 * on (`docs/sdk-integration-checklist.md`). Copy what is in `BeginPlay` and in `SSampleMenu`.
 */
UCLASS()
class ASampleGameMode : public AGameModeBase
{
	GENERATED_BODY()

protected:
	virtual void BeginPlay() override;
	virtual void EndPlay(const EEndPlayReason::Type EndPlayReason) override;

private:
	UFUNCTION()
	void OpenMenu();

	TSharedPtr<SSampleMenu> Menu;
};
