#nullable enable
using System;
using System.Diagnostics;
using System.Runtime.InteropServices;
using UnityEngine;

namespace StreamerPaySdk
{
    /// <summary>
    /// A clock that only runs forward, whatever the player sets, and also while the device sleeps. On
    /// Windows the usual one does both. On a Mac it stands still during sleep, and so does Unity's
    /// <c>Time.realtimeSinceStartup</c>, so the system is asked for the other one.
    /// </summary>
    internal sealed class SteadyClock
    {
        private const string MacLibrary = "/usr/lib/libSystem.dylib";

        /// <summary>How many seconds a tick of the Mac's clock takes. 0 on every other system.</summary>
        private readonly double _macTick;

        public SteadyClock(RuntimePlatform platform)
        {
            if (platform != RuntimePlatform.OSXPlayer && platform != RuntimePlatform.OSXEditor) return;
            try
            {
                if (mach_timebase_info(out var timebase) == 0 && mach_continuous_time() > 0)
                {
                    _macTick = (double)timebase.Numerator / timebase.Denominator / 1_000_000_000;
                }
            }
            catch (Exception fault) when (fault is DllNotFoundException || fault is EntryPointNotFoundException)
            {
                // The usual clock then. After sleep it is behind until the server has said the time.
            }
        }

        public double Seconds =>
            _macTick > 0 ? mach_continuous_time() * _macTick : (double)Stopwatch.GetTimestamp() / Stopwatch.Frequency;

        [DllImport(MacLibrary)]
        private static extern ulong mach_continuous_time();

        [DllImport(MacLibrary)]
        private static extern int mach_timebase_info(out Timebase timebase);

        /// <summary>A tick is this many nanoseconds.</summary>
        [StructLayout(LayoutKind.Sequential)]
        private struct Timebase
        {
            public uint Numerator;
            public uint Denominator;
        }
    }
}
