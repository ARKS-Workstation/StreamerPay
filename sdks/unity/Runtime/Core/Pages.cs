#nullable enable
using System;
using System.Collections.Generic;

namespace StreamerPaySdk.Core
{
    /// <summary>What a player can choose on a screen of the SDK.</summary>
    internal enum Choice
    {
        SendLog,
        KeepLog,
        AcceptEula,
        ReadEula,
        OpenActivation,
        NewCode,
        TryAgain,
        Download,
        Close,
        ToggleBadge,
        Quit,
    }

    internal sealed class PageButton
    {
        public PageButton(string label, Choice choice)
        {
            Label = label;
            Choice = choice;
        }

        public string Label { get; }

        public Choice Choice { get; }
    }

    /// <summary>One screen: its words, and the buttons in one column (design 8.4).</summary>
    internal sealed class Page
    {
        public Page(string title, string text, params PageButton[] buttons)
        {
            Title = title;
            Text = text;
            Buttons = buttons;
        }

        public string Title { get; }

        public string Text { get; }

        /// <summary>The code to type, shown larger than anything else.</summary>
        public string? Code { get; set; }

        /// <summary>A web address to read or to type.</summary>
        public string? Address { get; set; }

        /// <summary>What is new in a version. It can be long, so it scrolls.</summary>
        public string? Notes { get; set; }

        /// <summary>The first one has the focus at the start. There is always one.</summary>
        public IReadOnlyList<PageButton> Buttons { get; }

        /// <summary>
        /// The button that "back" stands for, or -1. Only one that changes nothing can be: a question is
        /// never answered by leaving it.
        /// </summary>
        public int Back
        {
            get
            {
                for (var i = 0; i < Buttons.Count; i += 1)
                {
                    if (Buttons[i].Choice == Choice.Close) return i;
                }

                return -1;
            }
        }
    }

    /// <summary>What each screen says (design 8.4 and 9, <c>content/help/activation.md</c>).</summary>
    internal static class Pages
    {
        private static readonly PageButton Quit = new PageButton("Quit game", Choice.Quit);

        public static Page Crash() =>
            new Page(
                "The game stopped without warning",
                "May we have its log from last time? It helps us find the fault. It can contain technical details, "
                    + "such as your graphics card, system version and folder names. We delete it after 90 days.",
                new PageButton("Send the log", Choice.SendLog),
                new PageButton("Don't send it", Choice.KeepLog));

        public static Page Agreement(Eula eula) =>
            new Page(
                "Game Licence",
                $"Read version {eula.Version} at this address, then accept it to go on.",
                new PageButton("Accept", Choice.AcceptEula),
                new PageButton("Read it in the browser", Choice.ReadEula),
                Quit)
            {
                Address = Spoken(eula.Url),
            };

        public static Page Code(DeviceCodes codes) =>
            new Page(
                "Activate this computer",
                "Sign in on your phone or computer and type this code.",
                new PageButton("Open the page here", Choice.OpenActivation),
                Quit)
            {
                Address = Spoken(codes.Page),
                Code = codes.UserCode,
            };

        public static Page GettingCode() => new Page("Activate this computer", "Getting your code…", Quit);

        public static Page TurnedDown() =>
            new Page(
                "That request was turned down",
                "On the activation page, somebody chose \"That's not me\". If that was a mistake, get a new code.",
                new PageButton("Get a new code", Choice.NewCode),
                Quit);

        public static Page WrongDate() =>
            new Page(
                "Check this computer's date",
                "The activation didn't work because this computer has the wrong date. Set it to today's date, then try again.",
                new PageButton("Try again", Choice.NewCode),
                Quit);

        public static Page Failed() =>
            new Page(
                "The activation didn't work",
                "Get a new code and try again.",
                new PageButton("Get a new code", Choice.NewCode),
                Quit);

        public static Page NoNetwork() =>
            new Page(
                "Connect to the internet",
                "This computer has to be activated once. You need a connection for this step only, and the game goes on by itself.",
                Quit);

        public static Page NobodyAnswers() =>
            new Page(
                "Can't reach StreamerPay",
                "We keep trying. You need a connection for this step only.",
                new PageButton("Try again now", Choice.TryAgain),
                Quit);

        public static Page Checking() => new Page("One moment", "Checking your copy of the game…", Quit);

        public static Page OnHold() =>
            new Page(
                "This copy is on hold",
                "We can't renew it right now. Your library on our website says why.",
                new PageButton("Try again", Choice.TryAgain),
                Quit);

        public static Page OfflineTimeOver() =>
            new Page(
                "Go online once",
                "Your offline time is over. Connect to the internet, and the game goes on by itself.",
                Quit);

        /// <param name="days">Whole days until then. 0: less than one.</param>
        public static Page OfflineTimeEnds(int days) =>
            new Page(
                "Go online once",
                $"Your offline time is over in {(days == 0 ? "less than a day" : days == 1 ? "1 day" : $"{days} days")}. "
                    + "Connect to the internet once, and it starts again.",
                new PageButton("OK", Choice.Close));

        public static Page LicenceOver() =>
            new Page(
                "This copy has ended",
                "You can play until you quit. The next time you start the game, it has to be activated again.",
                new PageButton("OK", Choice.Close));

        public static Page Update(Offer offer, DownloadState download)
        {
            var text = download switch
            {
                DownloadState.Asking => "Getting the download…",
                DownloadState.Opened => "The download is in your browser. Quit the game before you install it.",
                DownloadState.Failed => "We couldn't get the download. Try again, or get it from your library on our website.",
                _ when offer.Required =>
                    $"This version is no longer supported. Download v{offer.Version} to keep playing.",
                _ => "",
            };
            var buttons = new List<PageButton>
            {
                new PageButton(download == DownloadState.Opened ? "Download again" : "Download", Choice.Download),
            };
            if (offer.Required || download == DownloadState.Opened) buttons.Add(Quit);
            if (!offer.Required) buttons.Add(new PageButton("Later", Choice.Close));
            return new Page($"Update ready: v{offer.Version}", text, buttons.ToArray()) { Notes = offer.Notes };
        }

        /// <param name="shown">Whether the streamer wants to see it.</param>
        /// <param name="key">The key that does the same, such as <c>F8</c>.</param>
        public static Page Badge(bool shown, string key) =>
            new Page(
                "Creator badge",
                $"It shows your code on stream. {key} hides it and shows it again.",
                new PageButton(shown ? "Hide the badge" : "Show the badge", Choice.ToggleBadge),
                new PageButton("Done", Choice.Close));

        /// <summary>An address the way people say it, without <c>https://</c>.</summary>
        private static string Spoken(string url)
        {
            var from = url.IndexOf("://", StringComparison.Ordinal);
            return (from < 0 ? url : url.Substring(from + 3)).TrimEnd('/');
        }
    }
}
