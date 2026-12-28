#pragma once

#include "CoreMinimal.h"

struct FKey
{
	FKey() = default;
	FKey(const FName InName);
	FKey(const TCHAR* InName);
	FText GetDisplayName(const bool bLongDisplayName = true) const;
	bool IsGamepadKey() const;
	bool IsValid() const;
	bool operator==(const FKey& Other) const;
	bool operator!=(const FKey& Other) const;
};
struct EKeys
{
	static const FKey F8;
	static const FKey LeftMouseButton;
	static const FKey Enter;
	static const FKey SpaceBar;
	static const FKey Tab;
	static const FKey Escape;
	static const FKey Up;
	static const FKey Down;
	static const FKey PageUp;
	static const FKey PageDown;
	static const FKey Gamepad_FaceButton_Bottom;
	static const FKey Gamepad_FaceButton_Right;
	static const FKey Gamepad_RightY;
	static const FKey Gamepad_DPad_Up;
	static const FKey Gamepad_DPad_Down;
	static const FKey Gamepad_LeftStick_Up;
	static const FKey Gamepad_LeftStick_Down;
};
