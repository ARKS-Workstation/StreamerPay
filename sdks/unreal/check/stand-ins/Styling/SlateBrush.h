#pragma once

#include "Styling/StandIn.h"

struct FSlateBrushOutlineSettings
{
	FSlateColor Color;
	float Width = 0;
};
struct FSlateBrush
{
	FSlateColor TintColor;
	FSlateBrushOutlineSettings OutlineSettings;
};
