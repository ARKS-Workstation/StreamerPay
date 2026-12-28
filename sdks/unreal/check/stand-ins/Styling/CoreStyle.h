#pragma once

#include "Fonts/CompositeFont.h"
#include "Fonts/SlateFontInfo.h"

class FCoreStyle
{
public:
	static TSharedRef<const FCompositeFont> GetDefaultFont();
	static FSlateFontInfo GetDefaultFontStyle(const FName InTypefaceFontName, const float InSize);
};
