#include "StreamerPayWindow.h"

#include "SStreamerPayBadge.h"
#include "SStreamerPayScreen.h"
#include "StreamerPayStyle.h"

#include "Engine/GameViewportClient.h"
#include "Framework/Application/SlateApplication.h"
#include "Widgets/SViewport.h"

/** Above whatever the game shows. The screens cover the badge. */
static constexpr int32 BadgeLayer = 10000;
static constexpr int32 ScreenLayer = 10001;

FStreamerPayWindow::FStreamerPayWindow(const FString& InCorner, const FKey& InBadgeKey,
	const FStreamerPayOnPress& InOnPress, const FStreamerPayOnBadgeKey& InOnBadgeKey)
	: Style(MakeShared<FStreamerPayStyle>())
	, Screen(SNew(SStreamerPayScreen).Style(Style).OnPress(InOnPress))
	, Badge(SNew(SStreamerPayBadge).Style(Style).Corner(InCorner))
	, Keys(MakeShared<FStreamerPayKeys>(Screen, InBadgeKey, InOnBadgeKey))
{
	// The first in the row, so that nothing of the game can take a key away before.
	FSlateApplication::Get().RegisterInputPreProcessor(Keys, 0);
}

FStreamerPayWindow::~FStreamerPayWindow()
{
	if (FSlateApplication::IsInitialized())
	{
		FSlateApplication::Get().UnregisterInputPreProcessor(Keys);
	}
	Detach();
}

void FStreamerPayWindow::Show(UGameViewportClient* InViewport, const StreamerPay::View& View,
	const std::optional<StreamerPay::BadgeLook>& Look)
{
	if (!InViewport)
	{
		return;
	}
	// A game that clears its window, as many do when a level begins, takes these away with all the rest.
	if (Viewport.Get() != InViewport || !Screen->IsParentValid() || !Badge->IsParentValid())
	{
		Attach(*InViewport);
	}
	Screen->Show(View);
	Badge->Show(Look);
	// A game that is played with the mouse holds on to it, and the player could not get to a button.
	const TSharedPtr<SViewport> Game = InViewport->GetGameViewportWidget();
	Keys->SetViewport(Game);
	if (Screen->IsShown() && Game.IsValid() && Game->HasMouseCapture())
	{
		FSlateApplication::Get().ReleaseAllPointerCapture();
	}
}

void FStreamerPayWindow::Attach(UGameViewportClient& Game)
{
	Detach();
	Viewport = &Game;
	Game.AddViewportWidgetContent(Badge, BadgeLayer);
	Game.AddViewportWidgetContent(Screen, ScreenLayer);
}

void FStreamerPayWindow::Detach()
{
	if (UGameViewportClient* const Game = Viewport.Get())
	{
		Game->RemoveViewportWidgetContent(Badge);
		Game->RemoveViewportWidgetContent(Screen);
	}
	Viewport.Reset();
}

void FStreamerPayWindow::Flash()
{
	Badge->Flash();
}

void FStreamerPayWindow::SetReduceMotion(bool bNow)
{
	Screen->SetReduceMotion(bNow);
}
