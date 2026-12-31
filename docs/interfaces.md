# LumenSight interface tour

These images compare the interface at `4a80d65` with the initial 0.9.0
redesign at the same window size. They show the history of the guide,
editor and phone layouts, including the former Flutter phone prototype
and the earlier Home controls menu. The steps below use the current
[Studio workspace](../README.md#try-a-room-without-hardware), native editor
and [React Native app](mobile.md). Cedar House is a simulated property.

## Choose a setup path

When it can verify access, Studio reopens the last property. Choose
**Properties** to switch. To zoom, hold `Ctrl` or `⌘` and press `+` or `-`.
Use `0` with the same modifier to reset. On a captured list, **Refresh**
loads newer property events while keeping the filter.

In Studio choose **Application → Operator guide**. In the native editor,
open **Workspace** and choose **Open operator guide**. Pick a hardware-free
test, local desktop, standalone editor or full property.
**Resume setup** opens the first unchecked step of a checklist in progress.
**Last viewed** returns to the step you were reading, even if you skipped
ahead. **Troubleshoot this step** opens related problems. Follow the return
link to resume the same step without changing its check mark. Press `/` to
search. Choose **Save step** or save a topic, editor
view or simulation under **Saved**. **Guide settings → Export progress**
includes saved links and all four checklists. In **Simulation**, **Download
.sim** saves the short example. Use its **Run the example** command from the
repository root. **Run the full scenario** runs the longer repository test.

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

Try **Low eye** and open **Ways to clear the view**. Compare the closest
change to the observer’s position, eye height or counter height. Try one
change and use **Undo** to restore the previous experiment, including any
remaining hold time. From a clear view, **Ways to block the view** explores
the opposite change.

With the desk visible, start **Block desk · 1s** or **Stop frames · 6s**.
Choose **Compare timing** to inspect the current hold. Compare **Wait to
deadline**, **Clear at deadline** and **Clear 0.5s late**. Visibility at the
deadline cancels the shutoff. Returning late can send an off request followed
by an on request, even when the final state looks the same. Check **New
requests** alongside the desired and reported states. To recover before
the deadline, lower the counter or resume frames. Stopped frames stay
stopped until you restore them.

Undo and Redo restore up to 32 study edits, including the simulated
clock and event log. **Reset** keeps the pin. **Restore pin** returns to the
pinned experiment. Closing the window clears it.

Choose **Model editor** in Studio or open **LumenSight Editor** directly.
Use **File → New Default Home** for the furnished demo or **New Empty
Layout** for a blank project. The demo opens with the near walls and
ceiling out of the way. Pick a label in the viewport or search for an object
in **Object Explorer**. Turn **Cutaway** off to see the full shell. The
1440 × 900 comparison uses the portable renderer and a fresh workspace.
Existing users can choose **View → Reset Workspace** to try the new layout.

In **Object Explorer**, press `Ctrl+F` or `⌘F` and combine words from a
name, type and ID. Enter selects the first result. A row marked **[shared ID]**
is read-only because an object and a surface use the same identifier.
In Object mode, select
one visible, unlocked shape and choose **Object → Duplicate** (`Ctrl+J`
or `⌘J`). Set the copy count and the X, Y and Z offsets between copies.
Check the orange preview before adding up to 32 copies in one undoable
edit. Use **Object → Isolate Selection** (`Shift+H`) to hide other objects
while working. Undo restores the previous hidden set. `Alt+H` shows
everything, including objects hidden before isolation.
Isolate and Show All preserve edits to the current person's keyframe fields.
Apply those edits before undoing, redoing or switching paths, which reload
the saved values.

| Before | After |
| --- | --- |
| ![A closed shell blocks the view into the demo](interfaces/editor-before.png) | ![The cutaway shows the sensor, person and light zone](interfaces/editor-after.png) |

In the untouched demo, choose **Add sample walk**, then **Play**. Select
**Path** and drag the playhead to 12 seconds. The light is off because the
person has looked away long enough. Scrub back to 2 seconds to see the
pending shutoff. Undo removes the walk. These changes stay in the local
demo unless you save it.

To step through the walk, focus the viewport and press comma or period.
In Path mode, click a numbered keyframe label to jump to its time.
World position is the point at the person's feet during playback. Edit
the time, position and gaze together, then choose **Apply keyframe** or
**Revert**. To add a pose between two keys, pause at the desired time and
choose **Insert at playhead**. The new pose starts on the existing path.
If the insertion would change the gaze during a turn, try nearer its
midpoint. Choose **Frame path** to see the whole route.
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
Auto. Owners and Managers can review the property with **Resume all**.
Choose **Force duration** for a single action or **Wall switch** for
future external changes. [Light overrides](running-locally.md#light-overrides)
explains the release conditions. Open a light to compare each assigned zone with the requested and
reported states. **Home → Zone activity** lists zones even if they have no
assigned fixture. Filter to active zones to see **On** and **Pending off**.
Open a zone and choose a linked fixture, then return to the filtered results.
A missing zone reading stays unknown.

Choose **Pin to Home** on a light, camera, section or zone to keep up to
six readings together. If a reading disappears, its pin shows an identifier
and can still be removed. Use **Home → Count edits** to return to section
corrections you started before changing tabs.

| Before | After |
| --- | --- |
| ![The home screen lists totals](interfaces/mobile-before.png) | ![Three warnings link to the affected devices and section](interfaces/mobile-after.png) |

The historical phone images show 390 × 844 logical pixels at twice the
display scale. See [Mobile](mobile.md) for current pairing and capture
instructions. Use **Settings → Saved mapping passes** to review interrupted
or finished passes on this phone. Check **Last upload attempt** for each
finished pass. Choose **Retry this pass** to resume one upload from its
acknowledged frames. If the frames arrived but the completion receipt is
missing, choose **Check final result**. In a draft review, switch between
top, front and side views to check the shape of the scan. During capture,
the phone shows progress. Review the map after the pass. An applied grid
guides placement in the editor. Use **Add → Shape → Wall** to define live
blockers.

## Review a property in the editor

In the standalone editor, open **Workspace** and sign in. Select a property
and open **Live status**. Read the applied mode and connection together.
The historical screenshot below shows Cedar House with an online controller.
In **Shadow**, the system calculates decisions with physical automation off.

The bound model has no Workspace menu. Return to the originating Studio
window for **Overview → Automation**. In the original standalone **Workspace
→ Overview**, Owners and Managers can choose **Check readiness**.
The coordinator lists the checks for that world and configuration. Open a
listed device or section to inspect it. Use model IDs to find records in the
editor. Choose **Check again** after repairs. An Owner still needs to review
the property and confirm **Activate automation**.

In the bound editor, expand a record under **Inspector → Managed Home Schema
→ Explicit Lights**. Select **Selected property light** and match both
the Home Assistant entity and property fixture ID before choosing **Bind
this light**. Under **Light Zones**, review **Fixture mappings**, confirm
the affected records and publish. This leaves physical enrollment and
management under your control. To remove an old device, follow
[Retire a selected light](running-locally.md#retire-a-selected-light).

In **Lights → Assign zones**, filter by name or ID with `Ctrl+F` or `⌘F`.
Select or clear the matches without changing hidden assignments. **Selected
only** and the hidden count help check the full selection. Review changes
before confirming, or reset the draft to the original assignments.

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

In **Cameras**, check the last reported issue and suggested next step.
In **Occupancy**, an Owner or Manager can choose **Correct count** for
a confirmed blind section with portal inference. Check the section ID
and the last reading, enter a whole number from 0 to 10,000 and confirm.
Choose **Refresh occupancy** to check both the correction result and the
latest count. A rejected correction leaves the count under controller
control. Review the current value before submitting another change.

Use **Controller** to bind an edge, connect Home Assistant or pair a
phone. For pairing, bind an HTTPS address trusted and reachable by both
devices. The [setup guide](running-locally.md) walks through a first installation.
