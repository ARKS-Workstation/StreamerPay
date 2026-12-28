#pragma once

#include "Outbox.h"

#include <string>
#include <string_view>

namespace StreamerPay
{

/** Tells the server which chapters a streamer has reached. Only a creator copy does. */
class Chapters
{
public:
	Chapters(Engine& InDevice, Licence& InOwn, Store& InFiles);

	/** False if this can be no ID of a chapter. The server would refuse all that is sent with it. */
	bool Reach(std::string_view ChapterId);
	void Update();

private:
	/** A chapter waits for 30 days, with a connection or without one (Privacy Policy 9.3). */
	void ForgetOld();
	std::optional<ApiRequest> NextEvents();
	void ForgetSent(const Json& Sent);

	Engine& Device;
	Licence& Own;
	Store& Files;
	Outbox Sending;
};

}
