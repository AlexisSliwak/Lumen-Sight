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

In Studio, open **Light study**. Pick a scene, choose **Pin to compare**
and drag the observer in Plan or Section. You can also change **From left
wall**, **Eye height** and **Counter** in 5 cm steps. In Section, compare
the dashed pinned ray with the current ray. **Just clear** and **Just
blocked** find the two counter settings on either side of the sightline.

With an off delay pending, compare **Wait to deadline** with **Clear at
deadline**. Restored visibility at the exact deadline cancels the pending
shutoff. Undo and Redo restore up to 32 study edits, including the simulated
clock and event log. **Reset** keeps the pin. **Restore pin** returns to the
pinned experiment. Closing the window clears it.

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

To step through the walk, focus the viewport and press comma or period.
Use `F` to frame the selected object, `Home` to fit the layout and
`Alt+Left` to return to your previous view.

![Six path markers and the light off at 12 seconds](interfaces/editor-walk.png)

## Investigate a warning on the phone

On **Home → Needs attention**, select a warning to inspect the affected
item in **Lights**, **Cameras** or **People**. In the sample below,
**Kitchen pendants** has conflicting reported and requested states,
**Back patio** has a degraded camera and **Backyard** has an uncertain
count. Choose **Show flagged only** to review other warnings. During
capture, choose **Return to Map** to reach the recording controls.

To find a healthy device too, search **Home** by name, ID, Home Assistant
entity or assigned zone. Choose **Light overrides** to see fixtures outside
Auto. Open a light to compare each assigned zone with the requested and
reported states. A missing zone reading stays unknown.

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

In **Workspace → Overview**, Owners and Managers can choose **Check readiness**.
The coordinator lists the checks for that world and configuration. Open a
listed device or section to inspect it. Use model IDs to find records in the
editor. Choose **Check again** after repairs. An Owner still needs to review
the property and confirm **Activate automation**.

![Cedar House in Shadow with a degraded camera, uncertain occupancy and a light mismatch](interfaces/home-live-status.png)

Choose **Issues only** to isolate the three highlighted rows. Select a
row to inspect its latest readings and the actions your role allows.

| Reading | What to check |
| --- | --- |
| Back patio | The feed is degraded and calibration is pending. Check the camera before relying on its counts. |
| Backyard | One person is estimated with uncertain confidence. Check the area before clearing a count. |
| Kitchen pendants | The fixture reports **off** while the decision is **on**. Check the mode and last observation before changing an override. |

In Live status or a Workspace list of at least five rows, press `Ctrl+F` or
`⌘F` to combine words from names, IDs, readings and warnings. The Live status
filter survives a refresh or a visit to a matching record in the same
property. Escape clears the search. Filtering leaves issue totals and
exports complete.

Clear the search and choose **Show all** to see every row. If the readings are stale, use
**Refresh** and check the received time before acting. **Save status JSON**
stores a snapshot that includes private property and occupancy data.

Use **Controller** to bind an edge, connect Home Assistant or pair a
phone. The [setup guide](running-locally.md) walks through a first installation.
