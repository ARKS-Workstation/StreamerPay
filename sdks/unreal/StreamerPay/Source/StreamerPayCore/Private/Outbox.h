#pragma once

#include "Http.h"
#include "Licence.h"

#include <functional>
#include <optional>
#include <string>

namespace StreamerPay
{

/**
 * Sends what waits on the device, one request after another. Until a request has its answer, the very
 * same one goes out again, with the same `Idempotency-Key`.
 */
class Outbox
{
public:
	/** The next request there is to send, or nothing. */
	using Source = std::function<std::optional<ApiRequest>()>;
	/** The server has answered this one: with nothing to complain of, or with this error. */
	using Reader = std::function<void(const ApiRequest&, const std::string& Code)>;

	Outbox(const Operation& InAsked, const Engine& Device, Licence& InOwn, Source InNext, Reader InDone);

	void Update();

private:
	const Operation& Asked;
	Licence& Own;
	const Source Next;
	const Reader Done;
	Task Sending;
	std::optional<ApiRequest> Request;
};

}
