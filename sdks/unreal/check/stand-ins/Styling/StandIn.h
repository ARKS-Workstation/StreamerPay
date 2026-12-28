#pragma once

#include "CoreMinimal.h"

/** The small types that Slate is made of. */
struct FSlateColor
{
	FSlateColor() = default;
	FSlateColor(const FLinearColor& InColor);
};
struct FMargin
{
	FMargin() = default;
	FMargin(float UniformMargin);
	FMargin(float Horizontal, float Vertical);
	FMargin(float InLeft, float InTop, float InRight, float InBottom);
};
struct FOptionalSize
{
	FOptionalSize(float SpecifiedSize);
};
struct FSlateRenderTransform
{
	explicit FSlateRenderTransform(float UniformScale);
};
enum EHorizontalAlignment : int
{
	HAlign_Fill,
	HAlign_Left,
	HAlign_Center,
	HAlign_Right
};
enum EVerticalAlignment : int
{
	VAlign_Fill,
	VAlign_Top,
	VAlign_Center,
	VAlign_Bottom
};
struct EVisibility
{
	static const EVisibility Visible;
	static const EVisibility Collapsed;
	static const EVisibility Hidden;
	static const EVisibility HitTestInvisible;
};
namespace EMouseCursor
{
enum Type
{
	None,
	Default,
	Hand
};
}

/** A value, or a function that gives it anew each time. */
template <typename Type>
class TAttribute
{
public:
	TAttribute() = default;
	template <typename Other, typename = std::enable_if_t<std::is_convertible_v<Other, Type>>>
	TAttribute(const Other& Source);
	template <typename Functor>
	static TAttribute CreateLambda(Functor&&)
	{
		static_assert(std::is_invocable_r_v<Type, Functor>, "This gives no value for the attribute.");
		return {};
	}
	const Type& Get() const;
};
