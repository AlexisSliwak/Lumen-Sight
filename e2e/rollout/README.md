# Rollout end-to-end test

This is the deterministic release-level integration test for the managed-home
stack. Run it from the repository root:

```text
pnpm run test:e2e:rollout
```

The command builds a separate Compose project. It does not use the development
or production Compose volumes. The project contains the real control-plane
image plus PostgreSQL, Redis, MinIO, bucket initialization, and a purpose-built
simulated property adapter. No model weights, cameras, Home Assistant instance,
or physical lights are required.

The three phases verify:

1. registration with Owner TOTP, creation and isolation of two homes, a single
   active edge claim, explicit selection of one edge-attested Home Assistant
   light, camera binding and calibration, owner cloud-inference consent, and a
   content-addressed world round trip through MinIO;
2. a portal crossing followed by blind-section occupancy, zone demand, and
   actual/desired light telemetry over the binary edge protocol;
3. identical home-scoped state through the production CLI control-plane client
   and two independent binary-protobuf consumers representing mobile and the
   editor;
4. a stopped control plane, encrypted offline edge outbox creation, a fresh
   simulated-edge process, PostgreSQL/S3 state recovery, exact outbox
   acknowledgement, lease recovery, and WebSocket sequence resumption; and
5. owner opt-in cloud-inference authorization, cross-home denial, and an
   explicit degraded camera marker when fallback is unavailable.

The runner deliberately does not synthesize camera frames or inference output.
The simulated camera publishes only an anonymous portal-crossing event and
runtime state. It never includes a source URL, credential, token, or raw frame.
Lights exist only after the signed fixture picker selection.

Pairing material, access tokens, the edge private key, and the offline outbox
are AES-256-GCM encrypted in `e2e/rollout/.runtime/`. That directory is ignored
and removed after every run. Test credentials are never placed in a command
argument or printed. Set `LUMEN_E2E_KEEP_STACK=1` only while debugging; remove
the Compose project and `.runtime` directory immediately afterward.
