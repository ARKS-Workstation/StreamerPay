using System;
using System.Collections;
using UnityEngine;
using UnityEngine.UIElements;

namespace StreamerPaySdk.Samples
{
    /// <summary>
    /// A game in one file that makes every call of the SDK. Its menu is only there to press something:
    /// what matters are the lines with <c>StreamerPay</c> in them.
    /// </summary>
    public sealed class SampleGame : MonoBehaviour
    {
        private const int Chapters = 5;

        private VisualElement _menu;
        private int _chapter;
        private bool _offersBadge;

        private void Awake()
        {
            MakeMenu();
            Show("Loading");

            // First of all, before the game loads anything large. A crash before this leaves no trace.
            StreamerPay.Ready += ShowMainMenu;
            StreamerPay.Start(Settings());
        }

        private static StreamerPaySettings Settings()
        {
#if UNITY_EDITOR || DEVELOPMENT_BUILD
            // The test server: `pnpm conformance mock` in our repository. The README has a command that
            // writes these four keys out for you.
            return new StreamerPaySettings
            {
                Api = "http://127.0.0.1:4010",
                Game = "horror",
                Issuer = "streamerpay-test",
                LicenceKeys =
                {
                    new StreamerPayKey("<current licence key: kid>", "<n>"),
                    new StreamerPayKey("<next licence key: kid>", "<n>"),
                },
                ReleaseKeys =
                {
                    new StreamerPayKey("<current release key: kid>", "<n>"),
                    new StreamerPayKey("<next release key: kid>", "<n>"),
                },
            };
#else
            return new StreamerPaySettings
            {
                Api = "https://<the live address>",
                Game = "<your game ID>",
                LicenceKeys =
                {
                    new StreamerPayKey("<current licence key: kid>", "<n>"),
                    new StreamerPayKey("<next licence key: kid>", "<n>"),
                },
                ReleaseKeys =
                {
                    new StreamerPayKey("<current release key: kid>", "<n>"),
                    new StreamerPayKey("<next release key: kid>", "<n>"),
                },
            };
#endif
        }

        private void Update()
        {
            // While a screen of the SDK is open, the game's own menus do not react.
            _menu.SetEnabled(!StreamerPay.ScreenOpen);

            // Whether there is a badge can turn out some seconds after `Ready`.
            if (StreamerPay.InMenu && StreamerPay.HasBadge != _offersBadge) ShowMainMenu();
        }

        private void ShowMainMenu()
        {
            // Now the SDK may say that there is an update.
            StreamerPay.InMenu = true;
            _offersBadge = StreamerPay.HasBadge;
            Show(
                "Main menu",
                ("Play", Play),
                (StreamerPay.ReduceMotion ? "Less motion: on" : "Less motion: off", SwitchMotion),
                (StreamerPay.ReduceFlashing ? "Less flashing: on" : "Less flashing: off", SwitchFlashing),
                // Only a creator copy has a badge.
                (_offersBadge ? "Badge" : null, StreamerPay.OpenBadgeSettings),
                ("Quit", Application.Quit));
        }

        private void SwitchMotion()
        {
            StreamerPay.ReduceMotion = !StreamerPay.ReduceMotion;
            ShowMainMenu();
        }

        private void SwitchFlashing()
        {
            StreamerPay.ReduceFlashing = !StreamerPay.ReduceFlashing;
            ShowMainMenu();
        }

        private void Play()
        {
            StreamerPay.InMenu = false;
            _chapter = 0;
            NextChapter();
        }

        private void NextChapter()
        {
            _chapter += 1;
            // In every copy. The SDK sends it from a creator copy only.
            StreamerPay.Chapter("ch" + _chapter);
            Show(
                "Chapter " + _chapter,
                (_chapter < Chapters ? "Next chapter" : null, NextChapter),
                ("Cutscene", () => StartCoroutine(Cutscene())),
                ("Main menu", ShowMainMenu));
        }

        private IEnumerator Cutscene()
        {
            StreamerPay.SetBadgeVisible(false);
            Show("Cutscene, without the badge");
            yield return new WaitForSeconds(5);
            StreamerPay.SetBadgeVisible(true);
            _chapter -= 1;
            NextChapter();
        }

        private void MakeMenu()
        {
            var view = gameObject.AddComponent<Camera>();
            view.clearFlags = CameraClearFlags.SolidColor;
            view.backgroundColor = new Color(0.2f, 0.3f, 0.35f);
            var document = gameObject.AddComponent<UIDocument>();
            document.panelSettings = Instantiate(Resources.Load<PanelSettings>("StreamerPay/Panel"));
            document.panelSettings.sortingOrder = 0;
            _menu = document.rootVisualElement;
            _menu.style.fontSize = 32;
        }

        private void Show(string title, params (string Label, Action Do)[] buttons)
        {
            _menu.Clear();
            _menu.Add(new Label(title));
            foreach (var (label, action) in buttons)
            {
                if (label != null) _menu.Add(new Button(action) { text = label });
            }
        }
    }
}
