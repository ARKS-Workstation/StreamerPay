#include "StreamerPayKeys.h"

#include "SStreamerPayScreen.h"

#include "Framework/Application/SlateApplication.h"
#include "GenericPlatform/GenericApplicationMessageHandler.h"
#include "Widgets/SViewport.h"

/** How fast the right stick moves a long text, in pixels of the design in a second. */
static constexpr float StickSpeed = 1500.0F;
/** What the stick says when nobody touches it. */
static constexpr float StickAtRest = 0.25F;
static constexpr float PageOfText = StreamerPay::Design::DocumentHeight * 0.85F;

/** What the player has in their hands, by the key that they press. */
static StreamerPay::EInput FindInput(const FKey& Key)
{
	if (!Key.IsGamepadKey())
	{
		return StreamerPay::EInput::Keyboard;
	}
	// The one that sends this very event. Not every driver says what it is.
	const FInputDeviceScope* const Device = FInputDeviceScope::GetCurrent();
	return Device ? StreamerPay::GamepadNamed(TCHAR_TO_UTF8(
						*(Device->HardwareDeviceIdentifier + Device->InputDeviceName.ToString())))
				  : StreamerPay::EInput::Xbox;
}

FStreamerPayKeys::FStreamerPayKeys(const TSharedRef<SStreamerPayScreen>& InScreen, const FKey& InBadgeKey,
	const FStreamerPayOnBadgeKey& InOnBadgeKey)
	: Screen(InScreen)
	, BadgeKey(InBadgeKey)
	, OnBadgeKey(InOnBadgeKey)
{
}

bool FStreamerPayKeys::IsForGame() const
{
#if WITH_EDITOR
	const TSharedPtr<SViewport> Game = Viewport.Pin();
	return Game.IsValid() && Game->HasAnyUserFocusOrFocusedDescendants();
#else
	return true;
#endif
}

void FStreamerPayKeys::Tick(const float, FSlateApplication&, TSharedRef<ICursor>)
{
}

bool FStreamerPayKeys::HandleKeyDownEvent(FSlateApplication&, const FKeyEvent& InKeyEvent)
{
	if (!IsForGame())
	{
		return false;
	}
	const FKey Key = InKeyEvent.GetKey();
	Screen->SetInput(FindInput(Key));
	// Alt+F4, Alt+Enter, Cmd+Q: those are for the system and for the window.
	if (InKeyEvent.IsAltDown() || InKeyEvent.IsControlDown() || InKeyEvent.IsCommandDown())
	{
		return false;
	}
	if (!Screen->IsShown())
	{
		return Key == BadgeKey && !InKeyEvent.IsRepeat() && OnBadgeKey.IsBound() && OnBadgeKey.Execute();
	}
	if (Key == EKeys::Up || Key == EKeys::Gamepad_DPad_Up || Key == EKeys::Gamepad_LeftStick_Up ||
		(Key == EKeys::Tab && InKeyEvent.IsShiftDown()))
	{
		Screen->MoveFocus(-1);
	}
	else if (Key == EKeys::Down || Key == EKeys::Gamepad_DPad_Down || Key == EKeys::Gamepad_LeftStick_Down ||
			 Key == EKeys::Tab)
	{
		Screen->MoveFocus(1);
	}
	else if (Key == EKeys::PageUp || Key == EKeys::PageDown)
	{
		Screen->Scroll(Key == EKeys::PageUp ? -PageOfText : PageOfText);
	}
	else if (InKeyEvent.IsRepeat())
	{
		// A key that is held presses once.
	}
	else if (Key == EKeys::Enter || Key == EKeys::SpaceBar || Key == EKeys::Gamepad_FaceButton_Bottom)
	{
		Screen->PressFocused();
	}
	else if (Key == EKeys::Escape || Key == EKeys::Gamepad_FaceButton_Right)
	{
		Screen->PressBack();
	}
	return true;
}

bool FStreamerPayKeys::HandleAnalogInputEvent(
	FSlateApplication& SlateApp, const FAnalogInputEvent& InAnalogInputEvent)
{
	if (!Screen->IsShown() || !IsForGame())
	{
		return false;
	}
	const float Value = InAnalogInputEvent.GetAnalogValue();
	if (InAnalogInputEvent.GetKey() == EKeys::Gamepad_RightY && FMath::Abs(Value) > StickAtRest)
	{
		Screen->SetInput(FindInput(EKeys::Gamepad_RightY));
		Screen->Scroll(-Value * StickSpeed * SlateApp.GetDeltaTime());
	}
	return true;
}

bool FStreamerPayKeys::HandleMouseMoveEvent(FSlateApplication&, const FPointerEvent& MouseEvent)
{
	if (!MouseEvent.GetCursorDelta().IsNearlyZero())
	{
		Screen->SetInput(StreamerPay::EInput::Keyboard);
	}
	return false;
}

const TCHAR* FStreamerPayKeys::GetDebugName() const
{
	return TEXT("StreamerPay");
}
