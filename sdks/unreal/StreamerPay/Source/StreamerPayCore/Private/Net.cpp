#include "StreamerPayCore/Net.h"

#include "Text.h"

namespace StreamerPay
{

bool IsNetworkAddress(std::string_view Address)
{
	const std::string Name = Lower(Address);
	if (Name.empty() || Name == "::1" || Name == "::" || Name == "0.0.0.0")
	{
		return false;
	}
	// Its own loop, and what it takes when nobody gives it an address: 169.254.0.0/16 and fe80::/10.
	for (const std::string_view Start :
		{"127.", "169.254.", "fe8", "fe9", "fea", "feb", "[fe8", "[fe9", "[fea", "[feb", "[::1]"})
	{
		if (StartsWith(Name, Start))
		{
			return false;
		}
	}
	return true;
}

}
