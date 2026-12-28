#pragma once

#include "Widgets/SWidget.h"

/** `SNew` and what a widget can be given in it. Every argument has the forms that Slate's macros give it. */
#define SLATE_BEGIN_ARGS(WidgetType)                                                                         \
public:                                                                                                      \
	struct FArguments                                                                                        \
	{                                                                                                        \
		using WidgetArgsType = FArguments;                                                                   \
		template <typename Widget = WidgetType>                                                              \
		WidgetArgsType& operator[](TSharedRef<SWidget>)                                                      \
		{                                                                                                    \
			static_assert(Widget::bTakesContent, "This widget has no content.");                             \
			return *this;                                                                                    \
		}                                                                                                    \
		template <typename SlotType>                                                                         \
		WidgetArgsType& operator+(const SlotType&)                                                           \
		{                                                                                                    \
			static_assert(                                                                                   \
				std::is_same_v<typename SlotType::Owner, WidgetType>, "A slot of another widget.");          \
			return *this;                                                                                    \
		}                                                                                                    \
		WidgetArgsType& Visibility(TAttribute<EVisibility>)                                                  \
		{                                                                                                    \
			return *this;                                                                                    \
		}                                                                                                    \
		template <typename Owner, typename Method>                                                           \
		WidgetArgsType& Visibility(Owner*, Method)                                                           \
		{                                                                                                    \
			static_assert(std::is_invocable_r_v<EVisibility, Method, const Owner*>, "No visibility.");       \
			return *this;                                                                                    \
		}                                                                                                    \
		template <typename Functor>                                                                          \
		WidgetArgsType& Visibility_Lambda(Functor&&)                                                         \
		{                                                                                                    \
			static_assert(std::is_invocable_r_v<EVisibility, Functor>, "This gives no visibility.");         \
			return *this;                                                                                    \
		}                                                                                                    \
		FArguments()
#define SLATE_ARGUMENT(Type, Name)                                                                           \
	Type _##Name;                                                                                            \
	WidgetArgsType& Name(Type InArgument)                                                                    \
	{                                                                                                        \
		_##Name = InArgument;                                                                                \
		return *this;                                                                                        \
	}
#define SLATE_ATTRIBUTE(Type, Name)                                                                          \
	TAttribute<Type> _##Name;                                                                                \
	WidgetArgsType& Name(TAttribute<Type> InAttribute)                                                       \
	{                                                                                                        \
		_##Name = InAttribute;                                                                               \
		return *this;                                                                                        \
	}                                                                                                        \
	template <typename Owner, typename Method>                                                               \
	WidgetArgsType& Name(Owner*, Method)                                                                     \
	{                                                                                                        \
		static_assert(                                                                                       \
			std::is_invocable_r_v<Type, Method, const Owner*>, "This gives no value for the attribute.");    \
		return *this;                                                                                        \
	}                                                                                                        \
	template <typename Functor>                                                                              \
	WidgetArgsType& Name##_Lambda(Functor&&)                                                                 \
	{                                                                                                        \
		static_assert(std::is_invocable_r_v<Type, Functor>, "This gives no value for the attribute.");       \
		return *this;                                                                                        \
	}
#define SLATE_EVENT(DelegateType, Name)                                                                      \
	DelegateType _##Name;                                                                                    \
	WidgetArgsType& Name(const DelegateType& InEvent)                                                        \
	{                                                                                                        \
		_##Name = InEvent;                                                                                   \
		return *this;                                                                                        \
	}
#define SLATE_END_ARGS()                                                                                     \
	}                                                                                                        \
	;
template <typename Widget>
struct TMakeStandIn
{
	TMakeStandIn& Expose(TSharedPtr<Widget>& Out);
	TSharedRef<Widget> operator<<=(const typename Widget::FArguments& Arguments) const
	{
		using Construction = decltype(std::declval<Widget&>().Construct(Arguments));
		static_assert(std::is_void_v<Construction>, "A widget is made by its `Construct`.");
		return MakeShared<Widget>();
	}
};
#define SNew(WidgetType) TMakeStandIn<WidgetType>() <<= WidgetType::FArguments()
#define SAssignNew(ExposeAs, WidgetType)                                                                     \
	TMakeStandIn<WidgetType>().Expose(ExposeAs) <<= WidgetType::FArguments()

/** What a slot of a panel can be given. */
template <typename OwnerType>
struct TSlotStandIn
{
	using Owner = OwnerType;
	TSlotStandIn& AutoHeight();
	TSlotStandIn& AutoWidth();
	TSlotStandIn& FillWidth(TAttribute<float> InFillCoefficient);
	TSlotStandIn& FillHeight(TAttribute<float> InFillCoefficient);
	TSlotStandIn& HAlign(EHorizontalAlignment InHAlignment);
	TSlotStandIn& VAlign(EVerticalAlignment InVAlignment);
	TSlotStandIn& Padding(TAttribute<FMargin> InPadding);
	TSlotStandIn& operator[](TSharedRef<SWidget> InChildWidget);
};
