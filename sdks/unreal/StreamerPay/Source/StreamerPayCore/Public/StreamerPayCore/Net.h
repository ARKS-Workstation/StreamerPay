#pragma once

#include "StreamerPayCore/Api.h"

#include <string_view>

namespace StreamerPay
{

/**
 * Whether an address of an adapter, such as `192.168.1.20` or `2001:db8::1`, means that the device has a
 * network. One that a computer gives itself, because there is nobody to ask for one, does not.
 */
STREAMERPAYCORE_API bool IsNetworkAddress(std::string_view Address);

}
