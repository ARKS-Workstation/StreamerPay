#pragma once

#include "Widgets/DeclarativeSyntaxSupport.h"

class SVerticalBox : public SWidget
{
public:
	static constexpr bool bTakesContent = false;
	SLATE_BEGIN_ARGS(SVerticalBox)
	{
	}
	SLATE_END_ARGS()
	void Construct(const FArguments&);
	static TSlotStandIn<SVerticalBox> Slot();
	TSlotStandIn<SVerticalBox> AddSlot();
};
class SHorizontalBox : public SWidget
{
public:
	static constexpr bool bTakesContent = false;
	SLATE_BEGIN_ARGS(SHorizontalBox)
	{
	}
	SLATE_END_ARGS()
	void Construct(const FArguments&);
	static TSlotStandIn<SHorizontalBox> Slot();
	TSlotStandIn<SHorizontalBox> AddSlot();
};
