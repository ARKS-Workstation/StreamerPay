#nullable enable
using System.Collections.Generic;
using StreamerPaySdk.Core;
using UnityEngine;
using UnityEngine.UIElements;

namespace StreamerPaySdk
{
    /// <summary>
    /// Draws the screens and the badge (design 8.4) with UI Toolkit. What they look like is in
    /// <c>Resources/StreamerPay/Screens.uss</c>, what they say in <c>Runtime/Core/Pages.cs</c>.
    /// </summary>
    internal sealed class ScreenPanel
    {
        /// <summary>Above everything the game draws. A canvas of uGUI goes up to 32767.</summary>
        private const int Order = 32000;

        private readonly VisualElement _screen = Box("sp-screen");
        private readonly Label _title = Words("sp-title");
        private readonly Label _text = Words("sp-text");
        private readonly Label _address = Words("sp-address");
        private readonly Label _code = Words("sp-code");
        private readonly VisualElement _notes = Box("sp-notes");
        private readonly Label _notesText = Words("sp-notes-text");
        private readonly VisualElement _notesBar = Box("sp-notes-bar");
        private readonly VisualElement _buttons = Box("sp-buttons");
        private readonly List<ButtonView> _views = new List<ButtonView>();
        private readonly BadgeView _badge;
        private Page? _page;
        private float _scrolled;
        private float _drawn;

        /// <param name="holder">The object of the SDK, which lives until the game quits.</param>
        /// <param name="corner">Where the badge goes unless the streamer has picked a corner.</param>
        public ScreenPanel(GameObject holder, BadgeCorner corner)
        {
            var document = holder.AddComponent<UIDocument>();
            document.panelSettings = Settings();
            var root = document.rootVisualElement;
            root.styleSheets.Add(Resources.Load<StyleSheet>("StreamerPay/Screens"));
            root.AddToClassList("sp-root");
            root.pickingMode = PickingMode.Ignore;

            _badge = new BadgeView(root, corner);
            var panel = Box("sp-panel");
            var brand = Box("sp-brand");
            brand.Add(Box("sp-pixel"));
            var wordmark = Words("sp-wordmark");
            wordmark.text = "StreamerPay";
            brand.Add(wordmark);
            foreach (var part in new[] { brand, _title, _text, _address, _code, _notes, _buttons }) panel.Add(part);
            _notes.Add(_notesText);
            _notes.Add(_notesBar);
            _screen.Add(panel);
            _screen.style.display = DisplayStyle.None;
            root.Add(_screen);
        }

        private static PanelSettings Settings()
        {
            // The file only brings along the shaders and the theme that the engine needs: a build leaves
            // out what no file names. All that matters is set here.
            var file = Resources.Load<PanelSettings>("StreamerPay/Panel");
            var settings = file != null ? Object.Instantiate(file) : ScriptableObject.CreateInstance<PanelSettings>();
            settings.themeStyleSheet = Resources.Load<ThemeStyleSheet>("StreamerPay/Theme");
            settings.scaleMode = PanelScaleMode.ScaleWithScreenSize;
            settings.referenceResolution = new Vector2Int(1920, 1080);
            settings.screenMatchMode = PanelScreenMatchMode.MatchWidthOrHeight;
            // By the height, so that an ultra-wide screen does not make everything larger.
            settings.match = 1;
            settings.sortingOrder = Order;
            return settings;
        }

        public static VisualElement Box(string style)
        {
            var box = new VisualElement();
            box.AddToClassList(style);
            return box;
        }

        public static Label Words(string style)
        {
            // What a server or a manifest says is text, whatever tags it seems to have.
            var words = new Label { enableRichText = false };
            words.AddToClassList("sp-words");
            words.AddToClassList(style);
            return words;
        }

        public void ShowBadge(BadgeSettings? badge, bool flash) => _badge.Show(badge, flash);

        /// <param name="page">What to show. Null: nothing.</param>
        /// <param name="focus">The button that has the focus.</param>
        /// <param name="controls">What the player has in their hands.</param>
        /// <param name="still">Whether the game's option for less motion is on.</param>
        public void Show(Page? page, int focus, Controls controls, bool still)
        {
            if (!ReferenceEquals(page, _page)) Fill(page);
            if (page == null) return;
            _screen.EnableInClassList("sp-still", still);
            if (page.Notes != null) DrawBar();
            for (var i = 0; i < _views.Count; i += 1)
            {
                var glyph = i == focus ? Glyphs.Confirm(controls) : i == page.Back ? Glyphs.Back(controls) : "";
                _views[i].Show(i == focus, glyph);
            }
        }

        private void Fill(Page? page)
        {
            _page = page;
            _screen.style.display = page == null ? DisplayStyle.None : DisplayStyle.Flex;
            if (page == null) return;
            Set(_title, page.Title);
            Set(_text, page.Text);
            Set(_address, page.Address);
            Set(_code, page.Code);
            Set(_notesText, page.Notes);
            _notes.style.display = _notesText.style.display;
            _notesBar.style.display = DisplayStyle.None;
            _notesText.style.top = 0;
            _scrolled = 0;
            _drawn = -1;
            _views.Clear();
            _buttons.Clear();
            foreach (var button in page.Buttons)
            {
                var view = new ButtonView(button.Label);
                _views.Add(view);
                _buttons.Add(view.Element);
            }
        }

