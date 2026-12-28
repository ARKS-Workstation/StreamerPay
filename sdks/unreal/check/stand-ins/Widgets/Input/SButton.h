#pragma once

#include "Widgets/SCompoundWidget.h"

using FOnClicked = TDelegate<FReply()>;
class SButton : public SCompoundWidget
{
public:
	static constexpr bool bTakesContent = true;
	SLATE_BEGIN_ARGS(SButton)
	{
	}
	template <typename Functor>
	WidgetArgsType& OnClicked_Lambda(Functor&& Source)
	{
		FOnClicked::CreateLambda(std::forward<Functor>(Source));
		return *this;
	}
	SLATE_END_ARGS()
	void Construct(const FArguments&);
};
