const { parentPort, workerData } = require('worker_threads');
const fs = require('fs');
const path = require('path');
const {
    buildFtsTrigrams,
    buildSearchForms,
    buildSearchSnippet,
    matchSearchText,
    parseSearchQuery
} = require('./search-core');
const { getColoredTextSegments, sanitizeTextSegments, parseTextSegments } = require('./text-color');
const { parseCalendarSchedule } = require('./calendar-model');
const { completionTimestamp } = require('./todo-date-filter');

let BetterSqlite3 = null;
try {
    BetterSqlite3 = require('better-sqlite3');
} catch {
    BetterSqlite3 = null;
}

const DEFAULT_BUNDLE_EXTENSION = '.kangaroo';
const LEGACY_BUNDLE_EXTENSIONS = ['.textbundle'];
const DEFAULT_BUNDLE_MARKDOWN_FILE = 'text.md';
const LEGACY_BUNDLE_MARKDOWN_FILE = 'text.markdown';
const PRIVATE_BUNDLE_MANIFEST_FILE = 'manifest.json';
const PRIVATE_BUNDLE_DOCUMENT_FILE = 'document.json';
const APP_TRASH_DIR_NAME = '回收站';
const WORKSPACE_TODO_DATABASE_FILE = '.kangaroo-todos.sqlite';
const TODO_COMPLETION_TIMESTAMP_REGEX = /\s*@\+(\d{4}-\d{2}-\d{2}(?: \d{2}:\d{2})?)\s*$/;
const SEARCH_SCHEMA_VERSION = 1;

let db = null;
let dbRoot = '';
let workerVersion = 0;

function stripKnownBundleExtension(value) {
    let name = String(value || '').trim();
    for (const extension of [DEFAULT_BUNDLE_EXTENSION, ...LEGACY_BUNDLE_EXTENSIONS]) {
        if (name.toLowerCase().endsWith(extension)) {
            name = name.slice(0, -extension.length);
            break;
        }
    }
    return name;
}

function stripTodoCompletionTimestamp(text) {
    return String(text || '').replace(TODO_COMPLETION_TIMESTAMP_REGEX, '').trimEnd();
}

function normalizeText(text) {
    return String(text || '').replace(/\s+/g, ' ').trim();
}

function isSupportedBundleName(name) {
    const normalized = String(name || '').toLowerCase();
    return normalized.endsWith(DEFAULT_BUNDLE_EXTENSION)
        || LEGACY_BUNDLE_EXTENSIONS.some((extension) => normalized.endsWith(extension));
}

function isSameOrNestedPath(candidatePath, parentPath) {
    if (!candidatePath || !parentPath) return false;
    const candidate = path.resolve(candidatePath);
    const parent = path.resolve(parentPath);
    return candidate === parent || candidate.startsWith(`${parent}${path.sep}`);
}

function getTrashRootPath(rootPath) {
    return rootPath ? path.join(path.resolve(rootPath), APP_TRASH_DIR_NAME) : '';
}

function isInsideWorkspaceTrash(candidatePath, rootPath) {
    if (!candidatePath || !rootPath) return false;
    return isSameOrNestedPath(candidatePath, getTrashRootPath(rootPath));
}

function getWorkspaceTodoDatabasePath(rootPath) {
    const configuredPath = String(workerData?.databasePath || '').trim();
    return configuredPath || (rootPath ? path.join(path.resolve(rootPath), WORKSPACE_TODO_DATABASE_FILE) : '');
}

function getBundleDocumentJsonPath(bundlePath) {
    return bundlePath ? path.join(bundlePath, PRIVATE_BUNDLE_DOCUMENT_FILE) : '';
}

function getBundleManifestPath(bundlePath) {
    return bundlePath ? path.join(bundlePath, PRIVATE_BUNDLE_MANIFEST_FILE) : '';
}

function resolveBundleMarkdownFilePath(bundlePath) {
    if (!bundlePath) return '';
    for (const fileName of [DEFAULT_BUNDLE_MARKDOWN_FILE, LEGACY_BUNDLE_MARKDOWN_FILE]) {
        const candidate = path.join(bundlePath, fileName);
        if (fs.existsSync(candidate)) {
            return candidate;
        }
    }
    return '';
}

function isValidTextBundlePath(bundlePath) {
    if (!bundlePath) return false;
    try {
        return fs.statSync(bundlePath).isDirectory()
            && (Boolean(resolveBundleMarkdownFilePath(bundlePath)) || fs.existsSync(getBundleDocumentJsonPath(bundlePath)));
    } catch {
        return false;
    }
}

function getFileStatSignature(filePath) {
    if (!filePath) return 'missing';
    try {
        const stat = fs.statSync(filePath);
        return [
            stat.isDirectory() ? 'd' : 'f',
            Number.isFinite(stat.size) ? stat.size : 0,
            Number.isFinite(stat.mtimeMs) ? Math.round(stat.mtimeMs) : 0
        ].join(':');
    } catch {
        return 'missing';
    }
}

function getBundleContentSignature(bundlePath) {
    const normalized = bundlePath ? path.resolve(bundlePath) : '';
    return [
        normalized,
        getFileStatSignature(resolveBundleMarkdownFilePath(normalized)),
        getFileStatSignature(getBundleDocumentJsonPath(normalized))
    ].join('|');
}

function readJsonFileIfExists(filePath) {
    if (!filePath || !fs.existsSync(filePath)) return null;
    try {
        return JSON.parse(fs.readFileSync(filePath, 'utf-8'));
    } catch {
        return null;
    }
}

function getDocumentJsonTextContent(node) {
    if (!node || typeof node !== 'object') return '';
    if (node.type === 'text') return String(node.text || '');
    if (!Array.isArray(node.content)) return '';
    return node.content.map((child) => getDocumentJsonTextContent(child)).join('');
}

function findFirstTextblockJsonNode(node) {
    if (!node || typeof node !== 'object' || !Array.isArray(node.content)) return null;
    return node.content.find((child) => child && typeof child === 'object' && typeof child.type === 'string' && getDocumentJsonTextContent(child).trim()) || null;
}

function getTodoItemsFromDocumentJson(documentJson) {
    const todos = [];
    const root = documentJson && typeof documentJson === 'object' ? documentJson : null;
    if (!root) return todos;

    let kindIndex = 0;
    const walk = (node) => {
        if (!node || typeof node !== 'object') return;
        if (node.type === 'taskItem') {
            const textNode = findFirstTextblockJsonNode(node) || node;
            const text = stripTodoCompletionTimestamp(String(getDocumentJsonTextContent(textNode)).trim());
            todos.push({
                lineNumber: kindIndex + 1,
                checked: Boolean(node.attrs?.checked),
                completedAt: node.attrs?.checked ? completionTimestamp(node.attrs?.completedAt, getDocumentJsonTextContent(textNode)) : null,
                text,
                textSegments: getColoredTextSegments(textNode, text),
                kindIndex,
                stableId: String(node.attrs?.id || '').trim() || null,
                calendar: parseCalendarSchedule(node.attrs?.calendar),
                isStructured: true
            });
            kindIndex += 1;
        }
        if (Array.isArray(node.content)) {
            for (const child of node.content) {
                walk(child);
            }
        }
    };
    walk(root);
    return todos;
}

