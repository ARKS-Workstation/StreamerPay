using UnrealBuildTool;

/// <summary>
/// The part of the SDK that decides, in plain C++17: there is no type of the engine in it. The same
/// files are compiled and tested without Unreal in `sdks/unreal/check`.
/// </summary>
public class StreamerPayCore : ModuleRules
{
	public StreamerPayCore(ReadOnlyTargetRules Target) : base(Target)
	{
		// Unreal's headers and those of OpenSSL both have a name `UI`. So no file of this module gets a
		// header that it does not ask for, and none is compiled together with another.
		PCHUsage = PCHUsageMode.NoPCHs;
		bUseUnity = false;

		PrivateDependencyModuleNames.Add("Core");
		AddEngineThirdPartyPrivateStaticDependencies(Target, "OpenSSL");
	}
}
