# LumenSight operator guide

The browser guide walks through a hardware-free test, a local desktop,
a standalone editor or a full property. Open **Home controls → Settings →
Operator guide** in LumenSight Editor. **Get local link** serves the same
guide on loopback without opening a browser. **Stop guide** ends the server
started by this editor.

## Find a step and keep your place

Select **Start setup** and choose a route. Use `/` or **Ctrl/Command + K**
to search for a chapter, step or command. Each step has its own link.
The editor tour, home illustration and phone examples use local sample data.
They cannot read a property or send device commands.

The browser stores a checklist for each route. A different port, browser
or downloaded guide can have separate storage. Before moving, choose
**Guide settings → Export progress**. Open the new copy, choose **Import**
and select the JSON file. **Undo last replacement** restores the previous
progress after an import or clear. Restoring preferences preserves
checklists. If storage is unavailable, export before closing the tab.

New profiles start on Stable. Checks contact GitHub Releases at launch and
daily only with permission, or when requested manually. Importing progress
keeps the receiving browser's permission. Alerts can be muted independently.
Review an offer and export progress before downloading a new guide. The
existing copy stays available. The guide has no account backend, remote
scripts or tracking pixel.

## Build and verify

From the repository root, use Node 24 and pnpm 11.5.1.

```bash
cd guide-site
pnpm install --frozen-lockfile
pnpm test
pnpm run dev
```

Both test and development commands build `dist/` from local files. Open
the URL printed after `LUMEN_GUIDE_READY`. The server binds to
`127.0.0.1` and falls back to an available port when needed. Restart the
development command after editing.

Tests check operator paths, accessible controls, asset delivery, loopback
fallback, backup compatibility and release selection. Verify changes at a
phone width and a desktop width. Use the keyboard to open a step and search,
then reload to confirm progress. Inspect the 3D tour and its fallback.
Manrope ships under the [SIL Open Font License](public/manrope-LICENSE.txt).

Desktop packages include the built site. The release build sets
`LUMEN_RELEASE_VERSION` and also emits `dist/standalone.html` with its
fonts and Three.js modules embedded. Open that file offline to verify the
downloadable version. See [delivery](../docs/deployment.md#desktop-mobile-and-browser-delivery)
for release and channel requirements.
