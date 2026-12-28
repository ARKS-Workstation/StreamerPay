#pragma once

#include "Input/StandIn.h"
#include "Styling/SlateBrush.h"

enum class EActiveTimerReturnType : uint8
{
	Stop,
	Continue
};
class FActiveTimerHandle
{
};
using FWidgetActiveTimerDelegate = TDelegate<EActiveTimerReturnType(double, float)>;
enum class EInvalidateWidgetReason : uint8
{
	Paint,
	Layout
};

class SWidget : public TSharedFromThis<SWidget>
{
public:
	SWidget() = default;
	SWidget(const SWidget&) = delete;
	virtual ~SWidget() = default;
	virtual void OnMouseEnter(const FGeometry& MyGeometry, const FPointerEvent& MouseEvent);
	virtual FReply OnMouseMove(const FGeometry& MyGeometry, const FPointerEvent& MouseEvent);
	virtual FReply OnMouseButtonDown(const FGeometry& MyGeometry, const FPointerEvent& MouseEvent);
	virtual FReply OnMouseButtonUp(const FGeometry& MyGeometry, const FPointerEvent& MouseEvent);
	virtual FReply OnMouseButtonDoubleClick(const FGeometry& InMyGeometry, const FPointerEvent& InMouseEvent);
	virtual FReply OnMouseWheel(const FGeometry& MyGeometry, const FPointerEvent& MouseEvent);
	virtual FCursorReply OnCursorQuery(const FGeometry& MyGeometry, const FPointerEvent& CursorEvent) const;
	bool HasMouseCapture() const;
	bool HasAnyUserFocusOrFocusedDescendants() const;
	bool IsParentValid() const;
	const FGeometry& GetTickSpaceGeometry() const;
	void SetVisibility(TAttribute<EVisibility> InVisibility);
	void SetRenderTransform(TAttribute<TOptional<FSlateRenderTransform>> InTransform);
	void SetRenderTransformPivot(TAttribute<FVector2D> InTransformPivot);
	void Invalidate(EInvalidateWidgetReason InvalidateReason);
	TSharedRef<FActiveTimerHandle> RegisterActiveTimer(
		float TickPeriod, FWidgetActiveTimerDelegate TickFunction);

protected:
	template <typename Type>
	TSharedRef<Type> SharedThis(Type*);
};