        private static void Set(Label label, string? words)
        {
            label.text = words ?? "";
            label.style.display = string.IsNullOrEmpty(words) ? DisplayStyle.None : DisplayStyle.Flex;
        }

        /// <summary>The button at this place of the screen, or -1. Counted from the top left.</summary>
        public int ButtonAt(Vector2 pointer)
        {
            var place = RuntimePanelUtils.ScreenToPanel(_screen.panel, pointer);
            for (var i = 0; i < _views.Count; i += 1)
            {
                if (_views[i].Element.worldBound.Contains(place)) return i;
            }

            return -1;
        }

        /// <summary>Moves the long text on, but not past its ends.</summary>
        public void Scroll(float pixels)
        {
            if (pixels == 0 || _page?.Notes == null) return;
            var most = Mathf.Max(0, _notesText.resolvedStyle.height - _notes.resolvedStyle.height);
            _scrolled = Mathf.Clamp(_scrolled + pixels, 0, most);
            _notesText.style.top = -_scrolled;
        }

        /// <summary>The engine only knows how long the text is once it has laid it out.</summary>
        private void DrawBar()
        {
            var (all, seen) = (_notesText.resolvedStyle.height, _notes.resolvedStyle.height);
            if (!(all > seen + 1) || _drawn == _scrolled) return;
            _drawn = _scrolled;
            _notesBar.style.display = DisplayStyle.Flex;
            _notesBar.style.height = seen * seen / all;
            _notesBar.style.top = _scrolled * seen / all;
        }

        /// <summary>
        /// A button, with a ring around it while it has the focus. The ring has a gap of its own, which UI
        /// Toolkit has no outline for, so it is the border of a box around the button.
        /// </summary>
        private sealed class ButtonView
        {
            private readonly Label _glyph = Words("sp-glyph");

            public ButtonView(string label)
            {
                var face = Box("sp-face");
                var words = Words("sp-label");
                words.text = label;
                face.Add(words);
                face.Add(_glyph);
                Element.Add(face);
            }

            public VisualElement Element { get; } = Box("sp-button");

            public void Show(bool focused, string glyph)
            {
                Element.EnableInClassList("sp-focused", focused);
                if (_glyph.text != glyph) Set(_glyph, glyph);
                if (glyph.Length == 0) _glyph.style.display = DisplayStyle.None;
            }
        }
    }

    /// <summary>The badge of a creator copy. Its words come from the server.</summary>
    internal sealed class BadgeView
    {
        /// <summary>Half a flash: the border goes to the accent and back once, in 600 ms.</summary>
        private const float FlashSeconds = 0.44f;

        private static readonly string[] Corners = { "top_left", "top_right", "bottom_left", "bottom_right" };

        private readonly VisualElement _badge = ScreenPanel.Box("sp-badge");
        private readonly VisualElement _behind = ScreenPanel.Box("sp-badge-panel");
        private readonly VisualElement _border = ScreenPanel.Box("sp-badge-border");
        private readonly Label _label = ScreenPanel.Words("sp-badge-words");
        private readonly Label _code = ScreenPanel.Words("sp-badge-code");
        private readonly Label _site = ScreenPanel.Words("sp-badge-words");
        private readonly Label _tag = ScreenPanel.Words("sp-badge-tag");
        private readonly string _corner;
        private BadgeSettings? _shown;
        private float _litUntil;

        public BadgeView(VisualElement root, BadgeCorner corner)
        {
            _corner = Corners[(int)corner];
            foreach (var part in new[] { _behind, _border, ScreenPanel.Box("sp-pixel"), _label, _code, _site, _tag })
            {
                part.pickingMode = PickingMode.Ignore;
                _badge.Add(part);
            }

            _badge.pickingMode = PickingMode.Ignore;
            _badge.style.display = DisplayStyle.None;
            root.Add(_badge);
        }

        public void Show(BadgeSettings? badge, bool flash)
        {
            if (!ReferenceEquals(badge, _shown)) Fill(badge);
            var now = Time.realtimeSinceStartup;
            if (flash) _litUntil = now + FlashSeconds;
            _border.EnableInClassList("sp-lit", now < _litUntil);
        }

        private void Fill(BadgeSettings? badge)
        {
            _shown = badge;
            _badge.style.display = badge == null ? DisplayStyle.None : DisplayStyle.Flex;
            if (badge == null) return;
            _label.text = badge.Label;
            _code.text = badge.Code;
            _site.text = badge.Site;
            _tag.text = badge.Tag;
            _behind.style.opacity = badge.Opacity / 100f;
            foreach (var size in new[] { "S", "M", "L" }) _badge.EnableInClassList("sp-size-" + size, badge.Size == size);
            foreach (var corner in Corners) _badge.EnableInClassList("sp-" + corner, (badge.Position ?? _corner) == corner);
        }
    }
}
