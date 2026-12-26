# LumenSight interface tour

These images compare the interface at `4a80d65` with the initial 0.9.0
redesign at the same window size. They show the history of the guide,
editor and phone layouts, including the former Flutter phone prototype
and the earlier Home controls menu. The steps below use the current
[Studio workspace](../README.md#try-a-room-without-hardware), native editor
and [React Native app](mobile.md). Cedar House is a simulated property.

## Choose a setup path

In Studio choose **Application → Operator guide**. In the native editor,
open **Workspace** and choose **Open operator guide**. Pick a hardware-free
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

Choose **Model editor** in Studio or open **LumenSight Editor** directly.
Use **File → New Default Home** for the furnished demo or **New Empty
Layout** for a blank project. The demo opens with the near walls and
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

On **Home → Needs attention**, select a warning to inspect the affected
item in **Lights**, **Cameras** or **People**. In the sample below,
**Kitchen pendants** has conflicting reported and requested states,
**Back patio** has a degraded camera and **Backyard** has an uncertain
count. Choose **Show flagged only** to review other warnings. During
capture, choose **Return to Map** to reach the recording controls.

| Before | After |
| --- | --- |
| ![The home screen lists totals](interfaces/mobile-before.png) | ![Three warnings link to the affected devices and section](interfaces/mobile-after.png) |

The historical phone images show 390 × 844 logical pixels at twice the
display scale. See [Mobile](mobile.md) for current pairing and capture
instructions. Use **Settings → Saved mapping passes** to review interrupted
or finished passes on this phone.

## Review a property in the editor

In the native editor, open **Workspace** and sign in. Select a property
and open **Live status**. Read the applied mode and connection together.
The historical screenshot below shows Cedar House with an online controller.
In **Shadow**, the system calculates decisions with physical automation off.

![Cedar House in Shadow with a degraded camera, uncertain occupancy and a light mismatch](interfaces/home-live-status.png)

Choose **Issues only** to isolate the three highlighted rows. Select a
row to inspect its latest readings and the actions your role allows.

| Reading | What to check |
| --- | --- |
| Back patio | The feed is degraded and calibration is pending. Check the camera before relying on its counts. |
| Backyard | One person is estimated with uncertain confidence. Check the area before clearing a count. |
| Kitchen pendants | The fixture reports **off** while the decision is **on**. Check the mode and last observation before changing an override. |

Choose **Show all** to see every row. If the readings are stale, use
**Refresh** and check the received time before acting. **Save status JSON**
stores a snapshot that includes private property and occupancy data.

Use **Controller** to bind an edge, connect Home Assistant or pair a
phone. The [setup guide](running-locally.md) walks through a first installation.
