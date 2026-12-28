#pragma once

#include "InputCoreTypes.h"
#include "Styling/StandIn.h"

class SWidget;

struct FGeometry
{
	FVector2f GetLocalSize() const;
	bool IsUnderLocation(const FVector2f& AbsoluteCoordinate) const;
};
struct FInputEvent
{
	bool IsRepeat() const;
	bool IsShiftDown() const;
	bool IsControlDown() const;
	bool IsAltDown() const;
	bool IsCommandDown() const;
};
struct FKeyEvent : public FInputEvent
{
	FKey GetKey() const;
};
struct FAnalogInputEvent : public FKeyEvent
{
	float GetAnalogValue() const;
};
struct FPointerEvent : public FInputEvent
{
	FKey GetEffectingButton() const;
	FVector2f GetScreenSpacePosition() const;
	FVector2f GetCursorDelta() const;
};
class FReply
{
public:
	static FReply Handled();
	static FReply Unhandled();
	FReply& CaptureMouse(TSharedRef<SWidget> InMouseCaptor);
	FReply& ReleaseMouseCapture();
};
class FCursorReply
{
public:
	static FCursorReply Cursor(EMouseCursor::Type InCursor);
};
