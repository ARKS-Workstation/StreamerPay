#nullable enable
using System.IO;
using UnityEditor;
using UnityEditor.Build;
using UnityEditor.Build.Reporting;
using UnityEditor.UnityLinker;

namespace StreamerPaySdk.Editor
{
    /// <summary>
    /// Hands Unity's linker the <c>link.xml</c> next to this file, at every build. Unity looks for such
    /// files in <c>Assets</c> only, and leaves out the one of a package without a word.
    /// </summary>
    internal sealed class LinkFile : IUnityLinkerProcessor
    {
        /// <summary>The ID in <c>link.xml.meta</c>, which finds the file wherever the package is.</summary>
        private const string Id = "d268a8300c9d40ee4062256d8d53ba7e";

        public int callbackOrder => 0;

        public string GenerateAdditionalLinkXmlFile(BuildReport report, UnityLinkerBuildPipelineData data)
        {
            var path = AssetDatabase.GUIDToAssetPath(Id);
            if (string.IsNullOrEmpty(path)) throw new BuildFailedException("The link.xml of the StreamerPay SDK is missing. Install the package again.");
            return Path.GetFullPath(path);
        }

        // Unity asked for these two until 2021.1. Later versions do not know them any more.
        public void OnBeforeRun(BuildReport report, UnityLinkerBuildPipelineData data)
        {
        }

        public void OnAfterRun(BuildReport report, UnityLinkerBuildPipelineData data)
        {
        }
    }
}
