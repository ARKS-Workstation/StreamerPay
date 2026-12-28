#pragma once

#include "CoreMinimal.h"

struct FCompositeFont;
struct FSlateFontInfo
{
	float Size = 0;
	int32 LetterSpacing = 0;
	FSlateFontInfo() = default;
	FSlateFontInfo(TSharedPtr<const FCompositeFont> InCompositeFont, const float InSize,
		const FName& InTypefaceFontName = NAME_None);
};
