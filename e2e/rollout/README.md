# Rollout end-to-end test

This is the deterministic release-level integration test for the managed-home
stack. Run it from the repository root:

```text
pnpm run test:e2e:rollout
```

The command builds a separate Compose project. It does not use the development
or production Compose volumes. The project contains the real control-plane
image plus PostgreSQL, Redis, Silo, bucket initialization, and a purpose-built
simulated property adapter. No model weights, cameras, Home Assistant instance,
or physical lights are required.

The three phases exercise five behaviors.

1. registration with Owner TOTP, creation and isolation of two homes, a single
   active edge claim, explicit selection of one edge-attested Home Assistant
   light, camera binding and calibration, owner cloud-inference consent, and a
   content-addressed world round trip through Silo.
2. a portal crossing followed by blind-section occupancy, zone demand, and
   actual/desired light telemetry over the binary edge protocol.
3. identical home-scoped state through the production CLI control-plane client
   and two independent binary-protobuf consumers representing mobile and the
   editor.
4. a stopped control plane, encrypted offline edge outbox creation, a fresh
   simulated-edge process, PostgreSQL/S3 state recovery, exact outbox
   acknowledgement, lease recovery, and WebSocket sequence resumption.
5. owner opt-in cloud-inference authorization, cross-home denial, and an
   explicit degraded camera marker when fallback is unavailable.

The runner deliberately does not synthesize camera frames or inference output.
The simulated camera publishes only an anonymous portal-crossing event and
runtime state. It never includes a source URL, credential, token, or raw frame.
Lights exist only after the signed fixture picker selection.

Pairing material, access tokens, the edge private key, and the offline outbox
are AES-256-GCM encrypted in `e2e/rollout/.runtime/project-<name>/`. The default
Compose project name is `lumensight-rollout-e2e`. Set `COMPOSE_PROJECT_NAME`
to a distinct rollout-only name for each concurrent run. Runs sharing a name
also share a Docker stack, volumes, and state directory. Each project's state
directory is ignored and removed after a successful teardown. Test credentials are never placed in a command
argument or printed. Set `LUMEN_E2E_KEEP_STACK=1` only while debugging; remove
the Compose project and its corresponding state directory afterward.

Interrupting the command stops its active Docker command and prevents later
rollout phases from starting. Once this run owns its runtime directory, cleanup runs
after the current command exits;
interrupted runs exit unsuccessfully without printing the success message.
`LUMEN_E2E_KEEP_STACK=1` also preserves the debug stack on interruption.
Protocol listeners are attached before the WebSocket handshake completes, so
an immediate ready frame is retained. Connection and close deadlines are
disposed when their operation completes; failed connections are terminated.

If Docker is unavailable or the initial Compose teardown fails, the runner
leaves the previous runtime directory in place. If final teardown fails,
the command exits unsuccessfully and preserves the state key and encrypted
files for cleanup after Docker is available again.