function buildMarkdownIndexFields(markdown) {
    const headings = [];
    const bodyParts = [];
    const lines = String(markdown || '').split('\n');
    for (let index = 0; index < lines.length; index++) {
        const line = lines[index];
        const lineNumber = index + 1;
        const headingMatch = line.match(/^\s{0,3}(#{1,6})\s+(.+)$/);
        if (headingMatch) {
            headings.push({
                text: normalizeText(headingMatch[2]),
                lineNumber,
                kindIndex: headings.length
            });
        }
        const normalizedLine = normalizeText(line);
        if (normalizedLine) {
            bodyParts.push(normalizedLine);
        }
    }
    return { headings, todos: [], attachments: [], bodyText: bodyParts.join(' ') };
}

function buildDocumentJsonIndexFields(documentJson) {
    const todos = getTodoItemsFromDocumentJson(documentJson);
    const bodyText = normalizeText(getDocumentJsonTextContent(documentJson));
    return { headings: [], todos, attachments: [], bodyText };
}

function buildMarkdownSearchEntries(markdown) {
    const entries = [];
    const counters = { heading: 0, task: 0, attachment: 0, body: 0 };
    const lines = String(markdown || '').split('\n');
    for (let index = 0; index < lines.length; index++) {
        const rawLine = String(lines[index] || '').trim();
        if (!rawLine) continue;
        const lineNumber = index + 1;
        const headingMatch = rawLine.match(/^#{1,6}\s+(.+)$/);
        const taskMatch = rawLine.match(/^(?:[-+*]|\d+\.)\s+\[[ xX]\]\s+(.+)$/);
        const isAttachment = /attachments\//i.test(rawLine);
        const kind = headingMatch ? 'heading' : (taskMatch ? 'task' : (isAttachment ? 'attachment' : 'body'));
        const text = normalizeText(headingMatch?.[1] || taskMatch?.[1] || rawLine);
        if (!text) continue;
        entries.push({
            kind,
            kindIndex: counters[kind]++,
            lineNumber,
            sourceText: text,
            meta: isAttachment ? rawLine : ''
        });
    }
    return entries;
}

function buildDocumentJsonSearchEntries(documentJson) {
    const entries = [];
    const counters = { heading: 0, task: 0, attachment: 0, body: 0 };
    const textBlockTypes = new Set(['paragraph', 'codeBlock', 'blockquote', 'tableCell', 'tableHeader']);

    const addMarkedAttachment = (node) => {
        if (typeof node?.text !== 'string' || !Array.isArray(node.marks)) return;
        const mark = node.marks.find((entry) => /attachments\//i.test(String(entry?.attrs?.href || '')));
        if (!mark) return;
        const href = String(mark.attrs?.href || '').trim();
        const label = String(node.text || path.basename(href) || '').trim();
        const text = normalizeText(`${label} ${href}`);
        if (!text) return;
        entries.push({
            kind: 'attachment',
            kindIndex: counters.attachment++,
            lineNumber: Math.max(1, counters.body),
            sourceText: text,
            meta: href
        });
    };

    const walk = (node) => {
        if (!node || typeof node !== 'object') return;
        const type = String(node.type || '');
        if (type === 'heading') {
            const text = normalizeText(getDocumentJsonTextContent(node));
            if (text) entries.push({ kind: 'heading', kindIndex: counters.heading++, lineNumber: counters.heading, sourceText: text, meta: '' });
            return;
        }
        if (type === 'taskItem') {
            const textNode = findFirstTextblockJsonNode(node) || node;
            const text = stripTodoCompletionTimestamp(normalizeText(getDocumentJsonTextContent(textNode)));
            if (text) entries.push({ kind: 'task', kindIndex: counters.task++, lineNumber: counters.task, sourceText: text, meta: '' });
            return;
        }
        if (type === 'kangarooAttachment' || type === 'kangarooVideo' || type === 'kangarooPdf' || type === 'image') {
            const href = String(node.attrs?.href || node.attrs?.src || '').trim();
            const label = String(node.attrs?.label || node.attrs?.alt || path.basename(href) || '').trim();
            const text = normalizeText(`${label} ${href}`);
            if (text) entries.push({ kind: 'attachment', kindIndex: counters.attachment++, lineNumber: counters.attachment, sourceText: text, meta: href });
            return;
        }
        if (textBlockTypes.has(type)) {
            const text = normalizeText(getDocumentJsonTextContent(node));
            if (text) entries.push({ kind: 'body', kindIndex: counters.body++, lineNumber: counters.body, sourceText: text, meta: '' });
        }
        addMarkedAttachment(node);
        if (Array.isArray(node.content)) {
            for (const child of node.content) walk(child);
        }
    };
    walk(documentJson);
    return entries;
}

function createSearchEntries({ rootPath, bundlePath, manifest, documentJson, markdown, updatedAt }) {
    const normalizedRoot = path.resolve(rootPath);
    const normalizedBundle = path.resolve(bundlePath);
    const relativePath = path.relative(normalizedRoot, normalizedBundle).replace(/\\/g, '/');
    const documentId = String(manifest?.documentId || normalizedBundle);
    const revision = Number(manifest?.revision || 0);
    const title = normalizeText(manifest?.title) || getDocumentTitleFromBundlePath(normalizedBundle);
    const rawEntries = [
        { kind: 'title', kindIndex: 0, lineNumber: 1, sourceText: title, meta: relativePath },
        ...(documentJson ? buildDocumentJsonSearchEntries(documentJson) : buildMarkdownSearchEntries(markdown))
    ];
    return rawEntries.map((entry) => {
        const forms = buildSearchForms(entry.sourceText);
        return {
            rootPath: normalizedRoot,
            bundlePath: normalizedBundle,
            documentId,
            revision,
            kind: entry.kind,
            kindIndex: Number(entry.kindIndex || 0),
            lineNumber: Number(entry.lineNumber || 1),
            sourceText: entry.sourceText,
            normalizedText: forms.normalized,
            pinyinFull: forms.pinyinFull,
            pinyinInitials: forms.initials,
            shortTerms: forms.shortTerms,
            meta: entry.meta || relativePath,
            updatedAt
        };
    }).filter((entry) => entry.normalizedText);
}

function sanitizeCachedTodoItems(todos) {
    return Array.isArray(todos)
        ? todos.map((todo, index) => ({
            lineNumber: Number.isInteger(todo?.lineNumber) ? todo.lineNumber : index + 1,
            checked: Boolean(todo?.checked),
            completedAt: todo?.checked ? completionTimestamp(todo?.completedAt, todo?.text) : null,
            text: stripTodoCompletionTimestamp(String(todo?.text || '').trim()),
            textSegments: sanitizeTextSegments(todo?.textSegments, stripTodoCompletionTimestamp(String(todo?.text || '').trim())),
            kindIndex: Number.isInteger(todo?.kindIndex) ? todo.kindIndex : index,
            stableId: String(todo?.stableId || '').trim() || null,
            calendar: parseCalendarSchedule(todo?.calendar),
            isStructured: Boolean(todo?.isStructured)
        }))
        : [];
}

function getRelativeWorkspaceFolder(rootPath, bundlePath) {
    if (!rootPath || !bundlePath) return '';
    const relativeDir = path.relative(path.resolve(rootPath), path.dirname(path.resolve(bundlePath)));
    return !relativeDir || relativeDir === '.' ? '' : relativeDir.replace(/\\/g, '/');
}

function getDocumentTitleFromBundlePath(bundlePath) {
    return stripKnownBundleExtension(path.basename(String(bundlePath || ''))) || '未命名';
}

function getTodoItemId(rootPath, bundlePath, todo, index = 0) {
    const relativePath = path.relative(path.resolve(rootPath), path.resolve(bundlePath)).replace(/\\/g, '/');
    const stableId = String(todo?.stableId || '').trim();
    const kindIndex = Number.isInteger(todo?.kindIndex) ? todo.kindIndex : index;
    const lineNumber = Number.isInteger(todo?.lineNumber) ? todo.lineNumber : 0;
    return `${relativePath}::${stableId || `kind:${kindIndex}:line:${lineNumber}`}`;
}

function ensureSchema(database) {
    database.exec(`
        CREATE TABLE IF NOT EXISTS meta (
            key TEXT PRIMARY KEY,
            value TEXT
        );
        CREATE TABLE IF NOT EXISTS todo_items (
            id TEXT PRIMARY KEY,
            root_path TEXT NOT NULL,
            bundle_path TEXT NOT NULL,
            relative_path TEXT NOT NULL,
            document_title TEXT NOT NULL,
            relative_folder TEXT NOT NULL,
            checked INTEGER NOT NULL DEFAULT 0,
            text TEXT NOT NULL DEFAULT '',
            stable_id TEXT,
            kind_index INTEGER NOT NULL DEFAULT 0,
            line_number INTEGER NOT NULL DEFAULT 0,
            is_structured INTEGER NOT NULL DEFAULT 0,
            content_signature TEXT NOT NULL DEFAULT '',
            updated_at INTEGER NOT NULL DEFAULT 0
        );
        CREATE TABLE IF NOT EXISTS bundle_state (
            bundle_path TEXT PRIMARY KEY,
            relative_path TEXT NOT NULL,
            content_signature TEXT NOT NULL DEFAULT '',
            indexed_at INTEGER NOT NULL DEFAULT 0,
            exists_flag INTEGER NOT NULL DEFAULT 1
        );
        CREATE TABLE IF NOT EXISTS document_meta (
            bundle_path TEXT PRIMARY KEY,
            root_path TEXT NOT NULL DEFAULT '',
            relative_path TEXT NOT NULL DEFAULT '',
            document_title TEXT NOT NULL DEFAULT '',
            relative_folder TEXT NOT NULL DEFAULT '',
            document_id TEXT NOT NULL DEFAULT '',
            format TEXT NOT NULL DEFAULT 'kangaroo',
            format_version INTEGER NOT NULL DEFAULT 1,
            app_version TEXT NOT NULL DEFAULT '',
            created_at TEXT NOT NULL DEFAULT '',
            content_signature TEXT NOT NULL DEFAULT '',
            markdown_length INTEGER NOT NULL DEFAULT 0,
            body_length INTEGER NOT NULL DEFAULT 0,
            line_count INTEGER NOT NULL DEFAULT 0,
            heading_count INTEGER NOT NULL DEFAULT 0,
            todo_count INTEGER NOT NULL DEFAULT 0,
            attachment_count INTEGER NOT NULL DEFAULT 0,
            default_language TEXT NOT NULL DEFAULT 'markdown',
            root_block_id TEXT NOT NULL DEFAULT 'root',
            document_format TEXT NOT NULL DEFAULT 'tiptap-json',
            indexed_at INTEGER NOT NULL DEFAULT 0,
            updated_at INTEGER NOT NULL DEFAULT 0
        );
        CREATE TABLE IF NOT EXISTS document_content (
            bundle_path TEXT PRIMARY KEY,
            root_path TEXT NOT NULL DEFAULT '',
            relative_path TEXT NOT NULL DEFAULT '',
            document_json TEXT NOT NULL DEFAULT '',
            content_signature TEXT NOT NULL DEFAULT '',
            indexed_at INTEGER NOT NULL DEFAULT 0,
            updated_at INTEGER NOT NULL DEFAULT 0
        );
        CREATE TABLE IF NOT EXISTS document_index (
            bundle_path TEXT PRIMARY KEY,
            root_path TEXT NOT NULL DEFAULT '',
            relative_path TEXT NOT NULL DEFAULT '',
            title TEXT NOT NULL DEFAULT '',
            content_signature TEXT NOT NULL DEFAULT '',
            todo_signature TEXT NOT NULL DEFAULT '',
            search_text TEXT NOT NULL DEFAULT '',
            fields_json TEXT NOT NULL DEFAULT '{}',
            todos_json TEXT NOT NULL DEFAULT '[]',
            indexed_at INTEGER NOT NULL DEFAULT 0,
            updated_at INTEGER NOT NULL DEFAULT 0
        );
        CREATE INDEX IF NOT EXISTS idx_todo_items_bundle_path ON todo_items(bundle_path);
        CREATE INDEX IF NOT EXISTS idx_todo_items_relative_path ON todo_items(relative_path);
        CREATE INDEX IF NOT EXISTS idx_document_index_relative_path ON document_index(relative_path);
        CREATE TABLE IF NOT EXISTS search_entries (
            id INTEGER PRIMARY KEY,
            root_path TEXT NOT NULL,
            bundle_path TEXT NOT NULL,
            document_id TEXT NOT NULL,
            revision INTEGER NOT NULL DEFAULT 0,
            kind TEXT NOT NULL,
            kind_index INTEGER NOT NULL DEFAULT 0,
            line_number INTEGER NOT NULL DEFAULT 1,
            source_text TEXT NOT NULL,
            normalized_text TEXT NOT NULL,
            pinyin_full TEXT NOT NULL,
            pinyin_initials TEXT NOT NULL,
            short_terms TEXT NOT NULL,
            meta TEXT NOT NULL DEFAULT '',
            updated_at INTEGER NOT NULL DEFAULT 0
        );
        CREATE INDEX IF NOT EXISTS idx_search_entries_root ON search_entries(root_path);
        CREATE INDEX IF NOT EXISTS idx_search_entries_bundle ON search_entries(bundle_path);
        CREATE INDEX IF NOT EXISTS idx_search_entries_document ON search_entries(document_id);
        CREATE VIRTUAL TABLE IF NOT EXISTS search_trigram USING fts5(
            normalized_text,
            pinyin_full,
            pinyin_initials,
            meta,
            content='search_entries',
            content_rowid='id',
            tokenize='trigram'
        );
        CREATE VIRTUAL TABLE IF NOT EXISTS search_short USING fts5(
            short_terms,
            content='search_entries',
            content_rowid='id',
            tokenize='unicode61'
        );
        CREATE TRIGGER IF NOT EXISTS search_entries_ai AFTER INSERT ON search_entries BEGIN
            INSERT INTO search_trigram(rowid, normalized_text, pinyin_full, pinyin_initials, meta)
            VALUES (new.id, new.normalized_text, new.pinyin_full, new.pinyin_initials, new.meta);
            INSERT INTO search_short(rowid, short_terms) VALUES (new.id, new.short_terms);
        END;
        CREATE TRIGGER IF NOT EXISTS search_entries_ad AFTER DELETE ON search_entries BEGIN
            INSERT INTO search_trigram(search_trigram, rowid, normalized_text, pinyin_full, pinyin_initials, meta)
            VALUES ('delete', old.id, old.normalized_text, old.pinyin_full, old.pinyin_initials, old.meta);
            INSERT INTO search_short(search_short, rowid, short_terms)
            VALUES ('delete', old.id, old.short_terms);
        END;
        CREATE TRIGGER IF NOT EXISTS search_entries_au AFTER UPDATE ON search_entries BEGIN
            INSERT INTO search_trigram(search_trigram, rowid, normalized_text, pinyin_full, pinyin_initials, meta)
            VALUES ('delete', old.id, old.normalized_text, old.pinyin_full, old.pinyin_initials, old.meta);
            INSERT INTO search_short(search_short, rowid, short_terms)
            VALUES ('delete', old.id, old.short_terms);
            INSERT INTO search_trigram(rowid, normalized_text, pinyin_full, pinyin_initials, meta)
            VALUES (new.id, new.normalized_text, new.pinyin_full, new.pinyin_initials, new.meta);
            INSERT INTO search_short(rowid, short_terms) VALUES (new.id, new.short_terms);
        END;
    `);
    const addColumns = (tableName, columns) => {
        let existing = new Set();
        try {
            existing = new Set(database.prepare(`PRAGMA table_info(${tableName})`).all().map((row) => String(row.name || '')));
        } catch {
            existing = new Set();
        }
        for (const [name, ddl] of columns) {
            if (existing.has(name)) continue;
            try {
                database.exec(`ALTER TABLE ${tableName} ADD COLUMN ${ddl}`);
            } catch {
                // Existing workspaces can still be reconciled by the renderer fallback.
            }
        }
    };
    const needsColorMigration = !database.prepare('PRAGMA table_info(todo_items)').all().some(row => row.name === 'text_segments');
    const needsCalendarMigration = !database.prepare('PRAGMA table_info(todo_items)').all().some(row => row.name === 'calendar_json');
    const needsCompletionMigration = !database.prepare('PRAGMA table_info(todo_items)').all().some(row => row.name === 'completed_at');
    addColumns('todo_items', [
        ['root_path', "root_path TEXT NOT NULL DEFAULT ''"],
        ['bundle_path', "bundle_path TEXT NOT NULL DEFAULT ''"],
        ['relative_path', "relative_path TEXT NOT NULL DEFAULT ''"],
        ['document_title', "document_title TEXT NOT NULL DEFAULT ''"],
        ['relative_folder', "relative_folder TEXT NOT NULL DEFAULT ''"],
        ['checked', 'checked INTEGER NOT NULL DEFAULT 0'],
        ['text', "text TEXT NOT NULL DEFAULT ''"],
        ['text_segments', "text_segments TEXT NOT NULL DEFAULT '[]'"],
        ['stable_id', 'stable_id TEXT'],
        ['calendar_json', "calendar_json TEXT NOT NULL DEFAULT ''"],
        ['completed_at', "completed_at TEXT NOT NULL DEFAULT ''"],
        ['kind_index', 'kind_index INTEGER NOT NULL DEFAULT 0'],
        ['line_number', 'line_number INTEGER NOT NULL DEFAULT 0'],
        ['is_structured', 'is_structured INTEGER NOT NULL DEFAULT 0'],
        ['content_signature', "content_signature TEXT NOT NULL DEFAULT ''"],
        ['updated_at', 'updated_at INTEGER NOT NULL DEFAULT 0']
    ]);
    if (needsColorMigration || needsCalendarMigration || needsCompletionMigration) database.prepare("UPDATE bundle_state SET content_signature = ''").run();
    addColumns('bundle_state', [
        ['relative_path', "relative_path TEXT NOT NULL DEFAULT ''"],
        ['content_signature', "content_signature TEXT NOT NULL DEFAULT ''"],
        ['indexed_at', 'indexed_at INTEGER NOT NULL DEFAULT 0'],
        ['exists_flag', 'exists_flag INTEGER NOT NULL DEFAULT 1']
    ]);
    addColumns('document_meta', [
        ['root_path', "root_path TEXT NOT NULL DEFAULT ''"],
        ['relative_path', "relative_path TEXT NOT NULL DEFAULT ''"],
        ['document_title', "document_title TEXT NOT NULL DEFAULT ''"],
        ['relative_folder', "relative_folder TEXT NOT NULL DEFAULT ''"],
        ['document_id', "document_id TEXT NOT NULL DEFAULT ''"],
        ['format', "format TEXT NOT NULL DEFAULT 'kangaroo'"],
        ['format_version', 'format_version INTEGER NOT NULL DEFAULT 1'],
        ['app_version', "app_version TEXT NOT NULL DEFAULT ''"],
        ['created_at', "created_at TEXT NOT NULL DEFAULT ''"],
        ['content_signature', "content_signature TEXT NOT NULL DEFAULT ''"],
        ['markdown_length', 'markdown_length INTEGER NOT NULL DEFAULT 0'],
        ['body_length', 'body_length INTEGER NOT NULL DEFAULT 0'],
        ['line_count', 'line_count INTEGER NOT NULL DEFAULT 0'],
        ['heading_count', 'heading_count INTEGER NOT NULL DEFAULT 0'],
        ['todo_count', 'todo_count INTEGER NOT NULL DEFAULT 0'],
        ['attachment_count', 'attachment_count INTEGER NOT NULL DEFAULT 0'],
        ['default_language', "default_language TEXT NOT NULL DEFAULT 'markdown'"],
        ['root_block_id', "root_block_id TEXT NOT NULL DEFAULT 'root'"],
        ['document_format', "document_format TEXT NOT NULL DEFAULT 'tiptap-json'"],
        ['indexed_at', 'indexed_at INTEGER NOT NULL DEFAULT 0'],
        ['updated_at', 'updated_at INTEGER NOT NULL DEFAULT 0']
    ]);
    addColumns('document_content', [
        ['root_path', "root_path TEXT NOT NULL DEFAULT ''"],
        ['relative_path', "relative_path TEXT NOT NULL DEFAULT ''"],
        ['document_json', "document_json TEXT NOT NULL DEFAULT ''"],
        ['content_signature', "content_signature TEXT NOT NULL DEFAULT ''"],
        ['indexed_at', 'indexed_at INTEGER NOT NULL DEFAULT 0'],
        ['updated_at', 'updated_at INTEGER NOT NULL DEFAULT 0']
    ]);
    addColumns('document_index', [
        ['root_path', "root_path TEXT NOT NULL DEFAULT ''"],
        ['relative_path', "relative_path TEXT NOT NULL DEFAULT ''"],
        ['title', "title TEXT NOT NULL DEFAULT ''"],
        ['content_signature', "content_signature TEXT NOT NULL DEFAULT ''"],
        ['todo_signature', "todo_signature TEXT NOT NULL DEFAULT ''"],
        ['search_text', "search_text TEXT NOT NULL DEFAULT ''"],
        ['fields_json', "fields_json TEXT NOT NULL DEFAULT '{}'"],
        ['todos_json', "todos_json TEXT NOT NULL DEFAULT '[]'"],
        ['indexed_at', 'indexed_at INTEGER NOT NULL DEFAULT 0'],
        ['updated_at', 'updated_at INTEGER NOT NULL DEFAULT 0']
    ]);

    const currentSearchSchemaVersion = Number(
        database.prepare('SELECT value FROM meta WHERE key = ?').get('searchSchemaVersion')?.value || 0
    );
    if (currentSearchSchemaVersion !== SEARCH_SCHEMA_VERSION) {
        database.transaction(() => {
            database.prepare('DELETE FROM search_entries').run();
            database.prepare("INSERT INTO search_trigram(search_trigram) VALUES ('rebuild')").run();
            database.prepare("INSERT INTO search_short(search_short) VALUES ('rebuild')").run();
            database.prepare("UPDATE bundle_state SET content_signature = ''").run();
            database.prepare('INSERT OR REPLACE INTO meta(key, value) VALUES (?, ?)').run('searchSchemaVersion', String(SEARCH_SCHEMA_VERSION));
        })();
    }
}

function openDatabase(rootPath) {
    if (!BetterSqlite3) {
        throw new Error('better-sqlite3 is unavailable in workspace todo worker');
    }
    const normalizedRoot = path.resolve(rootPath);
    if (db && dbRoot === normalizedRoot) {
        return db;
    }
    closeDatabase();
    const databasePath = getWorkspaceTodoDatabasePath(normalizedRoot);
    fs.mkdirSync(path.dirname(databasePath), { recursive: true });
    db = new BetterSqlite3(databasePath);
    dbRoot = normalizedRoot;
    db.pragma('journal_mode = WAL');
    db.pragma('synchronous = NORMAL');
    db.pragma('busy_timeout = 5000');
    ensureSchema(db);
    return db;
}

function closeDatabase() {
    if (db) {
        try {
            db.close();
        } catch {
            // ignore close failures
        }
    }
    db = null;
    dbRoot = '';
}

function readDocumentContentFromDatabase(database, bundlePath) {
    try {
        const row = database.prepare('SELECT document_json FROM document_content WHERE bundle_path = ?').get(path.resolve(bundlePath));
        const text = String(row?.document_json || '');
        return text ? JSON.parse(text) : null;
    } catch {
        return null;
    }
}

function readBundleSource(rootPath, bundlePath, database) {
    const normalizedBundlePath = path.resolve(bundlePath);
    const manifest = readJsonFileIfExists(getBundleManifestPath(normalizedBundlePath));
    const documentJson = readJsonFileIfExists(getBundleDocumentJsonPath(normalizedBundlePath))
        || readDocumentContentFromDatabase(database, normalizedBundlePath);
    const markdownPath = resolveBundleMarkdownFilePath(normalizedBundlePath);
    const markdown = markdownPath && fs.existsSync(markdownPath)
        ? fs.readFileSync(markdownPath, 'utf-8')
        : '';
    return { manifest, documentJson, markdown };
}

function replaceBundleRows(rootPath, bundlePath, fields, signature, documentJson = null, markdown = '', manifest = null) {
    const database = openDatabase(rootPath);
    const normalizedRoot = path.resolve(rootPath);
    const normalizedBundlePath = path.resolve(bundlePath);
    const relativePath = path.relative(normalizedRoot, normalizedBundlePath).replace(/\\/g, '/');
    const relativeFolder = getRelativeWorkspaceFolder(normalizedRoot, normalizedBundlePath);
    const documentTitle = normalizeText(manifest?.title) || getDocumentTitleFromBundlePath(normalizedBundlePath);
    const updatedAt = Date.now();
    const todos = sanitizeCachedTodoItems(fields.todos);
    const searchText = [
        documentTitle,
        fields.headings.map((entry) => entry.text).join(' '),
        todos.map((entry) => entry.text).join(' '),
        fields.bodyText
    ].map(normalizeText).filter(Boolean).join(' ').toLowerCase();
    const documentJsonText = documentJson ? JSON.stringify(documentJson) : '';
    const searchEntries = createSearchEntries({
        rootPath: normalizedRoot,
        bundlePath: normalizedBundlePath,
        manifest,
        documentJson,
        markdown,
        updatedAt
    });

    const transaction = database.transaction(() => {
        database.prepare('DELETE FROM search_entries WHERE bundle_path = ?').run(normalizedBundlePath);
        const insertSearchEntry = database.prepare(`
            INSERT INTO search_entries (
                root_path, bundle_path, document_id, revision, kind, kind_index,
                line_number, source_text, normalized_text, pinyin_full,
                pinyin_initials, short_terms, meta, updated_at
            ) VALUES (
                @rootPath, @bundlePath, @documentId, @revision, @kind, @kindIndex,
                @lineNumber, @sourceText, @normalizedText, @pinyinFull,
                @pinyinInitials, @shortTerms, @meta, @updatedAt
            )
        `);
        for (const entry of searchEntries) insertSearchEntry.run(entry);
        database.prepare('DELETE FROM todo_items WHERE bundle_path = ?').run(normalizedBundlePath);
        const insertTodo = database.prepare(`
            INSERT INTO todo_items (
                id, root_path, bundle_path, relative_path, document_title, relative_folder,
                checked, text, text_segments, stable_id, calendar_json, completed_at, kind_index, line_number, is_structured,
                content_signature, updated_at
            ) VALUES (
                @id, @rootPath, @bundlePath, @relativePath, @documentTitle, @relativeFolder,
                @checked, @text, @textSegments, @stableId, @calendarJson, @completedAt, @kindIndex, @lineNumber, @isStructured,
                @contentSignature, @updatedAt
            )
        `);
        todos.forEach((todo, index) => {
            insertTodo.run({
                id: getTodoItemId(normalizedRoot, normalizedBundlePath, todo, index),
                rootPath: normalizedRoot,
                bundlePath: normalizedBundlePath,
                relativePath,
                documentTitle,
                relativeFolder,
                checked: todo.checked ? 1 : 0,
                text: todo.text,
                textSegments: JSON.stringify(todo.textSegments || []),
                stableId: todo.stableId || null,
                calendarJson: todo.calendar ? JSON.stringify(todo.calendar) : '',
                completedAt: todo.completedAt || '',
                kindIndex: Number.isInteger(todo.kindIndex) ? todo.kindIndex : index,
                lineNumber: Number.isInteger(todo.lineNumber) ? todo.lineNumber : index + 1,
                isStructured: todo.isStructured ? 1 : 0,
                contentSignature: signature,
                updatedAt
            });
        });
        database.prepare(`
            INSERT INTO bundle_state(bundle_path, relative_path, content_signature, indexed_at, exists_flag)
            VALUES (?, ?, ?, ?, 1)
            ON CONFLICT(bundle_path) DO UPDATE SET
                relative_path = excluded.relative_path,
                content_signature = excluded.content_signature,
                indexed_at = excluded.indexed_at,
                exists_flag = 1
        `).run(normalizedBundlePath, relativePath, signature, updatedAt);
        database.prepare(`
            INSERT INTO document_meta (
                bundle_path, root_path, relative_path, document_title, relative_folder,
                document_id, format, format_version, app_version, created_at,
                content_signature, markdown_length, body_length, line_count, heading_count,
                todo_count, attachment_count, default_language, root_block_id, document_format,
                indexed_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(bundle_path) DO UPDATE SET
                root_path = excluded.root_path,
                relative_path = excluded.relative_path,
                document_title = excluded.document_title,
                relative_folder = excluded.relative_folder,
                document_id = excluded.document_id,
                format = excluded.format,
                format_version = excluded.format_version,
                app_version = excluded.app_version,
                created_at = excluded.created_at,
                content_signature = excluded.content_signature,
                markdown_length = excluded.markdown_length,
                body_length = excluded.body_length,
                line_count = excluded.line_count,
                heading_count = excluded.heading_count,
                todo_count = excluded.todo_count,
                attachment_count = excluded.attachment_count,
                default_language = excluded.default_language,
                root_block_id = excluded.root_block_id,
                document_format = excluded.document_format,
                indexed_at = excluded.indexed_at,
                updated_at = excluded.updated_at
        `).run(
            normalizedBundlePath,
            normalizedRoot,
            relativePath,
            documentTitle,
            relativeFolder,
            String(manifest?.documentId || ''),
            String(manifest?.format || 'kangaroo'),
            Number(manifest?.formatVersion || 1),
            String(manifest?.appVersion || ''),
            String(manifest?.createdAt || ''),
            signature,
            String(markdown || '').length,
            String(fields.bodyText || '').length,
            markdown ? String(markdown).split('\n').length : 0,
            fields.headings.length,
            todos.length,
            fields.attachments.length,
            String(manifest?.defaultLanguage || 'markdown'),
            String(manifest?.rootBlockId || 'root'),
            String(manifest?.documentFormat || 'tiptap-json'),
            updatedAt,
            updatedAt
        );
        if (documentJsonText) {
            database.prepare(`
                INSERT INTO document_content(bundle_path, root_path, relative_path, document_json, content_signature, indexed_at, updated_at)
                VALUES (?, ?, ?, ?, ?, ?, ?)
                ON CONFLICT(bundle_path) DO UPDATE SET
                    root_path = excluded.root_path,
                    relative_path = excluded.relative_path,
                    document_json = excluded.document_json,
                    content_signature = excluded.content_signature,
                    indexed_at = excluded.indexed_at,
                    updated_at = excluded.updated_at
            `).run(normalizedBundlePath, normalizedRoot, relativePath, documentJsonText, signature, updatedAt, updatedAt);
        }
        database.prepare(`
            INSERT INTO document_index (
                bundle_path, root_path, relative_path, title, content_signature, todo_signature,
                search_text, fields_json, todos_json, indexed_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(bundle_path) DO UPDATE SET
                root_path = excluded.root_path,
                relative_path = excluded.relative_path,
                title = excluded.title,
                content_signature = excluded.content_signature,
                todo_signature = excluded.todo_signature,
                search_text = excluded.search_text,
                fields_json = excluded.fields_json,
                todos_json = excluded.todos_json,
                indexed_at = excluded.indexed_at,
                updated_at = excluded.updated_at
        `).run(
            normalizedBundlePath,
            normalizedRoot,
            relativePath,
            documentTitle,
            signature,
            signature,
            searchText,
            JSON.stringify({ title: documentTitle, ...fields, todos }),
            JSON.stringify(todos),
            updatedAt,
            updatedAt
        );
    });
    transaction();
}

function removePathRows(rootPath, targetPath) {
    const database = openDatabase(rootPath);
    const normalizedTarget = path.resolve(targetPath);
    const nestedPrefix = `${normalizedTarget}${path.sep}%`;
    const transaction = database.transaction(() => {
        database.prepare('DELETE FROM search_entries WHERE bundle_path = ? OR bundle_path LIKE ?').run(normalizedTarget, nestedPrefix);
        database.prepare('DELETE FROM todo_items WHERE bundle_path = ? OR bundle_path LIKE ?').run(normalizedTarget, nestedPrefix);
        database.prepare('DELETE FROM bundle_state WHERE bundle_path = ? OR bundle_path LIKE ?').run(normalizedTarget, nestedPrefix);
        database.prepare('DELETE FROM document_meta WHERE bundle_path = ? OR bundle_path LIKE ?').run(normalizedTarget, nestedPrefix);
        database.prepare('DELETE FROM document_content WHERE bundle_path = ? OR bundle_path LIKE ?').run(normalizedTarget, nestedPrefix);
        database.prepare('DELETE FROM document_index WHERE bundle_path = ? OR bundle_path LIKE ?').run(normalizedTarget, nestedPrefix);
    });
    transaction();
    workerVersion += 1;
    return { ok: true, version: workerVersion };
}

function indexBundle(rootPath, bundlePath, skipUnchanged = true) {
    const database = openDatabase(rootPath);
    const normalizedRoot = path.resolve(rootPath);
    const normalizedBundlePath = path.resolve(bundlePath);
    if (!isSameOrNestedPath(normalizedBundlePath, normalizedRoot) || isInsideWorkspaceTrash(normalizedBundlePath, normalizedRoot)) {
        return false;
    }
    if (!fs.existsSync(normalizedBundlePath) || !isValidTextBundlePath(normalizedBundlePath)) {
        removePathRows(normalizedRoot, normalizedBundlePath);
        return true;
    }
    const signature = getBundleContentSignature(normalizedBundlePath);
    if (skipUnchanged) {
        const state = database.prepare('SELECT content_signature, exists_flag FROM bundle_state WHERE bundle_path = ?').get(normalizedBundlePath);
        if (state?.content_signature === signature && Number(state?.exists_flag || 0) === 1) {
            return false;
        }
    }
    const { manifest, documentJson, markdown } = readBundleSource(normalizedRoot, normalizedBundlePath, database);
    const fields = documentJson ? buildDocumentJsonIndexFields(documentJson) : buildMarkdownIndexFields(markdown);
    replaceBundleRows(normalizedRoot, normalizedBundlePath, fields, signature, documentJson, markdown, manifest);
    return true;
}

function scanWorkspaceBundlePaths(rootPath) {
    const normalizedRoot = path.resolve(rootPath);
    const results = [];
    const visit = (dirPath) => {
        if (isInsideWorkspaceTrash(dirPath, normalizedRoot)) return;
        let entries = [];
        try {
            entries = fs.readdirSync(dirPath, { withFileTypes: true });
        } catch {
            return;
        }
        for (const entry of entries) {
            if (entry.name.startsWith('.')) continue;
            const entryPath = path.join(dirPath, entry.name);
            if (isInsideWorkspaceTrash(entryPath, normalizedRoot)) continue;
            if (entry.isDirectory() && isSupportedBundleName(entry.name)) {
                if (isValidTextBundlePath(entryPath)) {
                    results.push(entryPath);
                }
                continue;
            }
            if (entry.isDirectory()) {
                visit(entryPath);
            }
        }
    };
    visit(normalizedRoot);
    return results;
}

function readTodos(rootPath) {
    const database = openDatabase(rootPath);
    const normalizedRoot = path.resolve(rootPath);
    const trashRoot = getTrashRootPath(normalizedRoot);
    const rows = database.prepare(`
        SELECT *
        FROM todo_items
        WHERE root_path = ?
        ORDER BY relative_folder COLLATE NOCASE, document_title COLLATE NOCASE, bundle_path, kind_index, line_number
    `).all(normalizedRoot).filter((row) => {
        const bundlePath = row?.bundle_path ? path.resolve(String(row.bundle_path)) : '';
        return Boolean(bundlePath) && !isSameOrNestedPath(bundlePath, trashRoot);
    });
    let previousBundlePath = '';
    let documentOrder = -1;
    const todos = rows.map((row) => {
        const bundlePath = String(row.bundle_path || '');
        if (bundlePath !== previousBundlePath) {
            previousBundlePath = bundlePath;
            documentOrder += 1;
        }
        return {
            bundlePath: path.resolve(bundlePath),
            documentTitle: String(row.document_title || getDocumentTitleFromBundlePath(bundlePath)),
            relativeFolder: String(row.relative_folder || ''),
            folderSortKey: String(row.relative_folder || ''),
            documentSortKey: `${String(row.relative_folder || '')}/${String(row.document_title || '')}`.toLowerCase(),
            checked: Boolean(Number(row.checked || 0)),
            completedAt: completionTimestamp(row.completed_at, row.text),
            text: stripTodoCompletionTimestamp(String(row.text || '').trim()),
            textSegments: parseTextSegments(row.text_segments, stripTodoCompletionTimestamp(String(row.text || '').trim())),
            stableId: String(row.stable_id || '').trim() || null,
            calendar: parseCalendarSchedule(row.calendar_json),
            kindIndex: Number.isInteger(row.kind_index) ? row.kind_index : Number(row.kind_index || 0),
            lineNumber: Number.isInteger(row.line_number) ? row.line_number : Number(row.line_number || 0),
            isStructured: Boolean(Number(row.is_structured || 0)),
            documentOrder
        };
    });
    return { ok: true, todos, version: workerVersion, indexedAt: Date.now() };
}

function quoteFtsTerm(value) {
    return `"${String(value || '').replace(/"/g, '""')}"`;
}

function searchWorkspace(rootPath, rawQuery, limit = 80) {
    const database = openDatabase(rootPath);
    const normalizedRoot = path.resolve(rootPath);
    const query = parseSearchQuery(rawQuery);
    if (!query.compact) return { ok: true, query: query.raw, matches: [], version: workerVersion };

    const resultLimit = Math.max(1, Math.min(200, Number(limit || 80)));
    const candidateLimit = Math.max(resultLimit * 4, 240);
    const candidates = new Map();
    const addRows = (rows) => {
        for (const row of rows || []) {
            if (!candidates.has(row.id)) candidates.set(row.id, row);
            if (candidates.size >= candidateLimit) break;
        }
    };

    const retrievalLimit = Math.min(4000, Math.max(candidateLimit * 8, 1000));
    const intersectRowGroups = (rowGroups) => {
        if (!rowGroups.length) return [];
        let intersection = new Map(rowGroups[0].map((row) => [row.id, row]));
        for (const rows of rowGroups.slice(1)) {
            const ids = new Set(rows.map((row) => row.id));
            intersection = new Map(Array.from(intersection).filter(([id]) => ids.has(id)));
            if (!intersection.size) break;
        }
        return Array.from(intersection.values());
    };

    const fetchFtsRows = (compactValue) => {
        const compact = String(compactValue || '').replace(/\s+/g, '');
        if (!compact) return [];
        if (Array.from(compact).length < 3) {
            return database.prepare(`
                SELECT e.*
                FROM search_short
                JOIN search_entries e ON e.id = search_short.rowid
                WHERE search_short MATCH ? AND e.root_path = ?
                LIMIT ?
            `).all(quoteFtsTerm(compact), normalizedRoot, retrievalLimit);
        }

        const rows = new Map();
        const addRetrieved = (retrieved) => {
            for (const row of retrieved || []) {
                if (!rows.has(row.id)) rows.set(row.id, row);
                if (rows.size >= retrievalLimit) break;
            }
        };
        addRetrieved(database.prepare(`
            SELECT e.*
            FROM search_trigram
            JOIN search_entries e ON e.id = search_trigram.rowid
            WHERE search_trigram MATCH ? AND e.root_path = ?
            LIMIT ?
        `).all(quoteFtsTerm(compact), normalizedRoot, retrievalLimit));

        if (rows.size < retrievalLimit) {
            const grams = buildFtsTrigrams(compact);
            if (grams.length) {
                addRetrieved(database.prepare(`
                    SELECT e.*
                    FROM search_trigram
                    JOIN search_entries e ON e.id = search_trigram.rowid
                    WHERE search_trigram MATCH ? AND e.root_path = ?
                    LIMIT ?
                `).all(grams.map(quoteFtsTerm).join(' OR '), normalizedRoot, retrievalLimit));
            }
        }
        return Array.from(rows.values());
    };

    try {
        if (query.tokens.length > 1) {
            addRows(intersectRowGroups(query.tokens.map(fetchFtsRows)));
        } else {
            addRows(fetchFtsRows(query.compact));
        }
    } catch {
        const fallbackTokens = query.tokens.length > 1 ? query.tokens : [query.compact];
        const rowGroups = fallbackTokens.map((token) => {
            const pattern = `%${String(token || '').replace(/\s+/g, '')}%`;
            return database.prepare(`
                SELECT * FROM search_entries
                WHERE root_path = ? AND (
                    REPLACE(normalized_text, ' ', '') LIKE ?
                    OR pinyin_full LIKE ?
                    OR pinyin_initials LIKE ?
                )
                LIMIT ?
            `).all(normalizedRoot, pattern, pattern, pattern, retrievalLimit);
        });
        addRows(intersectRowGroups(rowGroups));
    }

    const matches = [];
    for (const row of candidates.values()) {
        const forms = {
            source: String(row.source_text || ''),
            normalized: String(row.normalized_text || ''),
            compact: String(row.normalized_text || '').replace(/\s+/g, ''),
            pinyinFull: String(row.pinyin_full || ''),
            pinyinSpaced: '',
            initials: String(row.pinyin_initials || ''),
            shortTerms: String(row.short_terms || '')
        };
        const matched = matchSearchText(row.source_text, query, { kind: row.kind, forms });
        if (!matched) continue;
        const snippet = buildSearchSnippet(row.source_text, matched.ranges);
        matches.push({
            entryId: Number(row.id),
            documentId: String(row.document_id || ''),
            bundlePath: path.resolve(String(row.bundle_path || '')),
            revision: Number(row.revision || 0),
            kind: String(row.kind || 'body'),
            kindIndex: Number(row.kind_index || 0),
            lineNumber: Number(row.line_number || 1),
            text: String(row.source_text || ''),
            snippet: snippet.text || String(row.source_text || ''),
            matchRanges: snippet.ranges,
            matchType: matched.matchType,
            matchedBy: matched.matchedBy,
            score: Number(matched.score || 0),
            meta: String(row.meta || ''),
            updatedAt: Number(row.updated_at || 0)
        });
    }

    matches.sort((left, right) => (right.score - left.score) || (right.updatedAt - left.updatedAt) || (left.lineNumber - right.lineNumber));
    return {
        ok: true,
        query: query.raw,
        matches: matches.slice(0, resultLimit),
        candidateCount: candidates.size,
        version: workerVersion
    };
}

function indexBundles(rootPath, bundlePaths = [], skipUnchanged = true) {
    const changedBundlePaths = [];
    const normalizedRoot = path.resolve(rootPath);
    for (const bundlePath of Array.from(new Set((bundlePaths || []).filter(Boolean).map((entry) => path.resolve(entry))))) {
        if (!isSameOrNestedPath(bundlePath, normalizedRoot) || isInsideWorkspaceTrash(bundlePath, normalizedRoot)) {
            continue;
        }
        if (indexBundle(normalizedRoot, bundlePath, skipUnchanged)) {
            changedBundlePaths.push(bundlePath);
        }
    }
    if (changedBundlePaths.length) {
        workerVersion += 1;
    }
    return { ok: true, changedBundlePaths, version: workerVersion };
}

function reconcile(rootPath) {
    const database = openDatabase(rootPath);
    const normalizedRoot = path.resolve(rootPath);
    const bundlePaths = scanWorkspaceBundlePaths(normalizedRoot);
    const currentSet = new Set(bundlePaths.map((entry) => path.resolve(entry)));
    const staleCandidates = new Set();
    for (const tableName of ['search_entries', 'todo_items', 'document_meta', 'document_content', 'document_index']) {
        try {
            const rows = database.prepare(`SELECT DISTINCT bundle_path FROM ${tableName} WHERE root_path = ?`).all(normalizedRoot);
            for (const row of rows) {
                if (row?.bundle_path) {
                    staleCandidates.add(path.resolve(String(row.bundle_path)));
                }
            }
        } catch {
            // If one table is unavailable, the rest can still be reconciled.
        }
    }
    let changed = false;
    for (const bundlePath of staleCandidates) {
        if (!currentSet.has(bundlePath) || isInsideWorkspaceTrash(bundlePath, normalizedRoot)) {
            removePathRows(normalizedRoot, bundlePath);
            changed = true;
        }
    }
    const indexed = indexBundles(normalizedRoot, bundlePaths, true);
    changed = changed || indexed.changedBundlePaths.length > 0;
    if (changed) {
        workerVersion += 1;
    }
    return { ok: true, changed, version: workerVersion };
}

function handleMessage(message) {
    const requestId = message?.requestId || '';
    const type = String(message?.type || '');
    const payload = message?.payload && typeof message.payload === 'object' ? message.payload : {};
    try {
        let result = null;
        if (type === 'initWorkspace') {
            openDatabase(payload.rootPath);
            result = { ok: true, rootPath: path.resolve(payload.rootPath), version: workerVersion };
        } else if (type === 'readTodos') {
            result = readTodos(payload.rootPath);
        } else if (type === 'indexBundles') {
            result = indexBundles(payload.rootPath, payload.bundlePaths, payload.skipUnchanged !== false);
        } else if (type === 'reconcile') {
            result = reconcile(payload.rootPath);
        } else if (type === 'searchWorkspace') {
            result = searchWorkspace(payload.rootPath, payload.query, payload.limit);
        } else if (type === 'removePath') {
            result = removePathRows(payload.rootPath, payload.targetPath);
        } else if (type === 'shutdown') {
            closeDatabase();
            result = { ok: true };
            parentPort.postMessage({ requestId, ok: true, result });
            process.exit(0);
            return;
        } else {
            throw new Error(`Unknown workspace todo worker request: ${type}`);
        }
        parentPort.postMessage({ requestId, ok: true, result });
    } catch (error) {
        parentPort.postMessage({
            requestId,
            ok: false,
            error: error?.message || String(error)
        });
    }
}

parentPort.on('message', handleMessage);
