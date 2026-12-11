# Kangaroo search architecture

## Scope and source data

Search does not change the data authority defined in `data-model.md`. Bundle files
remain authoritative; SQLite stores only derived, rebuildable search entries.

Each bundle is split into independently ranked entries:

- document title;
- headings;
- tasks;
- attachment labels and paths;
- body text blocks.

The active document is searched directly from the live Tiptap JSON and then merged
with workspace results. Its older SQLite rows are removed from that result set, so
unsaved edits take precedence without writing transient state to the database.

## Normalized forms

Each entry stores the original display text plus derived forms:

- Unicode NFKC, lowercase normalized text;
- tone-free full pinyin;
- pinyin initials;
- short terms made from characters, character bigrams, pinyin syllables, and
  initial bigrams.

These forms are cache data. They can be deleted and regenerated from bundle files.

## SQLite layout

`search_entries` owns one row per searchable field. Two FTS5 tables are maintained
by insert, update, and delete triggers:

- `search_trigram` retrieves substring and approximate candidates for queries with
  at least three characters;
- `search_short` retrieves one- and two-character Chinese queries and short pinyin
  initial queries.

FTS only produces a bounded candidate set. The shared JavaScript matcher verifies
and reranks every candidate before it reaches the UI. If FTS querying fails, the
worker falls back to a bounded `LIKE` candidate query; if the worker is unavailable,
the renderer falls back to its existing in-process workspace index.

## Matching and ranking

The matcher supports:

1. exact, prefix, and substring matches against the original normalized text;
2. tone-free full-pinyin and pinyin-substring matches;
3. pinyin initials and ordered-initial subsequences;
4. mixed token queries such as `项目 jihua`;
5. bounded Damerau-Levenshtein tolerance for titles, headings, tasks, and
   attachment names.

Typo tolerance is deliberately disabled for general body text to avoid noisy
results and expensive comparisons across long paragraphs. Exact pinyin and pinyin
initial matching still work for body blocks.

Original-text matches rank above pinyin matches. Field weights are title, heading,
task, attachment, then body. The final ordering also uses update time and line
number as stable tie breakers.

## Updating and rebuilding

Bundle saves commit files first and then request reindexing. Reindexing replaces all
search rows for that bundle in the same SQLite transaction as the todo and document
cache rows. Rename/move updates the indexed path while preserving `documentId`;
copying creates a new identity through the bundle data-model rules.

`searchSchemaVersion` invalidates derived search rows when the schema changes. The
next reconciliation rebuilds them from the bundle files. No search index migration
is allowed to mutate document content.
