import {cp, mkdir, rm} from 'node:fs/promises';

const root = new URL('../', import.meta.url);
const target = new URL('dist/server/migrations/', root);
// This directory is wholly generated. Merging would retain migrations from a
// different checkout and execute SQL that is no longer part of this build.
await rm(target, {recursive: true, force: true});
await mkdir(target, {recursive: true});
await cp(new URL('server/migrations/', root), target, {recursive: true});
