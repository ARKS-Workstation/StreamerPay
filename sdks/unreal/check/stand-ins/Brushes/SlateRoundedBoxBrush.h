#pragma once

#include "Styling/SlateBrush.h"

struct FSlateRoundedBoxBrush : public FSlateBrush
{
	FSlateRoundedBoxBrush(const FLinearColor& InColor, float InRadius);
	FSlateRoundedBoxBrush(const FLinearColor& InColor, float InRadius, const FLinearColor& InOutlineColor,
		float InOutlineWidth);
};
