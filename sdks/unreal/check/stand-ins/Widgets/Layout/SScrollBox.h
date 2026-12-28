#pragma once

#include "Widgets/SCompoundWidget.h"

class SScrollBox : public SCompoundWidget
{
public:
	SLATE_BEGIN_ARGS(SScrollBox)
	{
	}
	SLATE_END_ARGS()
	void Construct(const FArguments&);
	static TSlotStandIn<SScrollBox> Slot();
	float GetScrollOffset() const;
	float GetScrollOffsetOfEnd() const;
	void SetScrollOffset(float NewScrollOffset);
};
