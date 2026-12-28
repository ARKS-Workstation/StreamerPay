#pragma once

#include "StreamerPayCore/Api.h"

#include <cstdint>
#include <string_view>

/**
 * The numbers of the design (`docs/design.md` 8.4), from `packages/ui/tokens.engine.json`: a test holds
 * the two together. The SDK always uses the dark theme. All sizes are pixels on a screen of 1920x1080
 * and grow and shrink with it (`ScreenScale`).
 */
namespace StreamerPay::Design
{

struct Color
{
	uint8_t Red;
	uint8_t Green;
	uint8_t Blue;
};

constexpr Color Background = {0x0E, 0x10, 0x13};
constexpr Color Surface1 = {0x15, 0x18, 0x1C};
constexpr Color Surface2 = {0x1C, 0x20, 0x25};
constexpr Color Surface3 = {0x25, 0x2A, 0x30};
constexpr Color BorderStrong = {0x6E, 0x77, 0x82};
constexpr Color Text = {0xEE, 0xF0, 0xF2};
constexpr Color Text2 = {0xA9, 0xB0, 0xB9};
constexpr Color Accent = {0xFF, 0xD2, 0x3F};

/** The border of the badge is the color of its text, this strong. */
constexpr float BadgeBorderAlpha = 0.12F;
/** How much of the game a screen lets through that only stands before the game's menu. */
constexpr float VeilAlpha = 0.92F;

constexpr float HeadingSize = 40;
/** The least size of any text on a screen: it is read from a couch. */
constexpr float TextSize = 28;
constexpr float CodeSize = 64;
constexpr float HintSize = 24;

/** The least height of whatever can have the focus. */
constexpr float FocusHeight = 64;
constexpr float FocusWidth = 4;
constexpr float FocusGap = 4;
constexpr float FocusScale = 1.04F;
constexpr float FocusSeconds = 0.12F;

/** One column, as wide as a line that is easy to read. */
constexpr float ColumnWidth = 880;
constexpr float DocumentHeight = 400;

constexpr float Space8 = 8;
constexpr float Space12 = 12;
constexpr float Space16 = 16;
constexpr float Space24 = 24;
constexpr float Space32 = 32;
constexpr float Space48 = 48;
constexpr float RadiusMedium = 8;
constexpr float RadiusLarge = 12;

/** From the edges of the screen. */
constexpr float BadgeInset = 48;
constexpr float BadgeFlashSeconds = 0.6F;

struct BadgeSizes
{
	float Height;
	float Code;
	/** The word before the code, and the site. */
	float Words;
	float Tag;
};
/** For `S`, `M` or `L`. */
STREAMERPAYCORE_API BadgeSizes BadgeSizesFor(std::string_view Size);

/** The two control points of a curve, as CSS writes them in `cubic-bezier()`. */
struct Curve
{
	float X1;
	float Y1;
	float X2;
	float Y2;
};
constexpr Curve EaseOut = {0.16F, 1, 0.3F, 1};
constexpr Curve EaseStandard = {0.2F, 0, 0, 1};
/** How far a movement is after this part of its time, both from 0 to 1. */
STREAMERPAYCORE_API float Ease(const Curve& Along, float Time);

/** How strongly the border is lit at this part of the flash: up to the accent and back, once. */
STREAMERPAYCORE_API float FlashAt(float Time);

/**
 * How large a pixel of the design is on a screen of this size. It goes by the height. Only a window that
 * is narrower than 4:3 goes by its width, or the column would not fit.
 */
STREAMERPAYCORE_API float ScreenScale(float Width, float Height);

}
