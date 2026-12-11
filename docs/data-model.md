# Kangaroo data model

## Authority

Every `.kangaroo` bundle is self-contained:

- `manifest.json` owns document identity and metadata.
- `document.json` owns the Tiptap document structure.
- `text.md` is the Markdown projection of that document.
- `attachments/` owns attachment bytes.

The workspace SQLite database is a local, rebuildable index. Deleting it must not
remove document content, metadata, todo state, or attachments.

## Table layout

Table nodes store `attrs.layoutMode` (`auto` or `fixed`). Cell `attrs.colwidth`
arrays store integer pixel widths (minimum 60 px), repeated consistently in each
row. In `auto` mode the widths act as proportions and adapt to the available
document width; null widths mean equal columns. In `fixed` mode their sum is the
table width. Rows always grow with their content.

Preview and HTML export use this layout from the same document snapshot as the
Markdown projection. Plain Markdown does not encode column widths or layout mode.

## Text colors

Inline text color and highlight marks are stored in document.json as validated
six-digit hex colors. Highlights use a translucent background so text remains
legible across themes. The Markdown projection uses HTML spans and mark tags, so
compatible Markdown readers, the preview and HTML export retain both formats.
Todo index rows store text segments as a rebuildable projection, including color
and highlight; the document remains the source of truth.

## Calendar tasks

Task nodes hold calendar schedule metadata and a diary ownership flag in
`document.json`; neither is included in the Markdown projection. All-day start
and end dates are inclusive local calendar dates. Timed tasks use local dates
and wall-clock times. The workspace todo index is a rebuildable projection of
the schedule, never its only copy. Removing a schedule retains the task and its
diary ownership flag.

A calendar-created task lives in the diary for its start date. A changed start
date moves the whole task node, including children, into the target diary. The
destination is committed before the source is removed; a failure can leave two
copies, but must not discard the only copy. Existing tasks from ordinary notes
remain in their source document when scheduled.

## Commit order

All document mutations use this order:

1. Capture one immutable editor snapshot.
2. Atomically replace `document.json`.
3. Atomically replace `text.md` generated from the same snapshot.
4. Atomically replace `manifest.json` last as the commit marker.
5. Update SQLite in one index transaction.

An SQLite failure may delay search or aggregate todo updates, but it must not turn
a successful bundle commit into a failed document save.

## Identity

`manifest.json.documentId` is stable across rename and move operations. Paths are
locations, not identities. An application-created copy receives a new document ID.

## Index lifecycle

Workspace indexes live under Electron's `userData/workspace-indexes` directory and
are not synchronized with the workspace. A legacy `.kangaroo-todos.sqlite` file is
copied once for migration so older `document_content` rows can be restored into
their bundles.

When an index is confirmed corrupt, it is renamed with a `.corrupt-<timestamp>`
suffix before a fresh index is created. Temporary lock or busy errors do not delete
or quarantine the database.

## Compatibility and recovery

Reads prefer `document.json`. The legacy SQLite `document_content` value is only a
fallback; after a successful fallback read, Kangaroo writes the JSON, Markdown, and
format-v2 manifest back into the bundle.

Opening an external TextBundle creates a separate Kangaroo bundle without changing
the source. Resources, including nested and unreferenced files, are copied and
verified before publication. Markdown and rich-document references are rewritten
to `attachments/` and `attachments/images/`. A linked folder retains its original
contents; images within it are also copied to the standard image directory.
Import provenance in the manifest identifies the source and its content hash for
repeat opens and change detection. Imported unreferenced attachments are protected
from automatic cleanup, while explicit cleanup can still remove them.

Existing Kangaroo bundles can contain legacy `assets/` and root `images/`
directories. Ordinary saves retain those directories; Save As copies their
contents. They can contain PDFs and other non-image attachments.

`manifest.json` stores the committed revision and SHA-256 hashes of `document.json`
and `text.md`. A document hash mismatch is treated as an interrupted commit and is
repaired from the authoritative JSON. A Markdown-only mismatch is treated as an
external edit and requires an explicit import-or-keep decision.

## Required invariants

1. Removing every workspace index leaves all user-authored data intact.
2. A bundle copied to another computer opens without its original workspace index.
3. Moving a workspace can require reindexing but cannot change document contents.
4. SQLite is never updated before the corresponding bundle commit.
5. Rename preserves `documentId`; copy creates a new one.
