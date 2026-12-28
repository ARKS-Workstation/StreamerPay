#nullable enable
using System;
using System.Runtime.InteropServices;
using System.Text;
using StreamerPaySdk.Core;
using UnityEngine;

namespace StreamerPaySdk
{
    internal static class Safes
    {
        /// <summary>Where this system keeps secrets. Null if it has no such place.</summary>
        public static ISafe? For(RuntimePlatform platform, Folder folder, string game)
        {
            switch (platform)
            {
                case RuntimePlatform.WindowsPlayer:
                case RuntimePlatform.WindowsEditor:
                    return new WindowsSafe(folder);
                case RuntimePlatform.OSXPlayer:
                case RuntimePlatform.OSXEditor:
                    return new MacSafe("com.streamerpay.sdk." + game);
                default:
                    return null;
            }
        }
    }

    /// <summary>
    /// DPAPI: Windows encrypts the secret for this user of this computer. What comes out is a file like
    /// any other.
    /// </summary>
    internal sealed class WindowsSafe : ISafe
    {
        private const string Name = "licence.protected";

        /// <summary><c>CRYPTPROTECT_UI_FORBIDDEN</c>: never ask the player anything.</summary>
        private const int NoQuestions = 1;

        private readonly Folder _folder;

        public WindowsSafe(Folder folder)
        {
            _folder = folder;
        }

        public byte[]? Take()
        {
            if (!(_folder.Read(Name) is { } hidden)) return null;
            // Windows gives it out to this user of this computer only.
            return Carry(hidden, protect: false) ?? throw new UnreadableException();
        }

        public bool Put(byte[] secret)
        {
            if (!(Carry(secret, protect: true) is { } hidden)) return false;
            _folder.Write(Name, hidden, durable: true);
            return true;
        }

        private static byte[]? Carry(byte[] bytes, bool protect)
        {
            var given = new Blob { Length = bytes.Length, Bytes = Marshal.AllocHGlobal(bytes.Length) };
            var got = default(Blob);
            try
            {
                Marshal.Copy(bytes, 0, given.Bytes, bytes.Length);
                var none = IntPtr.Zero;
                var done = protect
                    ? CryptProtectData(ref given, none, none, none, none, NoQuestions, out got)
                    : CryptUnprotectData(ref given, none, none, none, none, NoQuestions, out got);
                if (!done || got.Bytes == IntPtr.Zero) return null;
                var result = new byte[got.Length];
                Marshal.Copy(got.Bytes, result, 0, got.Length);
                return result;
            }
            catch (Exception fault) when (fault is DllNotFoundException || fault is EntryPointNotFoundException)
            {
                return null;
            }
            finally
            {
                Marshal.FreeHGlobal(given.Bytes);
                if (got.Bytes != IntPtr.Zero) LocalFree(got.Bytes);
            }
        }

        [DllImport("crypt32.dll", ExactSpelling = true)]
        [return: MarshalAs(UnmanagedType.Bool)]
        private static extern bool CryptProtectData(
            ref Blob given,
            IntPtr description,
            IntPtr entropy,
            IntPtr reserved,
            IntPtr prompt,
            int flags,
            out Blob got);

        [DllImport("crypt32.dll", ExactSpelling = true)]
        [return: MarshalAs(UnmanagedType.Bool)]
        private static extern bool CryptUnprotectData(
            ref Blob given,
            IntPtr description,
            IntPtr entropy,
            IntPtr reserved,
            IntPtr prompt,
            int flags,
            out Blob got);

        [DllImport("kernel32.dll", ExactSpelling = true)]
        private static extern IntPtr LocalFree(IntPtr memory);

        /// <summary><c>DATA_BLOB</c>.</summary>
        [StructLayout(LayoutKind.Sequential)]
        private struct Blob
        {
            public int Length;
            public IntPtr Bytes;
        }
    }

