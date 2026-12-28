#pragma once

#include "CoreMinimal.h"

enum class EFontHinting : uint8
{
	Default
};
enum class EFontLoadingPolicy : uint8
{
	LazyLoad
};
struct FCompositeFallbackFont
{
};
struct FCompositeFont
{
	FCompositeFallbackFont FallbackTypeface;
};
struct FStandaloneCompositeFont : public FCompositeFont
{
	FStandaloneCompositeFont();
	FStandaloneCompositeFont(const FName& InFontName, const FString& InFontFilename,
		const EFontHinting InHinting, const EFontLoadingPolicy InLoadingPolicy);
};
