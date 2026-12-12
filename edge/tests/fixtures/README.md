# Adapter regression fixtures

`rtmo_project_owned_person.png` and its losslessly Brotli-compressed 640×640 PPM rendering
were generated specifically for this repository. They depict one fictional
person and contain no imported photo, real-person identity, or customer data.
The expected JSON was recorded with the exact hash-pinned RTMO-s artifact in
`models/manifest.json`; release CI downloads that reviewed artifact, verifies
both archive and model hashes, and exercises the golden.

Recorded ONVIF, RTSP, and Home Assistant fixtures in this directory contain
only synthetic protocol messages and reserved documentation addresses. They
contain no device credentials, private URLs, or customer telemetry.

The Home Assistant recordings cover authentication rejection, malformed
messages, reconnect, unavailable entities, service failures, and an external
state change. The ONVIF and RTSP recordings cover discovery, authentication
failure, and malformed stream diagnostics. All tokens and passwords in these
files are deliberately synthetic and valid nowhere.
