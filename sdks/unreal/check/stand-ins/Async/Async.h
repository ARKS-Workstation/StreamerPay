#pragma once

#include "Async/Future.h"

enum class EAsyncExecution
{
	TaskGraph,
	Thread,
	ThreadPool
};
template <typename Functor>
auto Async(EAsyncExecution, Functor&& Work) -> TFuture<decltype(Work())>
{
	return {};
}
namespace ENamedThreads
{
enum Type
{
	GameThread,
	AnyBackgroundThreadNormalTask
};
}
template <typename Functor>
void AsyncTask(ENamedThreads::Type, Functor&& Work)
{
	static_assert(std::is_invocable_v<Functor>, "A task takes nothing.");
	static_cast<void>(Work);
}
