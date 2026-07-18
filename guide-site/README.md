# LumenSight Operator Guide

A visual, responsive walkthrough for the LumenSight C++ simulator. The site
explains how to build the project, run scenarios, understand the architecture,
write synthetic events, and connect physical adapters later.

## Local development

```powershell
npm install
npm run dev
```

Open `http://localhost:3000`.

## Validate

```powershell
npm test
```

The test command builds the site and verifies its rendered content, metadata,
responsive safeguards, accessibility hooks, and removal of starter content.

## Main files

- `app/page.tsx` — guide content and small copy/tab interactions
- `app/globals.css` — complete responsive visual system
- `app/layout.tsx` — fonts and site metadata
- `public/og.png` — social preview card
- `tests/rendered-html.test.mjs` — rendered-site checks
