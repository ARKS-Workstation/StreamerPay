#pragma once

#include "StreamerPayCore/Config.h"

#include <cstddef>
#include <memory>
#include <optional>
#include <string>
#include <string_view>
#include <vector>

struct evp_pkey_st;

namespace StreamerPay
{

std::string Sha256Hex(std::string_view Bytes);
/** A UUID of version 4: from chance alone, and never from anything about the device. */
std::string RandomUuid();
/** From 0 up to, but not including, 1. */
double RandomFraction();

/**
 * The key as the bytes of its SubjectPublicKeyInfo. Empty for anything but an RSA key of 3072 bits
 * with the exponent 65537, as the company's keys are (plan P12).
 */
std::string PublicKeyBytes(const PublicKey& Key);

/** The public keys that one kind of signature is checked against, by ID. */
class TrustedKeys
{
public:
	explicit TrustedKeys(const std::vector<PublicKey>& Keys);

	bool Has(std::string_view Kid) const;
	/** Whether the named key made this signature over exactly these bytes: RS256, and nothing else. */
	bool Verify(std::string_view Kid, std::string_view Bytes, std::string_view Signature) const;

private:
	struct KeyDeleter
	{
		void operator()(evp_pkey_st* Key) const;
	};
	struct Entry
	{
		std::string Kid;
		std::unique_ptr<evp_pkey_st, KeyDeleter> Key;
	};

	const Entry* Find(std::string_view Kid) const;

	std::vector<Entry> Entries;
};

/**
 * Encrypts what no other install may read (AES-256-GCM), for a system that has no protected storage.
 * The key comes from the install ID. Nothing if there is no randomness now.
 */
std::optional<std::string> Seal(std::string_view InstallId, std::string_view Plain);
/** The same back. Nothing if one byte is missing or changed, or if it is from another install. */
std::optional<std::string> Unseal(std::string_view InstallId, std::string_view Sealed);

}
