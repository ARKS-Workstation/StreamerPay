#pragma once

#include "StreamerPayCore/Api.h"

#include <cstddef>
#include <cstdint>
#include <optional>
#include <string>
#include <string_view>
#include <utility>
#include <vector>

namespace StreamerPay
{

/**
 * A JSON value (RFC 8259). The reader is strict: it refuses what is too long or too deep, what is
 * no UTF-8, half a surrogate pair, a name that an object has twice, and anything after the value.
 * A number counts only if it is a whole one that a double holds exactly, since the contract has no
 * other. So nothing here depends on the language of the system, as `strtod` does.
 */
class Json
{
public:
	enum class EKind : uint8_t
	{
		Null,
		Flag,
		Number,
		Text,
		List,
		Object
	};

	/** The largest answer that is read. */
	static constexpr size_t MostBytes = 1024 * 1024;
	/** How many lists and objects may stand inside each other. */
	static constexpr int MostDepth = 32;

	Json() = default;
	STREAMERPAYCORE_API static Json Flag(bool bValue);
	STREAMERPAYCORE_API static Json Number(int64_t Value);
	STREAMERPAYCORE_API static Json Text(std::string Value);
	STREAMERPAYCORE_API static Json List();
	STREAMERPAYCORE_API static Json Object();

	/** The value that this text is, or nothing. */
	STREAMERPAYCORE_API static std::optional<Json> Read(std::string_view Source, size_t Most = MostBytes);
	STREAMERPAYCORE_API std::string Write() const;

	EKind Kind() const
	{
		return OwnKind;
	}
	bool IsNull() const
	{
		return OwnKind == EKind::Null;
	}
	bool IsList() const
	{
		return OwnKind == EKind::List;
	}
	bool IsObject() const
	{
		return OwnKind == EKind::Object;
	}
	/** Null if it is no text. */
	const std::string* AsText() const
	{
		return OwnKind == EKind::Text ? &OwnText : nullptr;
	}
	std::optional<bool> AsFlag() const
	{
		return OwnKind == EKind::Flag ? std::optional<bool>(OwnNumber != 0) : std::nullopt;
	}
	/** Nothing for a number that is not whole, or too large. */
	std::optional<int64_t> AsWhole() const
	{
		return OwnKind == EKind::Number && bWhole ? std::optional<int64_t>(OwnNumber) : std::nullopt;
	}

	/** The items of a list, or the values of an object. */
	const std::vector<Json>& Items() const
	{
		return OwnItems;
	}
	/** The names of an object, in the order of `Items`. */
	const std::vector<std::string>& Names() const
	{
		return OwnNames;
	}
	/** What an object has under this name. Null if it has none, or if this is no object. */
	STREAMERPAYCORE_API const Json* Find(std::string_view Name) const;

	/** Adds to a list. */
	STREAMERPAYCORE_API Json& Add(Json Value);
	/** Adds to an object, which has no such name yet. */
	STREAMERPAYCORE_API Json& Set(std::string Name, Json Value);
	Json& Set(std::string Name, std::string Value)
	{
		return Set(std::move(Name), Text(std::move(Value)));
	}
	Json& Set(std::string Name, const char* Value)
	{
		return Set(std::move(Name), Text(Value));
	}

private:
	friend class JsonReader;
	void WriteTo(std::string& Out) const;

	EKind OwnKind = EKind::Null;
	bool bWhole = false;
	int64_t OwnNumber = 0;
	std::string OwnText;
	std::vector<Json> OwnItems;
	std::vector<std::string> OwnNames;
};

}
