# LumenSight operator guide

Choose **Application → Operator guide** in Studio or **Open operator guide**
in the native editor’s **Workspace**. The desktop serves the built-in guide
on `127.0.0.1` and opens your browser. Choose **Get local link** to open
the address yourself. Use **Stop local guide** in Studio
or **Stop guide** in the editor to end that server.

For a portable copy, save the HTML guide from the matching
[release](../docs/releases.md#install-and-verify). Verify its SHA-256 and
open the file in your browser. The guide works offline. The sample room,
phone preview and editor tour use local examples and cannot read a
property or send device commands.

## Choose a route

Select **Start setup** for a hardware-free protocol test, a local desktop,
a standalone editor or a full property. Use `/`, `Ctrl+K` or `⌘K` to find a
chapter, command or step. Results show a matching passage and the relevant
setup route. Search for a shortcut such as `Ctrl+S` or paste part of a
scenario filename or trace. Expand a chapter's topics to go straight to an
instruction. Bookmarks and browser history restore the selected topic,
scenario or editor tab.

## Troubleshoot a setup step

Open **Troubleshoot this step** under the step heading and choose the
symptom. For example, in **Full property → Commission devices**, choose
**Camera eye height is unconfirmed**. Use **Back to Step 09** to return
without changing the checklist. With a keyboard, Tab to **Troubleshoot
this step** and press Space. Use Tab and Enter to follow a link or Escape
to close the list.

You can also search for a symptom or browse **Operations & privacy →
Setup troubleshooting**. Save a fix like any other topic. When you reopen
a saved fix, a return link appears if it applies to your last viewed step.

## Return to an instruction

**Resume setup** takes you to the first unchecked step of a checklist in
progress. If you were reading a different step, follow **Last viewed** on
the overview to return to it, even before checking anything off. Within a
setup, choose **First unchecked** to find a step you skipped.

Use **Save step** on a checklist or **Save** beside a topic under **In this
chapter**. You can also open **Saved** in the top bar (the bookmark icon
on phones) and save the current chapter, topic, editor view or scenario.
Open **Saved** from anywhere to follow a link or remove it. Saving a step
keeps the exact setup and leaves its checkbox alone.

Each browser, port or downloaded guide can have separate storage. Choose
**Guide settings → Export progress** before switching or closing a tab
without browser storage. In the new copy select **Import** and choose the
JSON file. It contains the four checklists, last setup step, saved guide
destinations and release preferences. Search terms and full URLs stay
out of the file. Older exports without saved instructions keep the
receiving browser’s list. **Clear progress** clears checklists and the last
step while keeping saved instructions. **Undo last replacement** reverses
an import or clear. Restoring preferences keeps your progress.

If two tabs save conflicting changes, the current tab keeps its own edits
available for export. Export them before closing or reloading. Reloading
shows the progress saved by the other tab.

## Run a simulation

In **Simulation**, choose one of the six examples and select **Download
.sim**. Put the file in the repository root with the name shown under
**Run the example**. After [building the native tools](../docs/running-locally.md),
run that command in Bash from the repository root. Compare the simulator’s
assertion count with **Expected checks**. **Run the full scenario** uses
the longer repository fixture and writes a trace under `work/`.
**Copy example** copies the short test as text. If the browser blocks
clipboard access, copy the selected text.

## Guide updates

Stable is the default channel. Choose **Allow checks** to contact GitHub
Releases at launch and daily while open, or **Manual only** to check on
demand. You can mute alerts separately. Imports keep the receiving browser’s
permission. The guide has no account backend, tracking pixel or remote scripts.

## Build and verify

Use Bash, Node 24 and pnpm 11.5.1 from the repository root. Keep this
directory in the main repository.

```bash
pnpm --dir guide-site install --frozen-lockfile
pnpm --dir guide-site test
pnpm --dir guide-site run dev
```

The test and development commands rebuild `guide-site/dist/` from local
files. Open the URL after `LUMEN_GUIDE_READY`. The server uses an available
loopback port if port 4173 is busy. Restart it after editing. The static
tests cover setup instructions, keyboard controls, asset delivery, loopback
fallback, backup compatibility and release selection.

After [building the native tools](../docs/running-locally.md), run
`pnpm --dir guide-site run test:scenarios` to execute all six guide samples
and their full scenario files. The default build directory is
`build/managed/debug`. Set `LUMEN_NATIVE_ROOT` for another build directory
and `LUMEN_CONFIGURATION` for a multi-configuration build.

Check both phone and desktop widths. Check off one step, open a later one
and return to the overview. Reload and verify both destinations. Save a
topic and a simulation, reopen them from **Saved** and check the downloaded
example against the selected tab. On Step 04, compare the troubleshooting
links for Local desktop and Full property. Follow a shared symptom and
verify the return link opens the original setup. Verify the editor tour
and its fallback when WebGL is unavailable.

## Distribution

The [release build](../docs/releases.md) sets `LUMEN_RELEASE_TAG` or
`LUMEN_RELEASE_VERSION`. If both are present they must agree. Desktop
packages include the local modules and assets. The separate
`dist/standalone.html` embeds them, including the Manrope and Three.js
licenses. Open it without a network connection to check the portable copy.
The hosting worker under `dist/server/` is excluded from desktop packages.

The worker serves binary assets without decoding them for HEAD requests.
The loopback servers also handle HEAD without reading the file body.
The [installer smoke check](../scripts/ci/check-installed-guide.sh) verifies
the packaged guide assets and the running version.
