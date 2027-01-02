# LumenSight

LumenSight turns lights on when a clear line from a person’s eyes reaches a
mapped zone, and turns them off after the configured delay. A Linux controller
runs the lighting loop at the property, even when the internet is down. You
choose the Home Assistant lights, confirm which zones they serve and decide
when to let automation take over.

![LumenSight showing the sightline from the sofa to a desk zone](docs/images/studio.png)

## Try a room without hardware

Check [GitHub Releases](https://github.com/AlexisSliwak/Lumen-Sight/releases)
for **LumenSight Desktop** for your operating system and CPU. If available,
[verify the package](docs/releases.md#install-and-verify), install it and
open **LumenSight**. Studio includes the model editor and offline guide.
**Editor only** is for standalone spatial editing. If your platform has no
suitable package, use the source instructions below.

To build from source, use Bash in a graphical session with Git, Node 24,
pnpm 11.5.1, CMake 3.22+ and a C++20 compiler. On macOS, use Xcode 26 or
later. For a Linux build on Windows, use WSL with Linux tools. From the
repository root run

```bash
bash scripts/activate.sh
```

The first build restores pinned graphics dependencies and builds the native
editor, Electron workspace and offline guide. On Linux, allow a sandboxed
Chromium session and unlock your Secret Service keyring for sign-in.
[Running locally](docs/running-locally.md) covers prerequisites and recovery.

In the workspace, select **Raise partition** and watch the desk light lose its
sightline. In **Light study**, choose **Pin to compare**, drag the observer
and switch between **Just clear** and **Just blocked**. Compare how far you
would have to move, change eye height or adjust the counter to change the
view. **Restore pin** brings back your starting point. From a clear
sightline, choose **Block desk · 1s**
and **Compare timing**. Compare clearing the view at the deadline with
clearing it half a second late. These experiments stay in the study window.
For a [walk through the model](docs/interfaces.md#test-how-movement-changes-the-lights),
open **Model editor → File → New Default Home**, choose **Add sample walk**
and press **Play**. Every managed property starts empty.

## Set up a property

1. In **Services**, start the private Docker stack or connect an existing
   Railway environment. For another self-hosted coordinator, set its URL under
   **Account → Change server**. Phones and remote controllers need trusted HTTPS.
2. Create an Owner account, save the recovery codes offline and verify your
   authenticator. Create an empty property and generate a one-time edge code.
   If you own several households, use **Properties → Choose household**,
   check the household ID and select **Create property here**.
3. In **Controller**, choose **Set up this computer** on a compatible Docker
   host. Supply the pinned RTMO-S model and a trusted TLS key pair. To use a
   separate Linux controller, pair it and select **Bind local edge** instead.
4. Connect Home Assistant and select individual fixtures in **Lights**.
   Map the space with a [phone](docs/mobile.md) or open the model editor.
   Use the phone map as a reference. Draw missing walls and leave openings
   around windows. In **Explicit Lights**, choose **Bind this light** for
   the selected entity. [Map the zones and publish](docs/running-locally.md#8-map-and-author)
   through the bound controller.
5. Bind ONVIF or RTSP sources under **Cameras** and calibrate them with
   surveyed floor and raised points. Confirm fixture assignments and enable
   management. A fixture in Auto responds to any of its active zones.
6. Select **Request Shadow** and wait for the controller to confirm the mode.
   Review the plan, rays and readiness checks without operating hardware.
   Select a named camera or light under **Automation** to investigate a
   blocker. After a repair, choose **Check again**.
   An Owner can **Activate** when the checks pass. Compare requested mode with
   applied mode, and desired light state with device feedback. **Pause locally**
   reaches the bound controller during a coordinator outage. After restarting
   Studio, choose **Review local pause** for a previously verified Owner
   binding. **Local Shadow** shows a confirmed pause until sync resumes.

Use `Ctrl+K` or `⌘K` to find tools and properties. Use `Ctrl+F` or `⌘F` to
filter the current list. Inside a property, search by name or ID and narrow
the results to lights, zones, cameras or sections. Exact identifiers appear
first. **Live status →
Issues only** highlights camera feed and calibration problems, uncertain
occupancy, disconnected lights, missing readings and differences between
reported and desired light state. The connection indicator shows when you
are seeing the last known state. Pin readings and choose **Pinned only** to
keep watching them as issues resolve. On the phone, use **Pin to Home**.
Pins clear when you leave the property.

In **Overview**, use **Zone activity** to find active or missing readings.
Open **Assigned zones** on a light or **Lights in this zone**
on a zone to trace the connection in either direction. **Overrides**
shows which fixtures are outside Auto. Owners and Managers can review
them together and choose **Resume all**. On the phone, open **Home → Zone
activity** to see which zones are holding lights on and inspect each linked
fixture. The [interface tour](docs/interfaces.md) covers these controls,
editor shortcuts and saved steps in the offline guide.

On first launch, choose **Enable checks** to check GitHub for
[Stable or Nightly updates](docs/releases.md) at launch and daily while open.
Studio and the phone show **View update** when a release is available.
Choose **No thanks** to keep checks manual. Stable is the default.
Open **Application** to read **What’s new**, check manually or allow
automatic downloads separately. Choose **Later** to keep a verified download
for another session.

**Using Studio 0.9.0 or 0.9.1?** Save your work, close Studio and the editor,
then [install the verified Desktop download](docs/releases.md#update-from-the-app).
**Update and Restart** in those builds can roll back a working update.
On Windows, update 0.9.0 before reopening a managed property. Update a
separately installed editor too.

In newer builds, save your work, close the editor and choose **Update and
Restart** in Studio. Approve the system prompt if asked. The same shortcut
opens the new version, including after a channel switch. Check the running
version under **Application** when Studio reopens.
Use **Compare with defaults** to restore one preference at a time.

Sign in directly on the private Docker stack. **Use browser** works with a
matching trusted approval address. Under **Account → Account details**, you
can review sessions, export personal data or [manage household access](docs/running-locally.md#share-or-withdraw-household-access).
Start with **Invite member** for a Viewer or Manager. **Invite Owner** grants
full control when accepted. When retiring a phone, also review **Controller
→ Paired phones** in each property. Revoke every active grant matching the
device fingerprint shown in **Map → Local pairing** on the phone.

In the model editor, use **File → Recover draft** to open a local copy after
an interruption. **Save As** keeps a separate copy if another window changed
the saved project. For a managed property use **Export Local Draft**. See
[Deployment](docs/deployment.md) for model checksums, networking, permissions,
upgrades and backups.

## How lighting decisions work

**Reachable** tests unobstructed paths from estimated eye height into a
volume. **In view** also checks a measured viewing direction. This estimate
uses head landmarks and cannot tell exactly where a pupil is pointing.
Author obstructions and validate the scene in Shadow before activation.

Cameras reject mirror ghosts, occluded and late observations before fusion.
A confirmed portal crossing can keep a blind section occupied. Indoor counts
persist through uncertainty until an exit or operator correction. Outdoor
inference requires opt-in and expires after ten minutes by default. Fresh
visibility at the off deadline cancels the transition. A manual override
lasts until you resume Auto by default. You can choose 15 minutes, 1 hour,
4 hours or a return when every assigned room is confirmed empty. Wall
switches keep the manual default unless you [opt in for a fixture](docs/running-locally.md#light-overrides).

Fixed-camera video stays at the property by default. An Owner can opt an
individual camera into encrypted, memory-only cloud inference. The phone
camera runs during mapping passes. Projects contain no credentials or frames.

## Verify changes

Use the [local runbook](docs/running-locally.md) to prepare Docker, the
graphics toolchain, Java 17, Android SDK and the verified model. Then run

```bash
bash scripts/verify.sh
pnpm run test:e2e:rollout
```

The Bash gate covers native scenarios, desktop and service tests,
the guide’s runnable examples, Compose validation, React Native account
integration, Android and the unsigned iOS build on macOS.
The isolated rollout exercises pairing, lighting, recovery and resynchronization.
Native CI runners also exercise rendering and platform packaging.

Read [Architecture](docs/architecture.md) for the runtime and storage model,
[Protocol](docs/protocol.md) for revisions and recovery and
[Scenarios](docs/scenario-reference.md) for executable requirements.
[Release operations](docs/releases.md) describes stable and nightly builds.
The [change rules](AGENTS.md) and [local audit workflow](.agents/skills/audit-codebase/SKILL.md)
cover review, testing and evidence.
