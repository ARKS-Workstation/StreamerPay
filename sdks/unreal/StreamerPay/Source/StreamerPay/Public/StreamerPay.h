#pragma once

#include "CoreMinimal.h"
#include "Subsystems/GameInstanceSubsystem.h"
#include "Templates/PimplPtr.h"

#include "StreamerPay.generated.h"

/** An event with nothing to say but that it has happened. */
DECLARE_DYNAMIC_DELEGATE(FStreamerPayEvent);

/**
 * StreamerPay in a game (`sdks/unreal/README.md`). It starts with the game instance and ends with it, so
 * there is nothing to put into a map. All that a game calls is below, from C++ and from Blueprint.
 */
UCLASS()
class STREAMERPAY_API UStreamerPay : public UGameInstanceSubsystem
{
	GENERATED_BODY()

public:
	/**
	 * Call this once when your game starts, and open your main menu in the event. It comes at once if the
	 * player may play, and otherwise when they have activated the game. From then on playtime counts, with
	 * menus and pauses, until the game quits.
	 */
	UFUNCTION(BlueprintCallable, Category = "StreamerPay")
	static void WhenMayPlay(FStreamerPayEvent Event);

	/** Whether the player may play now. Always true where StreamerPay is switched off. */
	UFUNCTION(BlueprintPure, Category = "StreamerPay")
	static bool MayPlay();

	/**
	 * True when your main menu or your pause menu opens, and false when play goes on. The prompts of the SDK
	 * are shown in a menu only, never during play. Until you say otherwise, it takes it for a menu.
	 */
	UFUNCTION(BlueprintCallable, Category = "StreamerPay")
	static void SetInMenu(bool bInMenu);

	/**
	 * The player gets to a chapter, such as `ch3`: up to 64 letters, digits, `.`, `_` or `-`. Call it in
	 * every copy of the game. The SDK tells the server only in a creator copy.
	 */
	UFUNCTION(BlueprintCallable, Category = "StreamerPay")
	static void Chapter(const FString& ChapterId);

	/** False while a cutscene runs, and true afterwards. */
	UFUNCTION(BlueprintCallable, Category = "StreamerPay")
	static void SetBadgeVisible(bool bVisible);

	/**
	 * True while the player has your option for less motion or for less flashing on. Say it at the start and
	 * whenever it changes. The badge does not flash then, and the buttons of the SDK do not grow.
	 */
	UFUNCTION(BlueprintCallable, Category = "StreamerPay")
	static void SetReduceMotion(bool bReduce);

	/** Opens the SDK's own screen for the badge, for a button in your options. */
	UFUNCTION(BlueprintCallable, Category = "StreamerPay")
	static void OpenBadgeSettings();

	/** Whether this is a creator copy, for a button that only such a copy needs. */
	UFUNCTION(BlueprintPure, Category = "StreamerPay")
	static bool IsCreatorCopy();

	//~ USubsystem
	virtual bool ShouldCreateSubsystem(UObject* Outer) const override;
	virtual void Initialize(FSubsystemCollectionBase& Collection) override;
	virtual void Deinitialize() override;

private:
	/** What a call of the game is for. Null while the settings are wrong, and once the game quits. */
	static struct FStreamerPayGame* GetGame();
	bool Tick(float Seconds);
	/** Draws what there is to see now, and then lets those go on who wait until the player may play. */
	void Refresh();
	/** The system ends the game, such as when the player signs out. */
	void OnTerminate();
	/** The player has quit. Sends what there is to say about that, and stops. */
	void End();

	/** Everything that is there while the game runs. */
	TPimplPtr<struct FStreamerPayRun> Run;
};
