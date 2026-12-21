# LumenSight interface tour

These screenshots compare the same tasks in the previous interface
(`4a80d65`) and the 0.9.0 redesign. The guide and editor use their default
views. The phone and terminal use separate simulated snapshots of Cedar
House. Each pair keeps its own data and window size fixed.

## Choose a setup path

Open `lumen guide`. Pick a hardware-free test, a local desktop, a standalone
editor, or a full property. Each path shows the steps that apply to it.
Check off a step, reload, and use the saved progress to continue. Press
`/` to find a chapter, command, or step.

| Before | After |
| --- | --- |
| ![The headline overlaps the diagram](interfaces/guide-before.png) | ![Setup options and an illustrated sample home](interfaces/guide-after.png) |

At 390 × 844, the old headline ran off the screen. The new guide keeps
**Start setup**, **Explore editor**, search, and navigation within reach.

| Before | After |
| --- | --- |
| ![The headline and controls extend past the right edge](interfaces/guide-phone-before.png) | ![Both primary actions fit at 390 pixels](interfaces/guide-phone-after.png) |

## Test how movement changes the lights

Run `lumen editor` without a home ID. The demo opens with the near walls and
ceiling out of the way. Pick a label in the viewport or search for an object
in **Object Explorer**. Turn **Cutaway** off to see the full shell. The
1440 × 900 comparison uses the portable renderer and a fresh workspace.
Existing users can choose **View → Reset Workspace** to try the new layout.

| Before | After |
| --- | --- |
| ![A closed shell blocks the view into the demo](interfaces/editor-before.png) | ![The cutaway shows the sensor, person and light zone](interfaces/editor-after.png) |

In the untouched demo, choose **Add sample walk**, then **Play**. Select
**Path** and drag the playhead to 12 seconds. The light is off because the
person has looked away long enough. Scrub back to 2 seconds to see the
pending shutoff. Undo removes the walk. These changes stay in the local
demo unless you save it.

![Six path markers and the light off at 12 seconds](interfaces/editor-walk.png)

## Investigate a warning on the phone

The old totals left the operator to find the problem. On **Home**, open
**Kitchen pendants** under **Needs attention** to compare the reported and
requested light states. **Back patio** opens the camera and **Backyard**
opens the uncertain count. During a mapping pass, **View pass** returns
to the recording controls from any other tab.

| Before | After |
| --- | --- |
| ![The home screen lists totals](interfaces/mobile-before.png) | ![Three warnings link to the affected devices and section](interfaces/mobile-after.png) |

These are Flutter widget renders at 390 × 844 logical pixels with a pixel
ratio of two. See [Mobile](mobile.md) for pairing and capture instructions.

## Review a property in the terminal

Open `lumen` in an interactive terminal and choose a home. Press `F` to
isolate issues, then use Page Up and Page Down to move through long lists.
The 100 × 24 example has a degraded camera, an uncertain count, and a
fixture that is off despite an on request. Press `T` for local tools.

| Before | After |
| --- | --- |
| ![The operator must compare individual status lines](interfaces/terminal-before.png) | ![Each group puts problems first and pairs actual and desired states](interfaces/terminal-after.png) |

The terminal images show the dashboard's ANSI output rendered in xterm.js.
No device commands were sent for these examples.
