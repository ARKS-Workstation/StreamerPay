#pragma once

#include "Widgets/SCompoundWidget.h"

class SBox : public SCompoundWidget
{
public:
	static constexpr bool bTakesContent = true;
	SLATE_BEGIN_ARGS(SBox)
	{
	}
	SLATE_ATTRIBUTE(FOptionalSize, WidthOverride)
	SLATE_ATTRIBUTE(FOptionalSize, HeightOverride)
	SLATE_ATTRIBUTE(FOptionalSize, MinDesiredHeight)
	SLATE_ATTRIBUTE(FOptionalSize, MaxDesiredHeight)
	SLATE_ATTRIBUTE(FMargin, Padding)
	SLATE_ARGUMENT(EHorizontalAlignment, HAlign)
	SLATE_ARGUMENT(EVerticalAlignment, VAlign)
	SLATE_END_ARGS()
	void Construct(const FArguments&);
	void SetContent(const TSharedRef<SWidget>& InContent);
	void SetHAlign(EHorizontalAlignment HAlign);
	void SetVAlign(EVerticalAlignment VAlign);
};
