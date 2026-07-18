# Light Engine static guide

This directory is a self-contained, backend-free walkthrough for the Light
Engine spatial twin. It is part of the root Git repository.

```powershell
npm test
npm run dev
```

`npm run build` copies the reviewed static sources into `dist/`. The build uses
only Node.js built-ins and makes no network requests. The `.openai` project
identity is retained for provenance, but this guide is intentionally delivered
and tested locally.

The v0.5 walkthrough covers the traditional editor menu, Blender-inspired
Object Explorer, hidden objects and nested collections, FPS placement, six
primitive shapes, detected-person visibility, partial zone-volume sampling,
and constrained snap movement.
