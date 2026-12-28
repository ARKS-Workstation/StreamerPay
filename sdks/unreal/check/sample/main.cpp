/**
 * The game of the sample project without Unreal, for the conformance suite: the core of the SDK, an
 * ordinary HTTP client, and files in a folder. It is no part of the plugin.
 *
 *     conformance-sample <runner's address> <folder> [--protected]
 *
 * With `--protected` the folder counts as storage that the system protects, as on Windows and macOS.
 * Without it, the core encrypts the licence.
 */
#include "RunnerGame.h"

#include <curl/curl.h>

#include <cstdio>
#include <filesystem>
#include <fstream>
#include <functional>
#include <iterator>
#include <memory>
#include <string>

namespace
{

class CommandLineEngine final : public StreamerPay::Engine
{
public:
	CommandLineEngine(const RunnerWorld& InWorld, std::filesystem::path InFolder, bool bInProtects)
		: World(InWorld)
		, Folder(std::move(InFolder))
		, bProtects(bInProtects)
		, Requests(curl_multi_init())
	{
	}

	~CommandLineEngine() override
	{
		curl_multi_cleanup(Requests);
	}

	/** Waits a moment for the net, and hands out what has come. */
	void Pump()
	{
		int Running = 0;
		curl_multi_perform(Requests, &Running);
		int Left = 0;
		while (const CURLMsg* Message = curl_multi_info_read(Requests, &Left))
		{
			if (Message->msg == CURLMSG_DONE)
			{
				Finish(Message->easy_handle, Message->data.result == CURLE_OK);
			}
		}
		if (Running > 0)
		{
			curl_multi_poll(Requests, nullptr, 0, 100, nullptr);
		}
	}

	int64_t DeviceTime() const override
	{
		return World.Now;
	}
	double Uptime() const override
	{
		return World.Uptime;
	}
	bool HasNetwork() const override
	{
		return World.bNetwork;
	}
	std::string DeviceName() const override
	{
		return "Command line \xE2\x80\x93 Unreal SDK";
	}
	std::string LastLog(size_t MostBytes) override
	{
		return World.LastLog.size() > MostBytes ? World.LastLog.substr(World.LastLog.size() - MostBytes)
												: World.LastLog;
	}
	void OpenUrl(const std::string& Url) override
	{
		Opened(Url);
	}

	void Send(const StreamerPay::HttpRequest& Request,
		std::function<void(const StreamerPay::HttpAnswer&)> Done) override
	{
		auto* One = new Transfer{Request.Body, {}, nullptr, std::move(Done)};
		CURL* Handle = curl_easy_init();
		curl_easy_setopt(Handle, CURLOPT_URL, Request.Url.c_str());
		curl_easy_setopt(Handle, CURLOPT_CUSTOMREQUEST, Request.Method.c_str());
		curl_easy_setopt(Handle, CURLOPT_PROXY, "");
		curl_easy_setopt(Handle, CURLOPT_TIMEOUT_MS, static_cast<long>(Request.TimeoutSeconds * 1000));
		if (Request.Method != "GET")
		{
			curl_easy_setopt(Handle, CURLOPT_POSTFIELDS, One->Body.data());
			curl_easy_setopt(Handle, CURLOPT_POSTFIELDSIZE_LARGE, static_cast<curl_off_t>(One->Body.size()));
		}
		for (const auto& [Name, Value] : Request.Headers)
		{
			One->Headers = curl_slist_append(One->Headers, (Name + ": " + Value).c_str());
		}
		// Otherwise it asks before it sends a large body, and waits a second for the answer.
		One->Headers = curl_slist_append(One->Headers, "Expect:");
		curl_easy_setopt(Handle, CURLOPT_HTTPHEADER, One->Headers);
		curl_easy_setopt(Handle, CURLOPT_WRITEFUNCTION, &CommandLineEngine::Receive);
		curl_easy_setopt(Handle, CURLOPT_WRITEDATA, One);
		curl_easy_setopt(Handle, CURLOPT_PRIVATE, One);
		curl_multi_add_handle(Requests, Handle);
	}

