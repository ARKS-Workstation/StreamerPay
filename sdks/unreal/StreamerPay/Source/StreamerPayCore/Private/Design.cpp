#include "StreamerPayCore/Design.h"

#include <algorithm>

namespace StreamerPay::Design
{

namespace
{

constexpr float ReferenceHeight = 1080;
/** The width of 4:3 at that height. */
constexpr float LeastWidth = 1440;

float CurveAt(float First, float Second, float Part)
{
	const float Rest = 1 - Part;
	return 3 * Rest * Rest * Part * First + 3 * Rest * Part * Part * Second + Part * Part * Part;
}

}

BadgeSizes BadgeSizesFor(std::string_view Size)
{
	if (Size == "S")
	{
		return {32, 16, 14, 12};
	}
	if (Size == "L")
	{
		return {52, 26, 22.75F, 14};
	}
	return {40, 20, 17.5F, 12};
}

float Ease(const Curve& Along, float Time)
{
	const float Goal = std::clamp(Time, 0.0F, 1.0F);
	// The curve is given by a third number, which has to be found first. Halving finds it.
	float From = 0;
	float To = 1;
	for (int Step = 0; Step < 20; ++Step)
	{
		const float Middle = (From + To) / 2;
		(CurveAt(Along.X1, Along.X2, Middle) < Goal ? From : To) = Middle;
	}
	return Goal <= 0 ? 0 : Goal >= 1 ? 1 : CurveAt(Along.Y1, Along.Y2, (From + To) / 2);
}

float FlashAt(float Time)
{
	const float Part = std::clamp(Time, 0.0F, 1.0F);
	return Ease(EaseStandard, Part < 0.5F ? Part * 2 : 2 - Part * 2);
}

float ScreenScale(float Width, float Height)
{
	return std::max(std::min(Height / ReferenceHeight, Width / LeastWidth), 0.1F);
}

}
