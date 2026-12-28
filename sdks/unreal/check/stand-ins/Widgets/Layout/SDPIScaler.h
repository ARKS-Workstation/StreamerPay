#pragma once

#include "Widgets/SCompoundWidget.h"

class SDPIScaler : public SWidget
{
public:
	static constexpr bool bTakesContent = true;
	SLATE_BEGIN_ARGS(SDPIScaler)
	{
	}
	SLATE_ATTRIBUTE(float, DPIScale)
	SLATE_END_ARGS()
	void Construct(const FArguments&);
};
