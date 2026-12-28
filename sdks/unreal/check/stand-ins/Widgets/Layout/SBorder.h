#pragma once

#include "Widgets/SCompoundWidget.h"

class SBorder : public SCompoundWidget
{
public:
	static constexpr bool bTakesContent = true;
	SLATE_BEGIN_ARGS(SBorder)
	{
	}
	SLATE_ATTRIBUTE(const FSlateBrush*, BorderImage)
	SLATE_ATTRIBUTE(FSlateColor, BorderBackgroundColor)
	SLATE_ATTRIBUTE(FMargin, Padding)
	SLATE_ARGUMENT(EHorizontalAlignment, HAlign)
	SLATE_ARGUMENT(EVerticalAlignment, VAlign)
	SLATE_END_ARGS()
	void Construct(const FArguments&);
};
