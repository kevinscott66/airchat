# AirChat brand assets

The selected key silhouette comes from the owner's preferred Higgsfield concept.
`airchat-mark.svg` is the canonical vector; `AirChatMark` uses identical geometry
and follows the selected theme. `airchat-wordmark.svg` and `AirChatWordmark` use
Manrope SemiBold600 with built-in kerning and −0.018em tracking, converted to outlines.
The font license is `assets/fonts/Manrope-OFL.txt`; no runtime font download is needed.
The handwritten `AirChatSignature` and `IslandStamp` screenshot watermark are preserved.

`glass-key-source.png` is the retained generation source. Launcher artwork is a
static glass rendering, not a native dynamic Liquid Glass implementation. Regular
iOS/Safari icons crop the optical tile to the square canvas; Android adaptive
foreground and the separate PWA maskable icon use the wider source framing so
the complete key fits the guaranteed central safe zones. The flattened Android
foreground contains its backdrop to avoid duplicate symbols in parallax layers;
the monochrome layer and notification resource use the flat key silhouette.

Regenerate app, notification, splash, Safari/PWA and favicon assets with Pillow:

```sh
python3 assets/logo/raster.py --sync-native
```

The notification drawable contains the same outline, fitted inside22dp of its24dp
viewport with even-odd fill for the key counter. `--sync-native` refreshes existing
generated projects without a clean prebuild. Browser icon URLs are versioned;
existing Safari shortcuts may retain their OS-cached icon until re-added.

Mask references: [Android adaptive icons](https://developer.android.com/develop/ui/compose/system/icon_design_adaptive#design-adaptive-icons)
and [Web App Manifest safe zone](https://www.w3.org/TR/appmanifest/#icon-masks).
