# Model registry

The default test backend is synthetic and requires no model download. Production
ONNX files are deliberately not stored in Git and are never downloaded
implicitly.

Before enabling an external model:

1. review the code and weight licenses;
2. export the exact artifact to ONNX;
3. calculate its SHA-256;
4. replace the manifest placeholder with that hash;
5. place the file in this directory;
6. run the model-specific fixture suite.

Depth Anything V2 **Small** is the permissive depth candidate. Do not substitute
the non-commercial larger variants. SegFormer is excluded because its official
release is non-commercial. The inference boundary is `IInferenceBackend`, so a
different licensed model does not change the deterministic core.
