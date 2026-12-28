#pragma once

#include "CoreMinimal.h"

template <typename Type>
class TUniquePtr
{
public:
	TUniquePtr() = default;
	explicit TUniquePtr(Type* Source);
	TUniquePtr(TUniquePtr&&) = default;
	TUniquePtr& operator=(TUniquePtr&&) = default;
	~TUniquePtr()
	{
		static_assert(sizeof(Type) > 0, "The type has to be whole where it is deleted.");
	}
	Type* Get() const;
	Type* operator->() const;
	Type& operator*() const;
	explicit operator bool() const;
	bool IsValid() const;
	void Reset();
};
template <typename Type, typename... Types>
TUniquePtr<Type> MakeUnique(Types&&... Values)
{
	static_assert(std::is_constructible_v<Type, Types...>, "There is no such constructor.");
	(static_cast<void>(Values), ...);
	return {};
}
