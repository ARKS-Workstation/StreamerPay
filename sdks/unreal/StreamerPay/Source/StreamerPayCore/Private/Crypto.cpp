#include "Crypto.h"

#include "StreamerPayCore/Json.h"
#include "Text.h"

#include <chrono>

// The only file with OpenSSL in it: 1.1.1, which Unreal bundles, or 3. It uses nothing that one of
// them lacks or warns about. Unreal's own headers stay out, since both have a name `UI`.
#if defined(__clang__)
#pragma clang diagnostic push
#pragma clang diagnostic ignored "-Weverything"
#elif defined(_MSC_VER)
#pragma warning(push, 0)
#endif
#include <openssl/evp.h>
#include <openssl/rand.h>
#include <openssl/rsa.h>
#include <openssl/x509.h>
#if defined(__clang__)
#pragma clang diagnostic pop
#elif defined(_MSC_VER)
#pragma warning(pop)
#endif

namespace StreamerPay
{

namespace
{

constexpr size_t HashBytes = 32;
constexpr size_t KeyBytes = 3072 / 8;
constexpr size_t NonceBytes = 12;
constexpr size_t TagBytes = 16;
/** What a sealed file begins with. The number changes when the rest does. */
constexpr std::string_view SealMark = "SPL1";

struct ContextDeleter
{
	void operator()(EVP_MD_CTX* Context) const
	{
		EVP_MD_CTX_free(Context);
	}
	void operator()(EVP_CIPHER_CTX* Context) const
	{
		EVP_CIPHER_CTX_free(Context);
	}
};

const unsigned char* BytesOf(std::string_view Source)
{
	return reinterpret_cast<const unsigned char*>(Source.data());
}

unsigned char* BytesOf(std::string& Out, size_t At)
{
	return reinterpret_cast<unsigned char*>(Out.data()) + At;
}

std::string Sha256(std::string_view Bytes)
{
	std::string Out(HashBytes, '\0');
	unsigned int Length = 0;
	EVP_Digest(Bytes.data(), Bytes.size(), BytesOf(Out, 0), &Length, EVP_sha256(), nullptr);
	return Out;
}

bool FillRandom(std::string& Out)
{
	return RAND_bytes(BytesOf(Out, 0), static_cast<int>(Out.size())) == 1;
}

/** As many bytes as a hash has. They need not be secret, but no two devices may ever get the same. */
std::string AnyBytes()
{
	std::string Out(HashBytes, '\0');
	if (!FillRandom(Out))
	{
		static unsigned int Count = 0;
		++Count;
		const auto Now = std::chrono::high_resolution_clock::now().time_since_epoch().count();
		Out = Sha256(std::to_string(Now) + " " + std::to_string(Count) + " " +
					 std::to_string(reinterpret_cast<uintptr_t>(&Out)));
	}
	return Out;
}

std::string SealKey(std::string_view InstallId)
{
	return Sha256("streamerpay licence file " + Lower(InstallId));
}

}

std::string Sha256Hex(std::string_view Bytes)
{
	return ToHex(Sha256(Bytes));
}

std::string RandomUuid()
{
	std::string Bytes = AnyBytes().substr(0, 16);
	Bytes[6] = static_cast<char>((static_cast<uint8_t>(Bytes[6]) & 0x0F) | 0x40);
	Bytes[8] = static_cast<char>((static_cast<uint8_t>(Bytes[8]) & 0x3F) | 0x80);
	std::string Out = ToHex(Bytes);
	for (const size_t At : {20U, 16U, 12U, 8U})
	{
		Out.insert(At, 1, '-');
	}
	return Out;
}

double RandomFraction()
{
	const std::string Bytes = AnyBytes();
	double Fraction = 0;
	for (size_t At = 0; At < 4; ++At)
	{
		Fraction = (Fraction + static_cast<uint8_t>(Bytes[At])) / 256;
	}
	return Fraction;
}

std::string PublicKeyBytes(const PublicKey& Key)
{
	// SEQUENCE { rsaEncryption, BIT STRING { SEQUENCE { INTEGER n, INTEGER e } } }. Its numbers are the
	// same for every key of this size, and to write them down is the one way that both versions of
	// OpenSSL can load a key from its numbers.
	constexpr unsigned char Start[] = {0x30, 0x82, 0x01, 0xA2, 0x30, 0x0D, 0x06, 0x09, 0x2A, 0x86, 0x48, 0x86,
		0xF7, 0x0D, 0x01, 0x01, 0x01, 0x05, 0x00, 0x03, 0x82, 0x01, 0x8F, 0x00, 0x30, 0x82, 0x01, 0x8A, 0x02,
		0x82, 0x01, 0x81, 0x00};
	constexpr unsigned char End[] = {0x02, 0x03, 0x01, 0x00, 0x01};
	const std::optional<std::string> Modulus = FromBase64Url(Key.N);
	if (!Modulus || Modulus->size() != KeyBytes || Key.E != "AQAB" ||
		static_cast<uint8_t>(Modulus->front()) < 0x80)
	{
		return {};
	}
	return std::string(reinterpret_cast<const char*>(Start), sizeof(Start)) + *Modulus +
		   std::string(reinterpret_cast<const char*>(End), sizeof(End));
}

void TrustedKeys::KeyDeleter::operator()(evp_pkey_st* Key) const
{
	EVP_PKEY_free(Key);
}

TrustedKeys::TrustedKeys(const std::vector<PublicKey>& Keys)
{
	for (const PublicKey& Key : Keys)
	{
		const std::string Bytes = PublicKeyBytes(Key);
		const unsigned char* At = BytesOf(Bytes);
		std::unique_ptr<evp_pkey_st, KeyDeleter> Loaded(
			Bytes.empty() ? nullptr : d2i_PUBKEY(nullptr, &At, static_cast<long>(Bytes.size())));
		if (Loaded && !Has(Key.Kid))
		{
			Entries.push_back({Key.Kid, std::move(Loaded)});
		}
	}
}

const TrustedKeys::Entry* TrustedKeys::Find(std::string_view Kid) const
{
	for (const Entry& One : Entries)
	{
		if (One.Kid == Kid)
		{
			return &One;
		}
	}
	return nullptr;
}

bool TrustedKeys::Has(std::string_view Kid) const
{
	return Find(Kid) != nullptr;
}

bool TrustedKeys::Verify(std::string_view Kid, std::string_view Bytes, std::string_view Signature) const
{
	const Entry* Trusted = Find(Kid);
	const std::unique_ptr<EVP_MD_CTX, ContextDeleter> Context(EVP_MD_CTX_new());
	if (!Trusted || !Context || Signature.size() != KeyBytes)
	{
		return false;
	}
	EVP_PKEY_CTX* Padding = nullptr;
	return EVP_DigestVerifyInit(Context.get(), &Padding, EVP_sha256(), nullptr, Trusted->Key.get()) == 1 &&
		   EVP_PKEY_CTX_set_rsa_padding(Padding, RSA_PKCS1_PADDING) == 1 &&
		   EVP_DigestVerify(
			   Context.get(), BytesOf(Signature), Signature.size(), BytesOf(Bytes), Bytes.size()) == 1;
}

std::optional<std::string> Seal(std::string_view InstallId, std::string_view Plain)
{
	const std::unique_ptr<EVP_CIPHER_CTX, ContextDeleter> Context(EVP_CIPHER_CTX_new());
	const std::string Key = SealKey(InstallId);
	std::string Nonce(NonceBytes, '\0');
	if (!Context || Plain.size() > Json::MostBytes || !FillRandom(Nonce))
	{
		return std::nullopt;
	}
	std::string Out = std::string(SealMark) + Nonce;
	const size_t Start = Out.size();
	Out.resize(Start + Plain.size() + TagBytes);
	int Length = 0;
	int Rest = 0;
	const bool bDone =
		EVP_EncryptInit_ex(Context.get(), EVP_aes_256_gcm(), nullptr, BytesOf(Key), BytesOf(Nonce)) == 1 &&
		EVP_EncryptUpdate(
			Context.get(), nullptr, &Length, BytesOf(SealMark), static_cast<int>(SealMark.size())) == 1 &&
		EVP_EncryptUpdate(Context.get(), BytesOf(Out, Start), &Length, BytesOf(Plain),
			static_cast<int>(Plain.size())) == 1 &&
		EVP_EncryptFinal_ex(Context.get(), BytesOf(Out, Start + Plain.size()), &Rest) == 1 &&
		EVP_CIPHER_CTX_ctrl(Context.get(), EVP_CTRL_GCM_GET_TAG, static_cast<int>(TagBytes),
			BytesOf(Out, Start + Plain.size())) == 1;
	return bDone ? std::optional<std::string>(std::move(Out)) : std::nullopt;
}

std::optional<std::string> Unseal(std::string_view InstallId, std::string_view Sealed)
{
	const std::unique_ptr<EVP_CIPHER_CTX, ContextDeleter> Context(EVP_CIPHER_CTX_new());
	const size_t Start = SealMark.size() + NonceBytes;
	if (!Context || Sealed.size() < Start + TagBytes || Sealed.size() > Json::MostBytes * 2 ||
		!StartsWith(Sealed, SealMark))
	{
		return std::nullopt;
	}
	const std::string Key = SealKey(InstallId);
	const std::string_view Nonce = Sealed.substr(SealMark.size(), NonceBytes);
	const std::string_view Hidden = Sealed.substr(Start, Sealed.size() - Start - TagBytes);
	std::string Tag(Sealed.substr(Sealed.size() - TagBytes));
	std::string Out(Hidden.size() + TagBytes, '\0');
	int Length = 0;
	int Rest = 0;
	const bool bDone =
		EVP_DecryptInit_ex(Context.get(), EVP_aes_256_gcm(), nullptr, BytesOf(Key), BytesOf(Nonce)) == 1 &&
		EVP_DecryptUpdate(
			Context.get(), nullptr, &Length, BytesOf(SealMark), static_cast<int>(SealMark.size())) == 1 &&
		EVP_DecryptUpdate(
			Context.get(), BytesOf(Out, 0), &Length, BytesOf(Hidden), static_cast<int>(Hidden.size())) == 1 &&
		EVP_CIPHER_CTX_ctrl(
			Context.get(), EVP_CTRL_GCM_SET_TAG, static_cast<int>(TagBytes), BytesOf(Tag, 0)) == 1 &&
		EVP_DecryptFinal_ex(Context.get(), BytesOf(Out, Hidden.size()), &Rest) == 1;
	Out.resize(Hidden.size());
	return bDone ? std::optional<std::string>(std::move(Out)) : std::nullopt;
}

}
