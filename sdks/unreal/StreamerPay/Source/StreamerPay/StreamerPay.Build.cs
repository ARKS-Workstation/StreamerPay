using UnrealBuildTool;

/// <summary>
/// The part of the SDK that knows Unreal: requests, files, protected storage, the clock, the screens and
/// the badge. What it does with them is decided in StreamerPayCore.
/// </summary>
public class StreamerPay : ModuleRules
{
	public StreamerPay(ReadOnlyTargetRules Target) : base(Target)
	{
		PCHUsage = PCHUsageMode.UseExplicitOrSharedPCHs;

		PublicDependencyModuleNames.AddRange(new string[]
		{
			"Core",
			"CoreUObject",
			"DeveloperSettings",
			"Engine",
			"InputCore",
			"StreamerPayCore"
		});
		PrivateDependencyModuleNames.AddRange(new string[]
		{
			"ApplicationCore",
			"EngineSettings",
			"HTTP",
			"Projects",
			"Slate",
			"SlateCore",
			"Sockets"
		});

		if (Target.Platform == UnrealTargetPlatform.Win64)
		{
			// The licence is protected by DPAPI there,
			PublicSystemLibraries.Add("crypt32.lib");
		}
		else if (Target.Platform == UnrealTargetPlatform.Mac)
		{
			// and by the Keychain there.
			PublicFrameworks.Add("Security");
		}

		// The fonts are no assets, so a packaged game gets them as they are.
		foreach (string Font in new string[] { "FamiljenGrotesk-400.ttf", "FamiljenGrotesk-600.ttf", "JetBrainsMono-600.ttf",
			"OFL-FamiljenGrotesk.txt", "OFL-JetBrainsMono.txt" })
		{
			RuntimeDependencies.Add("$(PluginDir)/Resources/Fonts/" + Font);
		}
	}
}
