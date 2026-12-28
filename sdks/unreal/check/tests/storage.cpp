#include "Fake.h"
#include "Tests.h"

#include "Crypto.h"
#include "Store.h"

using namespace StreamerPay;

namespace
{

/** An install with everything in its files. */
LicenceFile Fill(FakeEngine& Device)
{
	Store Files(Device);
	Files.ChangeLicence(
		[](LicenceFile& File)
		{
			File.Eula = "1.2.0";
			File.LicenceToken = "header.payload.signature";
			File.RefreshToken = "refresh.refresh.refresh";
		});
	return Files.ReadLicence();
}

bool IsNew(const LicenceFile& File)
{
	return IsUuid(File.InstallId) && File.Eula.empty() && File.LicenceToken.empty() &&
		   File.RefreshToken.empty() && !File.bCopied;
}

}

void TestStorage()
{
	Testing::Begin("Storage: what is sealed for one install opens in no other");
	const std::string Id = RandomUuid();
	const std::string Sealed = Seal(Id, "a licence").value_or("");
	EXPECT(Unseal(Id, Sealed) == std::string("a licence"));
	EXPECT(!Unseal(RandomUuid(), Sealed) && !Unseal("", Sealed));
	EXPECT(Sealed.find("licence") == std::string::npos && Seal(Id, "a licence") != Sealed);
	EXPECT(Unseal(Id, Seal(Id, "").value_or("")) == std::string());
	for (size_t Length = 0; Length < Sealed.size(); ++Length)
	{
		EXPECT(!Unseal(Id, Sealed.substr(0, Length)));
		std::string Changed = Sealed;
		Changed[Length] = static_cast<char>(Changed[Length] ^ 1);
		EXPECT(!Unseal(Id, Changed));
	}
	EXPECT(!Unseal(Id, Sealed + "x"));

	for (const bool bProtects : {true, false})
	{
		const std::string Where = bProtects ? " (protected by the system)" : " (encrypted by us)";
		FakeEngine Device;
		Device.bProtects = bProtects;

		Testing::Begin("Storage: a new install" + Where);
		{
			Store Files(Device);
			const LicenceFile Fresh = Files.ReadLicence();
			EXPECT(IsNew(Fresh));
			EXPECT_SAME(Files.ReadLicence().InstallId, Fresh.InstallId);
			EXPECT_SAME(Store(Device).ReadLicence().InstallId, Fresh.InstallId);
		}

		Testing::Begin("Storage: everything comes back" + Where);
		const LicenceFile Full = Fill(Device);
		const LicenceFile Read = Store(Device).ReadLicence();
		EXPECT_SAME(Read.InstallId, Full.InstallId);
		EXPECT_SAME(Read.LicenceToken, "header.payload.signature");
		EXPECT_SAME(Read.RefreshToken, "refresh.refresh.refresh");
		EXPECT_SAME(Read.Eula, "1.2.0");
		const std::string Kept = Device.Files[EStored::Licence];
		EXPECT((Kept.find("refresh.refresh") != std::string::npos) == bProtects);

		Testing::Begin("Storage: a licence that was cut short is none" + Where);
		for (size_t Length = 0; Length < Kept.size(); Length += 7)
		{
			Device.Files[EStored::Licence] = Kept.substr(0, Length);
			const LicenceFile After = Store(Device).ReadLicence();
			EXPECT(IsNew(After));
			// The files of the system do not say whose they are. Ours have the ID beside them.
			EXPECT(bProtects ? After.InstallId != Full.InstallId : After.InstallId == Full.InstallId);
			Device.Files[EStored::Install] = Full.InstallId;
		}

		Testing::Begin("Storage: a licence from another install" + Where);
		FakeEngine Other;
		Other.bProtects = bProtects;
		Fill(Other);
		Device.Files[EStored::Licence] = Other.Files[EStored::Licence];
		EXPECT(bProtects || IsNew(Store(Device).ReadLicence()));

		Testing::Begin("Storage: a format from a later version is none" + Where);
		std::string Later =
			"{\"format\":2,\"install_id\":\"" + Full.InstallId + "\",\"licence_token\":\"x\"}";
		Device.Files[EStored::Licence] = bProtects ? Later : Seal(Full.InstallId, Later).value_or("");
		EXPECT(IsNew(Store(Device).ReadLicence()));

		Testing::Begin("Storage: a device that cannot save" + Where);
		FakeEngine Full2;
		Full2.bProtects = bProtects;
		Full2.bCanSave = false;
		Store Memory(Full2);
		const std::string First = Memory.ReadLicence().InstallId;
		Memory.ChangeLicence([](LicenceFile& File) { File.RefreshToken = "refresh.refresh.refresh"; });
		EXPECT_SAME(Memory.ReadLicence().InstallId, First);
		EXPECT_SAME(Memory.ReadLicence().RefreshToken, "refresh.refresh.refresh");
	}

	Testing::Begin("Storage: the queue comes back whole");
	Queue Waiting;
	const std::string SessionId = RandomUuid();
	Waiting.Run = StoredRun{"1.2.0", 1803902400123};
	Waiting.Sessions.push_back({SessionId, "1.2.0", 1803902400000, 1803902700000, false, true,
		{{1803902400000, 1803902460000}, {1803902500000, 1803902700000}}, true});
	Waiting.Sessions.push_back({RandomUuid(), "1.2.0", 1803902400000, std::nullopt, true, false, {}, false});
	Waiting.Events.push_back({RandomUuid(), "ch3", 1803902400000});
	Waiting.Crash =
		StoredCrash{RandomUuid(), RandomUuid(), "1.1.0", 1803902400000, std::string(64, 'b'), true};
	Waiting.ManifestSeq = {{"stable", 42}, {"early", 7}};
	Waiting.Badge = ReadBadgeSettings(*Json::Read(FakeServer::Badge(true)));
	const std::string Bytes = WriteQueue(Waiting).Write();
	const Queue Back = ReadQueue(Bytes);
	EXPECT_SAME(WriteQueue(Back).Write(), Bytes);
	EXPECT(Back.Sessions.size() == 2 && Back.Sessions[0].Played.size() == 2 && Back.Sessions[0].bKnown);
	EXPECT_SAME(Back.Sessions[0].Id, SessionId);
	// The last run died with it, and how wrong its clock was with that.
	EXPECT(!Back.Sessions[1].bRunning && !Back.Sessions[1].EndedAt && !Back.Sessions[0].bGuessed);
	EXPECT(Back.Badge && Back.Badge->Code == "MAYA" && Back.Badge->Position.empty());
	EXPECT(Back.Crash && Back.Crash->bAgreed && Back.Run && Back.Run->SeenAt == 1803902400123);

	Testing::Begin("Storage: a queue that was cut short is none, and one bad item is not all of it");
	for (size_t Length = 0; Length < Bytes.size(); Length += 11)
	{
		EXPECT_SAME(WriteQueue(ReadQueue(Bytes.substr(0, Length))).Write(), WriteQueue({}).Write());
	}
	EXPECT_SAME(WriteQueue(ReadQueue(std::string(2000, '\0'))).Write(), WriteQueue({}).Write());
	const Queue Partly =
		ReadQueue("{\"format\":1,\"sessions\":[{\"id\":\"no\"},7,null],\"events\":[{\"id\":\"" + SessionId +
				  "\",\"chapter_id\":\"ch1\",\"occurred_at\":5},{\"id\":\"" + SessionId +
				  "\",\"chapter_id\":\"no "
				  "ID\"}],\"manifest_seq\":{\"stable\":3,\"other\":4},\"badge\":{\"enabled\":true},"
				  "\"crash\":{},\"run\":[]}");
	EXPECT(Partly.Sessions.empty() && Partly.Events.size() == 1 && Partly.ManifestSeq.size() == 1);
	EXPECT(!Partly.Badge && !Partly.Crash && !Partly.Run);
}
