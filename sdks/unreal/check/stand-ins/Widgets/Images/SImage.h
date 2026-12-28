#pragma once

#include "Widgets/DeclarativeSyntaxSupport.h"

class SImage : public SWidget
{
public:
	static constexpr bool bTakesContent = false;
	SLATE_BEGIN_ARGS(SImage)
	{
	}
	SLATE_ATTRIBUTE(const FSlateBrush*, Image)
	SLATE_END_ARGS()
	void Construct(const FArguments&);
};