	bool Load(StreamerPay::EStored Name, std::string& Bytes) override
	{
		std::ifstream File(PathOf(Name), std::ios::binary);
		Bytes.assign(std::istreambuf_iterator<char>(File), {});
		return File.good() || File.eof();
	}
	bool Exists(StreamerPay::EStored Name) override
	{
		return std::filesystem::exists(PathOf(Name));
	}
	bool Save(StreamerPay::EStored Name, const std::string& Bytes) override
	{
		const std::filesystem::path Fresh = PathOf(Name).concat(".new");
		std::ofstream File(Fresh, std::ios::binary);
		File.write(Bytes.data(), static_cast<std::streamsize>(Bytes.size()));
		File.close();
		std::error_code Problem;
		std::filesystem::rename(Fresh, PathOf(Name), Problem);
		return File.good() && !Problem;
	}
	void Forget(StreamerPay::EStored Name) override
	{
		std::error_code Problem;
		std::filesystem::remove(PathOf(Name), Problem);
	}
	bool ProtectsLicence() const override
	{
		return bProtects;
	}

	std::function<void(const std::string&)> Opened;

private:
	struct Transfer
	{
		std::string Body;
		StreamerPay::HttpAnswer Said;
		curl_slist* Headers;
		std::function<void(const StreamerPay::HttpAnswer&)> Done;
	};

	static size_t Receive(char* Bytes, size_t Size, size_t Count, void* To)
	{
		static_cast<Transfer*>(To)->Said.Body.append(Bytes, Size * Count);
		return Size * Count;
	}

	static std::string HeaderOf(CURL* Handle, const char* Name)
	{
		curl_header* Found = nullptr;
		return curl_easy_header(Handle, Name, 0, CURLH_HEADER, -1, &Found) == CURLHE_OK ? Found->value : "";
	}

	void Finish(CURL* Handle, bool bAnswered)
	{
		char* Private = nullptr;
		curl_easy_getinfo(Handle, CURLINFO_PRIVATE, &Private);
		const std::unique_ptr<Transfer> One(reinterpret_cast<Transfer*>(Private));
		long Status = 0;
		curl_easy_getinfo(Handle, CURLINFO_RESPONSE_CODE, &Status);
		One->Said.Status = bAnswered ? static_cast<int>(Status) : 0;
		One->Said.Date = HeaderOf(Handle, "date");
		One->Said.RetryAfter = HeaderOf(Handle, "retry-after");
		curl_multi_remove_handle(Requests, Handle);
		curl_easy_cleanup(Handle);
		curl_slist_free_all(One->Headers);
		One->Done(One->Said);
	}

	std::filesystem::path PathOf(StreamerPay::EStored Name) const
	{
		constexpr const char* Names[] = {"install", "licence", "queue", "crash-log"};
		return Folder / Names[static_cast<size_t>(Name)];
	}

	const RunnerWorld& World;
	const std::filesystem::path Folder;
	const bool bProtects;
	CURLM* Requests;
};

}

int main(int Count, char** Words)
{
	if (Count < 3)
	{
		std::fputs("Usage: conformance-sample <runner's address> <folder> [--protected]\n", stderr);
		return 2;
	}
	curl_global_init(CURL_GLOBAL_DEFAULT);
	std::filesystem::create_directories(Words[2]);
	bool bFinished = false;
	{
		RunnerWorld World;
		CommandLineEngine Device(World, Words[2], Count > 3 && std::string(Words[3]) == "--protected");
		Device.Opened = [&World](const std::string& Url) { World.Opened.push_back(Url); };
		RunnerGame Game(Words[1], Device, World);
		while (Game.Step())
		{
			Device.Pump();
		}
		bFinished = Game.IsFinished();
	}
	curl_global_cleanup();
	std::puts(bFinished ? "The run is over." : "The runner is gone.");
	return bFinished ? 0 : 1;
}
