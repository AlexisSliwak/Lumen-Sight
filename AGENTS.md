# LumenSight contributor contract

- All markdown documents must be up-to-date.
- Keep `lumen_core` deterministic: no wall-clock reads, sleeps, network calls,
  camera APIs, or device APIs.
- Treat scenario tests as executable product requirements. Add or update a
  `.sim` case for every behavior change.
- Keep input filtering before camera fusion. Never let a mirror ghost participate
  in confidence election.
- Carving may affect only `dynamic=true` obstacles and must remain frame-local.
- A visibility update at an off deadline cancels the off transition.
- Do not add OpenCV, OpenVDB, Embree, gRPC, or Home Assistant dependencies to the
  portable core. Put physical integrations in adapters.
- Keep `guide-site/` as part of this root repository; do not initialize a nested
  Git repository inside it. Update this site to reflect the current version and its features.
- When the operator guide changes, run `pnpm test` from `guide-site/`.
- Before handing off a core change, run `./scripts/verify.ps1`.
