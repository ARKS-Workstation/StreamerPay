#pragma once

#include "Widgets/DeclarativeSyntaxSupport.h"

class SCompoundWidget : public SWidget
{
public:
	static constexpr bool bTakesContent = false;

protected:
	TSlotStandIn<SCompoundWidget> ChildSlot;
};
