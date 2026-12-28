#pragma once

#include "CoreMinimal.h"

template <typename Type>
class TPimplPtr
{
public:
	TPimplPtr() = default;
	TPimplPtr(TPimplPtr&&) = default;
	TPimplPtr& operator=(TPimplPtr&&) = default;
	Type* Get() const;
	Type* operator->() const;
	Type& operator*() const;
	explicit operator bool() const;
	bool IsValid() const;
	void Reset();
};
template <typename Type, typename... Types>
TPimplPtr<Type> MakePimpl(Types&&... Values)
{
	static_assert(std::is_constructible_v<Type, Types...>, "There is no such constructor.");
	(static_cast<void>(Values), ...);
	return {};
}
