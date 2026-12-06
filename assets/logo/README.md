# AirChat graphic symbol

The calligraphic conversation-loop symbol was generated through Higgsfield with Recraft V4.1
in vector mode. Only the graphic mark is used. The existing app lettering,
`AirChatSignature`, typography and product name are unchanged.

`airchat-mark.svg` is the source. Its path matches `AirChatMark.tsx` and the
scaled Android notification drawable. The mark follows the app's theme and
selected accent; exported platform icons use the established brand colours.

Regenerate the PNG assets, Safari/PWA icons and favicon with Pillow:

```sh
python3 assets/logo/raster.py
```

To refresh icon and splash resources in existing local iOS/Android generated
projects without running a clean prebuild:

```sh
python3 assets/logo/raster.py --sync-native
```

The app icon has an opaque background. Android adaptive and monochrome
foregrounds keep transparency and mask-safe margins. The notification vector
fits inside a 22dp square centred in its 24dp viewport. Browser icon URLs carry
a version query so new installations request the new artwork. Existing Safari
home-screen shortcuts may retain their OS-cached icon until re-added.

`public/icon-maskable-512.png` is a separate PWA launcher variant with more
padding: the entire flourish fits the guaranteed central safe-zone circle.
Safari uses the regular opaque touch icon; Android adaptive launchers use
the separately padded foreground, so each platform keeps its intended scale.
The Android foreground and monochrome flourish also fit the central 66dp
safe zone of the 108dp layer.

Mask references: [Android adaptive icons](https://developer.android.com/develop/ui/compose/system/icon_design_adaptive#design-adaptive-icons)
and [Web App Manifest safe zone](https://www.w3.org/TR/appmanifest/#icon-masks).
