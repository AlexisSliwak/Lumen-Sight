# LumenSight interface tour

These pairs compare the previous interface (`4a80d65`) with the initial
0.9.0 redesign. The guide and editor use their default views. The phone
uses a simulated snapshot of Cedar House. Setup and account controls have
since moved into the apps. Each comparison keeps the window size fixed.

## Choose a setup path

Choose **Home controls → Settings → Operator guide**. Pick a hardware-free
test, local desktop, standalone editor or full property.
Check off a step, reload, and use the saved progress to continue. Press
`/` to find a chapter or step. Use **Guide settings → Export progress** to
carry all four checklists to another browser or port.

| Before | After |
| --- | --- |
| ![The headline overlaps the diagram](interfaces/guide-before.png) | ![Setup options and an illustrated sample home](interfaces/guide-after.png) |

At 390 × 844, the old headline ran off the screen. The new guide keeps
**Start setup**, **Explore editor**, search, and navigation within reach.

| Before | After |
| --- | --- |
| ![The headline and controls extend past the right edge](interfaces/guide-phone-before.png) | ![Both primary actions fit at 390 pixels](interfaces/guide-phone-after.png) |

## Test how movement changes the lights

Launch **LumenSight Editor**. The demo opens with the near walls and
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

## Review a property in the editor

Open **Home controls** and sign in. Select a property and open **Live
status**. Read the mode and connection together. In this Cedar House
example the edge is online and the readings are live. **Shadow** means
the system is calculating decisions with physical automation off.

![Cedar House in Shadow with a degraded camera, uncertain occupancy and a light mismatch](interfaces/home-live-status.png)

Choose **Issues only** to isolate the three highlighted rows. Select a
row to inspect its latest readings and the actions your role allows.

| Reading | What to check |
| --- | --- |
| Back patio | The feed is degraded and calibration is pending. Check the camera before relying on its counts. |
| Backyard | One person is estimated with uncertain confidence. Check the area before clearing a count. |
| Kitchen pendants | The fixture reports **off** while the decision is **on**. Check the mode and last observation before changing an override. |

**Back to live status** restores the filter. Choose **Show all** to see
every row. If the header says **Last known**, use **Refresh** and check
the received time before acting. **Save status JSON** stores a snapshot
that includes private property and occupancy data.

Use **Property edge** to bind an edge, connect Home Assistant or pair a
phone. **Back to editor** returns to the layout.
The [setup guide](running-locally.md) walks through a first installation.