    /// <summary>
    /// The Keychain of a Mac, as a password of the game. These are the older ones of its functions: Apple
    /// advises new programs to use others, which need dictionaries that are made in C. If they ever go,
    /// the licence goes into the encrypted file.
    /// <para>
    /// The player is never asked for the password of their Mac. macOS would do that after an update of a
    /// game that is not signed, and the whole game would stand still until then.
    /// </para>
    /// </summary>
    internal sealed class MacSafe : ISafe
    {
        private const string Security = "/System/Library/Frameworks/Security.framework/Security";
        private const string CoreFoundation = "/System/Library/Frameworks/CoreFoundation.framework/CoreFoundation";

        /// <summary><c>errSecItemNotFound</c>. Every other status means that the entry may be there.</summary>
        private const int NotThere = -25300;
        private static readonly byte[] Account = Encoding.UTF8.GetBytes("licence");

        private readonly byte[] _service;

        /// <param name="service">What the entry is called.</param>
        public MacSafe(string service)
        {
            _service = Encoding.UTF8.GetBytes(service);
        }

        public byte[]? Take()
        {
            byte[]? secret = null;
            var status = WithoutQuestions(() =>
            {
                var found = Find(out var length, out var data, out var item);
                if (found != 0) return found;
                secret = new byte[length];
                Marshal.Copy(data, secret, 0, secret.Length);
                SecKeychainItemFreeContent(IntPtr.Zero, data);
                CFRelease(item);
                return found;
            });
            // Locked, or it refuses an update of a game that is not signed.
            if (status != 0 && status != NotThere) throw new UnreadableException();
            return secret;
        }

        public bool Put(byte[] secret) =>
            WithoutQuestions(() =>
            {
                var size = (uint)secret.Length;
                var found = Find(out _, out var data, out var item);
                if (found == NotThere)
                {
                    return SecKeychainAddGenericPassword(
                        IntPtr.Zero,
                        (uint)_service.Length,
                        _service,
                        (uint)Account.Length,
                        Account,
                        size,
                        secret,
                        IntPtr.Zero);
                }

                if (found != 0) return found;
                SecKeychainItemFreeContent(IntPtr.Zero, data);
                var changed = SecKeychainItemModifyAttributesAndData(item, IntPtr.Zero, size, secret);
                CFRelease(item);
                return changed;
            }) == 0;

        private int Find(out uint length, out IntPtr data, out IntPtr item) =>
            SecKeychainFindGenericPassword(
                IntPtr.Zero,
                (uint)_service.Length,
                _service,
                (uint)Account.Length,
                Account,
                out length,
                out data,
                out item);

        /// <summary>The status of the system. Where it has no Keychain, there is nothing in it.</summary>
        private static int WithoutQuestions(Func<int> work)
        {
            try
            {
                // It holds for the whole game, which may use the Keychain itself.
                SecKeychainGetUserInteractionAllowed(out var before);
                SecKeychainSetUserInteractionAllowed(0);
                try
                {
                    return work();
                }
                finally
                {
                    SecKeychainSetUserInteractionAllowed(before);
                }
            }
            catch (Exception fault) when (fault is DllNotFoundException || fault is EntryPointNotFoundException)
            {
                return NotThere;
            }
        }

        [DllImport(Security)]
        private static extern int SecKeychainGetUserInteractionAllowed(out byte allowed);

        [DllImport(Security)]
        private static extern int SecKeychainSetUserInteractionAllowed(byte allowed);

        [DllImport(Security)]
        private static extern int SecKeychainFindGenericPassword(
            IntPtr keychain,
            uint serviceLength,
            byte[] service,
            uint accountLength,
            byte[] account,
            out uint length,
            out IntPtr data,
            out IntPtr item);

        [DllImport(Security)]
        private static extern int SecKeychainAddGenericPassword(
            IntPtr keychain,
            uint serviceLength,
            byte[] service,
            uint accountLength,
            byte[] account,
            uint length,
            byte[] data,
            IntPtr item);

        [DllImport(Security)]
        private static extern int SecKeychainItemModifyAttributesAndData(
            IntPtr item,
            IntPtr attributes,
            uint length,
            byte[] data);

        [DllImport(Security)]
        private static extern int SecKeychainItemFreeContent(IntPtr attributes, IntPtr data);

        [DllImport(CoreFoundation)]
        private static extern void CFRelease(IntPtr item);
    }
}
