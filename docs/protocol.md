# Protocol v1

`protocol/lumen.proto` is the network contract. `include/lumen/protocol.hpp`
mirrors the messages for builds that do not install Protobuf or gRPC.

The v1 contract includes:

- calibrated RGB/depth `FramePacket` values;
- world-space `PersonObservation` values;
- revision-bound `WorldPatch` proposals;
- coarse `PreviewChunk` geometry;
- transport-neutral visibility and light-command C++ packets.

The local simulated worker and a future remote worker must produce equivalent
message semantics. Transport does not get to change patch thresholds, spatial
coordinates, confidence meaning, or revision rules.

`PersonObservation` is currently a transport contract only. The built-in
inference fake does not read pixels, and no executable adapter converts its
result into a core `Observation`. Before that bridge is implemented, the
protocol must also declare image orientation/rectification, RGB-depth
alignment and scale, camera pose conventions, confidence mapping, and
multi-camera timestamp policy; `metric_depth` alone is not enough to
back-project a detected pixel safely.

Programmable person paths and timeline transport are local world/editor
features in project schema v2. They do not add or change protobuf messages,
service methods, packet versions, reconstruction semantics, or physical-adapter
wire behavior in protocol v1. Animated poses enter the existing deterministic
observation pipeline after local path sampling.

## Production transport requirements

- TLS for all non-loopback traffic.
- Cryptographically random, short-lived, device-bound pairing credentials.
- Explicit capture/job summary before upload.
- Bounded messages and validated paths/URIs.
- Backpressure and resumable frame acknowledgment.
- Stale base revisions rejected before patch evaluation.
- Preview chunks treated as disposable and non-authoritative.
- No model or service credential in a world project or trace.

The current `PairingAuthority` is a deterministic development fake used by
tests. It must not be exposed to an untrusted network.
