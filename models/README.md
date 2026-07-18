# Model registry

The default test backend is synthetic and requires no model download. Production
ONNX files are deliberately not stored in Git and are never downloaded
implicitly.

## Current person-detection status

No production person or pose detector is installed or declared in the current
manifest. `SyntheticInferenceBackend` is a deterministic metadata fixture: it
does not open the RGB path or run a model, and its result is not yet connected
to `SpatialEngine`. The editor's detected-person objects are authored
simulation geometry, not detections from camera pixels.

A production person pipeline must add a reviewed detector/pose manifest entry
and fixture suite, then define decoded image format and orientation, any
letterbox/resize reversal, calibrated RGB-depth alignment, head-keypoint
selection, metric back-projection, camera-to-world position/gaze transforms,
confidence mapping, output bounds, and timestamp synchronization. Model output
must become a validated world-space observation before it reaches the existing
filter-then-fuse oracle.

Before enabling an external model:

1. review the code and weight licenses;
2. export the exact artifact to ONNX;
3. calculate its SHA-256;
4. replace the manifest placeholder with that hash;
5. place the file in this directory;
6. add and run the model-specific fixture suite.

Depth Anything V2 **Small** is the permissive depth candidate. Do not substitute
the non-commercial larger variants. SegFormer is excluded because its official
release is non-commercial. The inference boundary is `IInferenceBackend`, so a
different licensed model does not change the deterministic core.
