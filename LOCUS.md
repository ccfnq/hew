# Hew for Locus (Collins fork)

This is Collins Constructions' fork of [Hew](https://github.com/hew3d/hew)
(AGPL-3.0). It is public so the source of the build Collins serves is
available to its users, and so the changes can be offered upstream.

## What the fork changes

The fork keeps upstream's web shell and adds, behind the build flag
`VITE_HEW_LOCUS=1`:

- a Help menu notice: "Source for this build: github.com/ccfnq/hew";
- a Locus file host (`app/src/io/locusFileHost.ts`): model documents live in
  Locus job folders, so Open, Save, Save As and Revert to Saved read and
  write there, with sign-in at the host. Save on a `.skp` writes `<name>.hew`
  beside it. A Save someone else's save overtook is never written: it opens
  theirs or saves a copy. Exports, Import Image, bug reports and Shop Mode
  use the browser's own files;
- the Locus picker (`app/src/locus/LocusPickerDialog.tsx`), where Open
  chooses a model file and Save As a folder and name;
- Locus links (`app/src/locus/bootEntry.ts`): `#open=<node>` opens that
  model, `#new=<folder>/<node>` starts one whose first Save goes there. Web
  recents and crash recovery keep a document bound to its Locus file. The
  service worker never answers `/locus/` or `/__auth/`;
- the shared Collins Library (`app/src/io/locusLibraryStore.ts`): the
  Library panel lists, reads and writes Locus's Library folder. A write
  someone else's overtook is refused, naming who saved it.
- the embed bridge (`app/src/locus/embedBridge.ts`): framed by a Locus page
  at `VITE_HEW_EMBED_ORIGIN`, the editor runs the Hew API envelopes that page
  posts on the open document, on the person's own undo history, and saves
  through its own Save when asked. It tells the page which Locus file is
  open and whether it is unsaved.

A build without the flag is upstream's web app.

## Build

    just build-locus

Builds `shells/web` with `VITE_HEW_LOCUS=1 HEW_WEB_SOURCES=off
VITE_HEW_CATALOG_URL=` and packs `dist/hew-web-<tag>.tar.gz` in the layout of
upstream's `hew-web` tarball: the web root, plus `deploy/`.

## Releases

`just release-locus <tag>` builds and publishes a GitHub release on
`ccfnq/hew` with the tarball. Tags look like `v1.5.0-locus.1`; the notes list
the fork's commits since the upstream tag.

## Upstream

`main` is upstream's release tag plus the fork's commits. To move to a new
upstream release, run `just sync-upstream <tag>` and push with
`git push --force-with-lease origin main`.

The seams (file host, Library source, boot entries) are proposed upstream in
[hew3d/hew#170](https://github.com/hew3d/hew/issues/170), so the fork can
shrink to configuration. A large `.skp` the fork cannot open is
[hew3d/hew#171](https://github.com/hew3d/hew/issues/171).

Commits carry a DCO sign-off (`git commit -s`), as upstream requires.
