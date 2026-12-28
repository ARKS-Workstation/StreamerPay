#include "SampleGameMode.h"

#include "SSampleMenu.h"
#include "StreamerPay.h"

#include "Engine/GameViewportClient.h"
#include "Engine/World.h"
#include "GameFramework/PlayerController.h"

void ASampleGameMode::BeginPlay()
{
	Super::BeginPlay();
	FStreamerPayEvent Event;
	Event.BindDynamic(this, &ASampleGameMode::OpenMenu);
	UStreamerPay::WhenMayPlay(Event);
}

void ASampleGameMode::OpenMenu()
{
	UGameViewportClient* const Viewport = GetWorld()->GetGameViewport();
	if (!Viewport || Menu.IsValid())
	{
		return;
	}
	const TSharedRef<SSampleMenu> Fresh = SNew(SSampleMenu).World(GetWorld());
	Viewport->AddViewportWidgetContent(Fresh);
	Menu = Fresh;
	if (APlayerController* const Player = GetWorld()->GetFirstPlayerController())
	{
		Player->SetInputMode(FInputModeGameAndUI());
		Player->bShowMouseCursor = true;
	}
}

void ASampleGameMode::EndPlay(const EEndPlayReason::Type EndPlayReason)
{
	UGameViewportClient* const Viewport = GetWorld()->GetGameViewport();
	if (Viewport && Menu.IsValid())
	{
		Viewport->RemoveViewportWidgetContent(Menu.ToSharedRef());
	}
	Menu.Reset();
	Super::EndPlay(EndPlayReason);
}
