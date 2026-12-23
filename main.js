const { app, BrowserWindow, ipcMain, dialog, systemPreferences, shell, Menu, nativeImage, clipboard, Tray, Notification, screen } = require('electron');
const path = require('path');
const fs = require('fs');
const os = require('os');
const crypto = require('crypto');
const { fileURLToPath } = require('url');
const { execFile, spawn } = require('child_process');
const { pipeline } = require('node:stream/promises');
const { Worker: NodeWorker } = require('worker_threads');
const { createI18n, normalizeLanguage, DEFAULT_LANGUAGE } = require('./i18n');
const { commitBundleFiles } = require('./bundle-storage');
const { inspectBundleInput } = require('./bundle-input-validation');

// An isolated profile keeps a failed session from being restored or overwritten.
if (process.argv.includes('--safe-mode')) {
    const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'kangaroo-safe-'));
    app.setPath('userData', profile);
    app.setPath('sessionData', profile);
    app.once('quit', () => {
        try { fs.rmSync(profile, { recursive: true, force: true }); } catch { /* locked Chromium cache */ }
    });
}

const STARTUP_LOG_PATH = path.join(os.tmpdir(), 'kangaroo-startup.log');
const APP_NAME = 'Kangaroo';
const DEFAULT_BUNDLE_EXTENSION = '.kangaroo';
const LEGACY_BUNDLE_EXTENSION = '.textbundle';
const APP_SETTINGS_FILE = 'settings.json';
const PDF_PREVIEW_CACHE_DIR = 'pdf-preview-cache';
const WORKSPACE_INDEX_CACHE_DIR = 'workspace-indexes';
const LEGACY_WORKSPACE_DATABASE_FILE = '.kangaroo-todos.sqlite';

let appSettings = {
    language: normalizeLanguage(app.getLocale ? app.getLocale() : DEFAULT_LANGUAGE)
};
let mainI18n = createI18n(appSettings.language);
let calendarTray = null;
const calendarNotifications = new Set();

function updateCalendarTrayLabels() {
    calendarTray.setToolTip(`Kangaroo · ${mainI18n.t('后台提醒')}`);
    calendarTray.setContextMenu(Menu.buildFromTemplate([
        { label: mainI18n.t('打开 Kangaroo'), click: () => { const win = createWindow(); win.show(); win.focus(); } },
        { label: mainI18n.t('退出 Kangaroo'), click: () => app.quit() }
    ]));
}

function ensureCalendarTray() {
    if (calendarTray) return true;
    try {
        const icon = nativeImage.createFromPath(path.join(__dirname, 'build', 'kangarooicon.png')).resize({ width: 16, height: 16 });
        if (icon.isEmpty()) return false;
        calendarTray = new Tray(icon);
        updateCalendarTrayLabels();
        calendarTray.on('click', () => { const win = createWindow(); win.show(); win.focus(); });
        return true;
    } catch (error) {
        console.warn('Unable to enable calendar tray:', error);
        return false;
    }
}

function getAppSettingsPath() {
    return path.join(app.getPath('userData'), APP_SETTINGS_FILE);
}

function getWorkspaceIndexDatabasePath(rootPath) {
    const normalizedRoot = path.resolve(String(rootPath || ''));
    if (!String(rootPath || '').trim()) return '';
    const pathKey = process.platform === 'win32' ? normalizedRoot.toLowerCase() : normalizedRoot;
    const workspaceKey = crypto.createHash('sha256').update(pathKey, 'utf8').digest('hex').slice(0, 32);
    return path.join(app.getPath('userData'), WORKSPACE_INDEX_CACHE_DIR, workspaceKey, 'index.sqlite');
}


function ensureWorkspaceIndexDatabasePath(rootPath) {
    const rawRootPath = String(rootPath || '').trim();
    if (!rawRootPath) return '';
    const normalizedRoot = path.resolve(rawRootPath);
    const databasePath = getWorkspaceIndexDatabasePath(normalizedRoot);
    if (!databasePath) return '';

    const databaseDirectory = path.dirname(databasePath);
    const legacyImportMarker = path.join(databaseDirectory, '.legacy-imported');
    fs.mkdirSync(databaseDirectory, { recursive: true });
    const legacyPath = path.join(normalizedRoot, LEGACY_WORKSPACE_DATABASE_FILE);
    if (!fs.existsSync(databasePath) && !fs.existsSync(legacyImportMarker) && fs.existsSync(legacyPath)) {
        try {
            fs.copyFileSync(legacyPath, databasePath, fs.constants.COPYFILE_EXCL);
            fs.writeFileSync(legacyImportMarker, `${new Date().toISOString()}\n`, 'utf-8');
        } catch (error) {
            if (String(error?.code || '') !== 'EEXIST') {
                appendStartupLog('legacy workspace index migration failed', { legacyPath, databasePath, error: error?.message || String(error) });
            }
        }
    }

    return databasePath;
}

function loadAppSettings() {
    try {
        const filePath = getAppSettingsPath();
        if (fs.existsSync(filePath)) {
            const parsed = JSON.parse(fs.readFileSync(filePath, 'utf-8'));
            if (parsed && typeof parsed === 'object') {
                appSettings = {
                    ...appSettings,
                    ...parsed
                };
            }
        }
    } catch (error) {
        appendStartupLog('loadAppSettings failed', error);
    }

    appSettings.language = normalizeLanguage(appSettings.language || app.getLocale() || DEFAULT_LANGUAGE);
    mainI18n = createI18n(appSettings.language);
    return appSettings;
}

function saveAppSettings() {
    try {
        const filePath = getAppSettingsPath();
        fs.mkdirSync(path.dirname(filePath), { recursive: true });
        fs.writeFileSync(filePath, `${JSON.stringify(appSettings, null, 2)}\n`, 'utf-8');
    } catch (error) {
        appendStartupLog('saveAppSettings failed', error);
    }
}

function setAppLanguage(language, { persist = true } = {}) {
    const normalized = normalizeLanguage(language);
    if (appSettings.language === normalized && mainI18n.language === normalized) {
        return normalized;
    }

    appSettings.language = normalized;
    mainI18n = createI18n(normalized);

    if (persist) {
        saveAppSettings();
    }

    buildAppMenu();
    if (calendarTray) updateCalendarTrayLabels();
    for (const win of BrowserWindow.getAllWindows()) {
        if (win && !win.isDestroyed()) {
            win.webContents.send('app-language-changed', normalized);
        }
    }

    return normalized;
}

function appendStartupLog(...parts) {
    const line = `[${new Date().toISOString()}] ${parts.map((part) => {
        if (part instanceof Error) {
            return part.stack || part.message || String(part);
        }

        if (typeof part === 'object') {
            try {
                return JSON.stringify(part);
            } catch {
                return String(part);
            }
        }

        return String(part);
    }).join(' ')}\n`;

    try {
        fs.appendFileSync(STARTUP_LOG_PATH, line, 'utf-8');
    } catch {
        // Ignore logging failures.
    }
}

process.on('uncaughtException', (error) => {
    appendStartupLog('uncaughtException', error);
});

process.on('unhandledRejection', (reason) => {
    appendStartupLog('unhandledRejection', reason);
});

app.setName(APP_NAME);
if (process.platform === 'win32' && typeof app.setAppUserModelId === 'function') {
    app.setAppUserModelId('com.wisdom.kangaroo');
}

let mainWindow = null;
let pomodoroBreakWindow = null;
let pomodoroBreakPayload = null;
let isQuitting = false;
let isHandlingQuit = false;
let pendingBundlePath = null;
let attachmentDragIcon = null;
let workspaceTodoWorker = null;
let workspaceTodoWorkerRoot = null;
let workspaceTodoWorkerGeneration = 0;
let workspaceTodoWorkerRequestId = 0;
const workspaceTodoWorkerRequests = new Map();
const hasSingleInstanceLock = app.requestSingleInstanceLock();
const ALLOWED_EXTERNAL_PROTOCOLS = new Set(['http:', 'https:', 'mailto:', 'zotero:']);

function getAppIconPath() {
    const appPath = app.getAppPath();
    const iconCandidates = process.platform === 'linux'
        ? [
            path.join(appPath, 'build', 'icons', '256x256.png'),
            path.join(appPath, 'build', 'icons', '512x512.png'),
            path.join(appPath, 'build', 'icon.png'),
            path.join(appPath, 'build', 'kangarooicon.png')
        ]
        : [
            path.join(appPath, 'build', 'kangarooicon.png'),
            path.join(appPath, 'build', 'icon.png')
        ];

    for (const candidate of iconCandidates) {
        if (fs.existsSync(candidate)) {
            return candidate;
        }
    }

    return iconCandidates[iconCandidates.length - 1];
}

function normalizeBundleSavePath(filePath) {
    const normalizedPath = String(filePath || '').trim();
    if (!normalizedPath) {
        return '';
    }

    const ext = path.extname(normalizedPath).toLowerCase();
    if (ext === DEFAULT_BUNDLE_EXTENSION) {
        return normalizedPath;
    }

    if (ext === LEGACY_BUNDLE_EXTENSION) {
        return normalizedPath.slice(0, -LEGACY_BUNDLE_EXTENSION.length) + DEFAULT_BUNDLE_EXTENSION;
    }

    return `${normalizedPath}${DEFAULT_BUNDLE_EXTENSION}`;
}

if (!hasSingleInstanceLock) {
    app.quit();
}

function sendMenuAction(action) {
    const win = BrowserWindow.getFocusedWindow() || mainWindow;
    if (!win || win.isDestroyed()) return;
    win.webContents.send('menu:action', action);
}

ipcMain.handle('app:showAbout', async (event) => {
    const owner = BrowserWindow.fromWebContents(event.sender);
    const options = {
        type: 'info',
        title: mainI18n.t('关于 Kangaroo'),
        message: 'Kangaroo',
        detail: `${mainI18n.t('版本')} ${app.getVersion()}`,
        buttons: [mainI18n.t('确定')],
        noLink: true
    };
    return owner ? dialog.showMessageBox(owner, options) : dialog.showMessageBox(options);
});

function buildAppMenu() {
    const template = [];
    const isMac = process.platform === 'darwin';
    const menuAccelerator = (shortcut) => (isMac ? shortcut.replace(/^Ctrl/, 'Cmd') : shortcut);
    const t = mainI18n.t;

    if (!isMac) {
        Menu.setApplicationMenu(null);
        return;
    }

    template.push({
        label: app.name,
        submenu: [
            { role: 'about', label: t('关于 Kangaroo') },
            { type: 'separator' },
            { role: 'services', label: t('服务') },
            { type: 'separator' },
            { role: 'hide', label: t('隐藏 Kangaroo') },
            { role: 'hideOthers', label: t('隐藏其他') },
            { role: 'unhide', label: t('全部显示') },
            { type: 'separator' },
            { role: 'quit', label: t('退出 Kangaroo') }
        ]
    });

    template.push({
        label: t('File'),
        submenu: [
            { label: t('新建'), accelerator: menuAccelerator('Ctrl+N'), click: () => sendMenuAction('new') },
            { label: t('快速打开'), accelerator: menuAccelerator('Ctrl+P'), click: () => sendMenuAction('quickOpen') },
            { label: t('重新打开关闭的标签页'), accelerator: menuAccelerator('Ctrl+Shift+T'), click: () => sendMenuAction('reopenClosed') },
            { label: t('清除最近记录'), click: () => sendMenuAction('clearRecent') },
            { label: t('打开'), accelerator: menuAccelerator('Ctrl+O'), click: () => sendMenuAction('open') },
            { label: t('打开文件夹'), accelerator: menuAccelerator('Ctrl+Shift+O'), click: () => sendMenuAction('openFolder') },
            { label: t('关闭文件夹'), accelerator: menuAccelerator('Ctrl+Shift+W'), click: () => sendMenuAction('closeFolder') },
            { label: t('导入 Markdown 文件夹'), accelerator: menuAccelerator('Ctrl+Alt+I'), click: () => sendMenuAction('importMarkdownFolder') },
            { label: t('导入 TextBundle'), click: () => sendMenuAction('importTextBundleFolder') },
            { type: 'separator' },
            { label: t('保存'), accelerator: menuAccelerator('Ctrl+S'), click: () => sendMenuAction('save') },
            { label: t('比较磁盘版本'), click: () => sendMenuAction('compareDisk') },
            { label: t('另存为'), accelerator: menuAccelerator('Ctrl+Shift+S'), click: () => sendMenuAction('saveAs') },
            { type: 'separator' },
            {
                label: t('导出'),
                submenu: [
                    { label: t('导出为 HTML 单文件'), accelerator: menuAccelerator('Ctrl+Alt+E'), click: () => sendMenuAction('exportHtml') },
                    { label: t('导出为 Markdown'), click: () => sendMenuAction('exportMarkdown') },
                    { label: t('导出为 PDF'), click: () => sendMenuAction('exportPdf') }
                ]
            },
            { type: 'separator' },
            { label: t('设置'), accelerator: menuAccelerator('Ctrl+,'), click: () => sendMenuAction('settings') }
        ]
    });

    template.push({
        label: t('Edit'),
        submenu: [
            { label: t('撤销'), accelerator: menuAccelerator('Ctrl+Z'), click: () => sendMenuAction('undo') },
            { label: t('查找与替换'), accelerator: menuAccelerator('Ctrl+Alt+F'), click: () => sendMenuAction('findReplace') },
            { label: t('专注写作'), accelerator: menuAccelerator('Ctrl+Shift+D'), click: () => sendMenuAction('focusWriting') },
            { label: t('重做'), accelerator: menuAccelerator('Ctrl+Shift+Z'), click: () => sendMenuAction('redo') },
            { type: 'separator' },
            { role: 'cut', label: t('剪切') },
            { role: 'copy', label: t('复制') },
            { role: 'paste', label: t('粘贴') },
            { label: t('粘贴为附件副本'), accelerator: menuAccelerator('Ctrl+Shift+V'), click: () => sendMenuAction('pasteAttachmentCopy') },
            { role: 'selectAll', label: t('全选') }
        ]
    });

    template.push({
        label: t('Window'),
        submenu: process.platform === 'darwin'
            ? [
                { role: 'minimize', label: t('最小化') },
                { role: 'zoom', label: t('缩放') },
                { type: 'separator' },
                { role: 'front', label: t('移到最前') }
            ]
            : [
                { role: 'minimize', label: t('最小化') },
                { role: 'close', label: t('关闭窗口') }
            ]
    });

    Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

function isValidBundle(bundlePath) {
    return inspectBundleInput(bundlePath).ok;
}

function normalizeOpenTarget(target) {
    if (!target) return null;

    if (typeof target === 'object' && target.type && target.value) {
        return target;
    }

    const value = String(target);

    if (/^file:/i.test(value)) {
        return {
            type: 'path',
            value: fileURLToPath(value)
        };
    }

    if (/^[a-zA-Z][a-zA-Z\d+.-]*:/i.test(value)) {
        return {
            type: 'external',
            value
        };
    }

    return {
        type: 'path',
        value
    };
}

async function openTargetWithSystem(target) {
    const normalizedTarget = normalizeOpenTarget(target);
    if (!normalizedTarget || !normalizedTarget.value) {
        return { ok: false, error: '无效的链接目标。' };
    }

    if (normalizedTarget.type === 'external') {
        let protocol = '';
        try {
            protocol = new URL(normalizedTarget.value).protocol.toLowerCase();
        } catch {
            return { ok: false, error: '无效的外部链接。' };
        }

        if (!ALLOWED_EXTERNAL_PROTOCOLS.has(protocol)) {
            return { ok: false, error: `不允许打开该类型的外部链接：${protocol || normalizedTarget.value}` };
        }

        await shell.openExternal(normalizedTarget.value);
        return { ok: true };
    }

    if (!fs.existsSync(normalizedTarget.value)) {
        return { ok: false, error: `目标不存在：${normalizedTarget.value}` };
    }

    const result = await shell.openPath(normalizedTarget.value);
    if (result) {
        return { ok: false, error: result };
    }

    return { ok: true };
}

function pathToFileUri(filePath) {
    const normalizedPath = path.resolve(String(filePath || ''));
    return `file://${normalizedPath.split(path.sep).map(encodeURIComponent).join('/')}`;
}

function getMacFileClipboardHelperTarget() {
    const appCandidates = [
        process.resourcesPath ? path.join(process.resourcesPath, 'copy-file-to-clipboard.app') : '',
        path.join(app.getAppPath(), 'build', 'copy-file-to-clipboard.app'),
        path.join(__dirname, 'build', 'copy-file-to-clipboard.app')
    ].filter(Boolean);

    const appPath = appCandidates.find((candidate) => {
        try {
            fs.accessSync(path.join(candidate, 'Contents', 'MacOS', 'copy-file-to-clipboard'), fs.constants.X_OK);
            return true;
        } catch {
            return false;
            }
        });
    if (appPath) {
        return { type: 'app', path: appPath };
    }

    const candidates = [
        process.resourcesPath ? path.join(process.resourcesPath, 'copy-file-to-clipboard') : '',
        path.join(app.getAppPath(), 'build', 'copy-file-to-clipboard'),
        path.join(__dirname, 'build', 'copy-file-to-clipboard')
    ].filter(Boolean);

    const helperPath = candidates.find((candidate) => {
        try {
            fs.accessSync(candidate, fs.constants.X_OK);
            return true;
        } catch {
            return false;
        }
    });
    return helperPath ? { type: 'executable', path: helperPath } : null;
}

function copyPathsWithMacClipboardHelper(filePaths) {
    const helperTarget = getMacFileClipboardHelperTarget();
    if (!helperTarget) {
        return Promise.resolve({ ok: false, error: '未找到 macOS 文件剪贴板辅助程序。' });
    }

    return new Promise((resolve) => {
        const command = helperTarget.type === 'app' ? '/usr/bin/open' : helperTarget.path;
        const args = helperTarget.type === 'app'
            ? ['-W', '-n', helperTarget.path, '--args', ...filePaths]
            : filePaths;
        execFile(command, args, { timeout: 5000 }, (error, stdout, stderr) => {
            if (error) {
                resolve({
                    ok: false,
                    error: String(stderr || stdout || error.message || 'macOS 文件剪贴板写入失败。').trim()
                });
                return;
            }
            resolve({ ok: true, method: helperTarget.type === 'app' ? 'macos-helper-app' : 'macos-helper-executable' });
        });
    });
}

function copyPathsWithMacFinder(filePaths) {
    const normalizedPaths = (Array.isArray(filePaths) ? filePaths : [filePaths])
        .map((filePath) => path.resolve(String(filePath || '')))
        .filter(Boolean);
    if (!normalizedPaths.length) {
        return Promise.resolve({ ok: false, error: '没有可复制的文件。' });
    }

    const script = [
        'on run argv',
        '    if (count of argv) is 1 then',
        '        set the clipboard to item 1 of argv as «class furl»',
        '    else',
        '        set fileReferences to {}',
        '        repeat with filePath in argv',
        '            set end of fileReferences to (filePath as «class furl»)',
        '        end repeat',
        '        set the clipboard to fileReferences',
        '    end if',
        'end run'
    ].join('\n');

    return new Promise((resolve) => {
        execFile('/usr/bin/osascript', [
            '-e',
            script,
            ...normalizedPaths
        ], { timeout: 5000 }, (error, stdout, stderr) => {
            if (error) {
                resolve({
                    ok: false,
                    error: String(stderr || stdout || error.message || 'Finder 文件剪贴板写入失败。').trim()
                });
                return;
            }
            resolve({ ok: true, method: 'macos-finder-clipboard' });
        });
    });
}

function copyPathsWithMacFinderKeyboard(filePaths) {
    const normalizedPaths = (Array.isArray(filePaths) ? filePaths : [filePaths])
        .map((filePath) => path.resolve(String(filePath || '')))
        .filter(Boolean);
    if (!normalizedPaths.length) {
        return Promise.resolve({ ok: false, error: '没有可复制的文件。' });
    }

    const script = [
        'on run argv',
        '    set fileReferences to {}',
        '    repeat with filePath in argv',
        '        set end of fileReferences to (POSIX file filePath as alias)',
        '    end repeat',
        '    tell application "Finder"',
        '        activate',
        '        set selection to fileReferences',
        '    end tell',
        '    delay 0.15',
        '    tell application "System Events"',
        '        keystroke "c" using command down',
        '    end tell',
        'end run'
    ].join('\n');

    return new Promise((resolve) => {
        execFile('/usr/bin/osascript', [
            '-e',
            script,
            ...normalizedPaths
        ], { timeout: 8000 }, (error, stdout, stderr) => {
            if (error) {
                resolve({
                    ok: false,
                    error: String(stderr || stdout || error.message || 'Finder Cmd+C 文件复制失败。请在系统设置中允许 Kangaroo 控制 Finder 和 System Events。').trim()
                });
                return;
            }
            resolve({ ok: true, method: 'macos-finder-command-c' });
        });
    });
}

function writeFileUrlClipboardFormats(filePaths) {
    const normalizedPaths = (Array.isArray(filePaths) ? filePaths : [filePaths])
        .map((filePath) => path.resolve(String(filePath || '')))
        .filter(Boolean);
    if (!normalizedPaths.length) {
        return { ok: false, error: '没有可复制的文件。' };
    }

    const fileUrls = normalizedPaths.map(pathToFileUri);
    const primaryFileUrl = fileUrls[0];

    clipboard.clear();
    let wroteFormat = false;

    for (const [format, value] of [
        ['public.file-url', Buffer.from(primaryFileUrl, 'utf8')],
        ['public.url', Buffer.from(primaryFileUrl, 'utf8')],
        ['NSURLPboardType', Buffer.from(primaryFileUrl, 'utf8')],
        ['text/uri-list', Buffer.from(`${fileUrls.join('\n')}\n`, 'utf8')],
        ['x-special/gnome-copied-files', Buffer.from(`copy\n${fileUrls.join('\n')}`, 'utf8')],
        ['public/utf8-plain-text', Buffer.from(primaryFileUrl, 'utf8')],
        ['public/file-url', Buffer.from(primaryFileUrl, 'utf8')]
    ]) {
        try {
            clipboard.writeBuffer(format, value);
            wroteFormat = true;
        } catch {
            // Keep trying other representations.
        }
    }

    return {
        ok: wroteFormat,
        formats: typeof clipboard.availableFormats === 'function' ? clipboard.availableFormats() : []
    };
}

function writeLinuxFileClipboardFormats(filePaths) {
    const normalizedPaths = (Array.isArray(filePaths) ? filePaths : [filePaths])
        .map((filePath) => path.resolve(String(filePath || '')))
        .filter(Boolean);
    if (!normalizedPaths.length) {
        return { ok: false, error: '没有可复制的文件。' };
    }

    const fileUrls = normalizedPaths.map(pathToFileUri);
    const uriList = `${fileUrls.join('\n')}\n`;
    const gnomeCopiedFiles = `copy\n${fileUrls.join('\n')}`;

    clipboard.clear();
    try {
        clipboard.writeText(uriList);
        clipboard.writeBuffer('text/uri-list', Buffer.from(uriList, 'utf8'));
        clipboard.writeBuffer('x-special/gnome-copied-files', Buffer.from(gnomeCopiedFiles, 'utf8'));
        return {
            ok: true,
            method: 'linux-uri-list',
            formats: typeof clipboard.availableFormats === 'function' ? clipboard.availableFormats() : []
        };
    } catch (error) {
        return { ok: false, error: error.message };
    }
}

function copyPathsWithWindowsClipboard(filePaths) {
    const normalizedPaths = (Array.isArray(filePaths) ? filePaths : [filePaths])
        .map((filePath) => path.resolve(String(filePath || '')))
        .filter(Boolean);
    if (!normalizedPaths.length) {
        return Promise.resolve({ ok: false, error: '没有可复制的文件。' });
    }

    const systemPowerShell = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    const commands = [systemPowerShell, 'powershell.exe', 'pwsh.exe'];
    const pathsBase64 = Buffer.from(JSON.stringify(normalizedPaths), 'utf8').toString('base64');
    const script = [
        "$ErrorActionPreference = 'Stop';",
        'Add-Type -AssemblyName System.Windows.Forms;',
        '$files = New-Object System.Collections.Specialized.StringCollection;',
        `$paths = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${pathsBase64}')) | ConvertFrom-Json;`,
        'foreach ($path in $paths) {',
        '  $resolved = (Resolve-Path -LiteralPath $path -ErrorAction Stop).ProviderPath;',
        '  [void] $files.Add($resolved);',
        '}',
        '[System.Windows.Forms.Clipboard]::SetFileDropList($files);'
    ].join(' ');
    const encodedScript = Buffer.from(script, 'utf16le').toString('base64');

    const tryCommand = (index = 0) => {
        if (index >= commands.length) {
            return Promise.resolve({ ok: false, error: '无法调用 Windows 文件剪贴板。' });
        }

        const command = commands[index];
        return new Promise((resolve) => {
            execFile(command, ['-STA', '-NoProfile', '-NonInteractive', '-EncodedCommand', encodedScript], { windowsHide: true }, (error, stdout, stderr) => {
                if (!error) {
                    resolve({ ok: true, method: 'windows-file-drop' });
                    return;
                }

                if (error.code !== 'ENOENT') {
                    resolve({ ok: false, error: String(stderr || stdout || error.message || '复制附件失败。').trim() });
                    return;
                }
                tryCommand(index + 1).then((result) => {
                    if (!result.ok && index === commands.length - 1) {
                        resolve({
                            ok: false,
                            error: String(stderr || stdout || error.message || result.error || '无法调用 Windows 文件剪贴板。').trim()
                        });
                        return;
                    }
                    resolve(result);
                });
            });
        });
    };

    return tryCommand();
}

async function copyPathToSystemClipboard(target) {
    const normalizedTarget = normalizeOpenTarget(target);
    if (!normalizedTarget || normalizedTarget.type !== 'path' || !normalizedTarget.value) {
        return { ok: false, error: '无效的文件目标。' };
    }

    const normalizedPath = path.resolve(String(normalizedTarget.value));
    if (!fs.existsSync(normalizedPath)) {
        return { ok: false, error: `目标不存在：${normalizedPath}` };
    }

    if (process.platform === 'darwin') {
        const finderResult = await copyPathsWithMacFinder([normalizedPath]);
        if (finderResult.ok) {
            return finderResult;
        }

        return finderResult;
    }

    if (process.platform === 'win32') {
        return await copyPathsWithWindowsClipboard([normalizedPath]);
    }

    return writeLinuxFileClipboardFormats([normalizedPath]);
}

function getAttachmentDragIcon() {
    if (attachmentDragIcon && !attachmentDragIcon.isEmpty()) {
        return attachmentDragIcon;
    }

    const dragIconPath = path.join(app.getAppPath(), 'build', 'icon.png');
    const icon = nativeImage.createFromPath(dragIconPath);
    attachmentDragIcon = icon.isEmpty() ? icon : icon.resize({ width: 32, height: 32 });
    return attachmentDragIcon;
}

async function confirmRendererCanClose(win) {
    try {
        const shouldClose = await win.webContents.executeJavaScript(
            'window.__codexConfirmBeforeClose ? window.__codexConfirmBeforeClose() : true',
            true
        );

        return Boolean(shouldClose);
    } catch (error) {
        console.warn('关闭前确认失败，按直接关闭处理:', error);
        return true;
    }
}

function createWindow() {
    if (mainWindow && !mainWindow.isDestroyed()) {
        if (mainWindow.isMinimized()) {
            mainWindow.restore();
        }
        mainWindow.show();
        mainWindow.focus();
        return mainWindow;
    }

    const win = new BrowserWindow({
        width: 1200,
        height: 800,
        show: false,
        titleBarStyle: process.platform === 'darwin' ? 'hiddenInset' : 'hidden',
        ...(process.platform === 'darwin' ? { frame: false, trafficLightPosition: { x: 14, y: 12 } } : {}),
        icon: getAppIconPath(),
        webPreferences: {
            nodeIntegration: true,
            contextIsolation: false,
            backgroundThrottling: false
        }
    });

    if (process.platform !== 'darwin') {
        win.setMenuBarVisibility(false);
        win.setAutoHideMenuBar(true);
        win.removeMenu();
    }

    const publishWindowState = () => {
        if (!win.isDestroyed()) win.webContents.send('window:state', {
            maximized: win.isMaximized(), fullscreen: win.isFullScreen()
        });
    };
    for (const name of ['maximize', 'unmaximize', 'enter-full-screen', 'leave-full-screen']) {
        win.on(name, publishWindowState);
    }
    win.webContents.on('did-finish-load', publishWindowState);

    if (process.platform === 'linux') {
        win.setIcon(getAppIconPath());
    }

    win.once('ready-to-show', () => {
        if (win.isDestroyed()) return;
        appendStartupLog('window ready-to-show', { elapsedMs: Math.round(process.uptime() * 1000) });
        win.show();
        win.focus();
    });

    setTimeout(() => {
        if (win.isDestroyed() || win.isVisible()) {
            return;
        }

        appendStartupLog('ready-to-show timeout fallback, forcing window visible');
        win.show();
        win.focus();
    }, 5000);

    const indexHtmlPath = path.join(app.getAppPath(), 'index.html');
    win.loadFile(indexHtmlPath).catch((error) => {
        console.error('加载主界面失败:', error);
        appendStartupLog('loadFile failed', error);
        if (!win.isDestroyed()) {
            win.show();
            win.focus();
        }
    });
    win.webContents.on('did-finish-load', () => {
        appendStartupLog('window did-finish-load', { elapsedMs: Math.round(process.uptime() * 1000) });
        flushPendingBundleOpen();
    });
    win.webContents.on('did-fail-load', (_, errorCode, errorDescription, validatedURL) => {
        console.error('主界面加载失败:', {
            errorCode,
            errorDescription,
            validatedURL
        });
        appendStartupLog('did-fail-load', { errorCode, errorDescription, validatedURL });
    });
    win.webContents.on('render-process-gone', (_, details) => {
        console.error('渲染进程异常退出:', details);
        appendStartupLog('render-process-gone', details);
    });
    win.webContents.setWindowOpenHandler(({ url: targetUrl }) => {
        openTargetWithSystem(targetUrl).catch((error) => {
            console.warn('打开新窗口链接失败:', error);
        });

        return { action: 'deny' };
    });

    win.webContents.on('will-navigate', (event, navigationUrl) => {
        if (navigationUrl === win.webContents.getURL()) return;

        event.preventDefault();
        openTargetWithSystem(navigationUrl).catch((error) => {
            console.warn('拦截窗口内导航失败:', error);
        });
    });

    win.on('close', async (event) => {
        if (isQuitting) return;

        event.preventDefault();

        const shouldClose = await confirmRendererCanClose(win);
        if (!shouldClose) {
            return;
        }

        if (appSettings.calendarBackground && calendarTray) {
            win.hide();
        } else {
            win.destroy();
        }
    });

    win.on('closed', () => {
        if (pomodoroBreakWindow && !pomodoroBreakWindow.isDestroyed()) pomodoroBreakWindow.destroy();
        if (mainWindow === win) {
            mainWindow = null;
        }
    });

    // 如果需要调试，可以取消下面这行的注释
    // win.webContents.openDevTools();

    mainWindow = win;
    return win;
}

function normalizeBundlePath(bundlePath) {
    if (!bundlePath) return null;

    let normalizedPath = String(bundlePath).trim();
    if (!normalizedPath) {
        return null;
    }

    if (/^file:/i.test(normalizedPath)) {
        try {
            normalizedPath = fileURLToPath(normalizedPath);
        } catch {
            return null;
        }
    }

    normalizedPath = normalizedPath.replace(/^"(.*)"$/s, '$1').replace(/^'(.*)'$/s, '$1');

    const resolvedPath = path.resolve(normalizedPath);
    if (isValidBundle(resolvedPath)) return resolvedPath;
    try {
        return /\.(md|markdown|mdown|mkd)$/i.test(resolvedPath) && fs.statSync(resolvedPath).isFile() ? resolvedPath : null;
    } catch { return null; }
}

function queueBundleOpen(bundlePath) {
    const normalizedPath = normalizeBundlePath(bundlePath);
    if (!normalizedPath) return false;

    pendingBundlePath = normalizedPath;
    if ((!mainWindow || mainWindow.isDestroyed()) && app.isReady()) {
        createWindow();
    }
    flushPendingBundleOpen();
    return true;
}

function flushPendingBundleOpen() {
    if (!pendingBundlePath || !mainWindow || mainWindow.isDestroyed()) {
        return;
    }

    if (mainWindow.webContents.isLoading()) {
        return;
    }

    if (mainWindow.isMinimized()) {
        mainWindow.restore();
    }

    mainWindow.show();
    mainWindow.focus();
    mainWindow.webContents.send('bundle:openExternal', pendingBundlePath);
}

function getBundlePathFromArgv(argv = []) {
    for (const arg of argv) {
        if (!arg || arg.startsWith('-')) continue;

        const bundlePath = normalizeBundlePath(arg);
        if (bundlePath) {
            return bundlePath;
        }
    }

    return null;
}

ipcMain.handle('dialog:openBundle', async (_, options = {}) => {
    const bundleExtensions = ['kangaroo', 'textbundle'];
    const markdownExtensions = ['md', 'markdown', 'mdown', 'mkd'];
    let properties = ['openFile', 'openDirectory', 'createDirectory'];
    let filters = [{ name: 'Kangaroo / Markdown', extensions: [...bundleExtensions, ...markdownExtensions] }];

    if (options.kind === 'markdown') {
        properties = ['openFile'];
        filters = [{ name: 'Markdown', extensions: markdownExtensions }];
    } else if (options.kind === 'bundle') {
        properties = ['openDirectory', 'createDirectory'];
        filters = [];
    }

    if (process.platform === 'darwin' && options.kind !== 'markdown') {
        properties.push('treatPackageAsDirectory');
    }

    const { canceled, filePaths } = await dialog.showOpenDialog({
        title: options.title || mainI18n.t('选择 Kangaroo 文件夹'),
        buttonLabel: options.buttonLabel || undefined,
        defaultPath: options.defaultPath || undefined,
        properties,
        filters
    });

    if (canceled || filePaths.length === 0) return null;

    return filePaths[0];
});

ipcMain.handle('dialog:openWorkspaceFolder', async () => {
    const { canceled, filePaths } = await dialog.showOpenDialog({
        title: mainI18n.t('选择笔记工作空间文件夹'),
        properties: ['openDirectory', 'createDirectory']
    });

    if (canceled || !filePaths.length) return null;
    return filePaths[0];
});

ipcMain.handle('dialog:selectMarkdownImportSource', async () => {
    const { canceled, filePaths } = await dialog.showOpenDialog({
        title: mainI18n.t('选择要导入的 Markdown 文件夹'),
        properties: ['openDirectory']
    });

    if (canceled || !filePaths.length) return null;
    return filePaths[0];
});

ipcMain.handle('dialog:selectTextBundleImportSource', async () => {
    const properties = ['openDirectory', 'multiSelections'];

    if (process.platform === 'darwin') {
        properties.push('treatPackageAsDirectory');
    }

    const { canceled, filePaths } = await dialog.showOpenDialog({
        title: mainI18n.t('选择要导入的 textbundle 文件夹'),
        properties
    });

    if (canceled || !filePaths.length) return null;

    return Array.from(new Set(filePaths.map(bundlePath => path.resolve(bundlePath))));
});

ipcMain.handle('dialog:selectMarkdownImportTarget', async (_, options = {}) => {
    const { canceled, filePaths } = await dialog.showOpenDialog({
        title: mainI18n.t('选择导入目标文件夹'),
        defaultPath: options.defaultPath || undefined,
        properties: ['openDirectory', 'createDirectory']
    });

    if (canceled || !filePaths.length) return null;
    return filePaths[0];
});

ipcMain.handle('dialog:openFolder', async (_, options = {}) => {
    const { canceled, filePaths } = await dialog.showOpenDialog({
        title: options.title || mainI18n.t('选择文件夹'),
        buttonLabel: options.buttonLabel || undefined,
        defaultPath: options.defaultPath || undefined,
        properties: ['openDirectory', 'createDirectory']
    });

    if (canceled || !filePaths.length) return null;
    return filePaths[0];
});

async function stageDroppedFile(sourcePath) {
    const temporaryDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'kangaroo-drop-'));
    const targetPath = path.join(temporaryDir, path.basename(sourcePath));
    try {
        await pipeline(fs.createReadStream(sourcePath), fs.createWriteStream(targetPath));
        return targetPath;
    } catch (error) {
        await fs.promises.rm(temporaryDir, { recursive: true, force: true }).catch(() => {});
        throw error;
    }
}

ipcMain.handle('attachment:stageWeChatDrop', async (_, sourcePath) => {
    if (process.platform !== 'darwin' || typeof sourcePath !== 'string' || !path.isAbsolute(sourcePath)) return;
    const containers = path.join(os.homedir(), 'Library', 'Containers');
    const [container, ...segments] = path.relative(containers, sourcePath).split(path.sep);
    if (container.toLowerCase() !== 'com.tencent.xinwechat' || !segments.length) return;

    try {
        return { filePath: await stageDroppedFile(sourcePath) };
    } catch (error) {
        if (error.path === sourcePath) {
            if (error.code === 'ENOENT') {
                return { errorMessage: mainI18n.t('微信临时文件已失效。请在微信中重新打开附件后再拖入。') };
            }
            if (['EPERM', 'EACCES'].includes(error.code)) {
                return { errorMessage: mainI18n.t('macOS 无法读取微信附件。请在“隐私与安全性”中检查 Kangaroo 对微信数据的访问权限。若已开启“完全磁盘访问权限”，更新后旧授权可能失效，请移除旧条目，重新添加当前 Kangaroo 并重启应用。') };
            }
        }
        throw error;
    }
});

ipcMain.handle('dialog:createWorkspaceFolder', async (_, options = {}) => {
    const defaultPath = options.defaultPath || mainI18n.t('新建文件夹');
    const { canceled, filePath } = await dialog.showSaveDialog({
        title: mainI18n.t('新建文件夹'),
        defaultPath,
        buttonLabel: mainI18n.t('创建文件夹'),
        properties: ['createDirectory', 'showOverwriteConfirmation']
    });

    if (canceled || !filePath) return null;
    return filePath;
});

ipcMain.handle('dialog:renameWorkspaceFolder', async (_, options = {}) => {
    const defaultPath = options.defaultPath || mainI18n.t('新建文件夹');
    const { canceled, filePath } = await dialog.showSaveDialog({
        title: mainI18n.t('重命名文件夹'),
        defaultPath,
        buttonLabel: mainI18n.t('确认命名'),
        properties: ['showOverwriteConfirmation']
    });

    if (canceled || !filePath) return null;
    return filePath;
});

ipcMain.handle('dialog:renameAttachmentPath', async (event, options = {}) => {
    const defaultPath = options.defaultPath || '';
    const isDirectory = Boolean(options.isDirectory);
    const ownerWindow = BrowserWindow.fromWebContents(event.sender) || BrowserWindow.getFocusedWindow() || mainWindow || undefined;
    const { canceled, filePath } = await dialog.showSaveDialog(ownerWindow, {
        title: isDirectory ? mainI18n.t('重命名文件夹附件') : mainI18n.t('重命名文件附件'),
        defaultPath,
        buttonLabel: mainI18n.t('确认重命名'),
        properties: ['showOverwriteConfirmation']
    });

    if (canceled || !filePath) return null;
    return filePath;
});

ipcMain.handle('dialog:createBundle', async (_, options = {}) => {
    const ownerWindow = BrowserWindow.getFocusedWindow() || mainWindow || undefined;
    const { canceled, filePath } = await dialog.showSaveDialog(ownerWindow, {
        title: mainI18n.t('新建 Kangaroo 文档'),
        defaultPath: options.defaultPath || `${mainI18n.t('未命名文档')}${DEFAULT_BUNDLE_EXTENSION}`,
        buttonLabel: mainI18n.t('创建'),
        filters: [
            { name: 'Kangaroo', extensions: ['kangaroo', 'textbundle'] }
        ]
    });

    if (canceled || !filePath) return null;

    return normalizeBundleSavePath(filePath);
});

ipcMain.handle('dialog:saveBundleAs', async (_, options = {}) => {
    const ownerWindow = BrowserWindow.getFocusedWindow() || mainWindow || undefined;
    const { canceled, filePath } = await dialog.showSaveDialog(ownerWindow, {
        title: mainI18n.t('另存为 Kangaroo 文档'),
        defaultPath: options.defaultPath || `${mainI18n.t('未命名文档')}${DEFAULT_BUNDLE_EXTENSION}`,
        buttonLabel: mainI18n.t('保存'),
        filters: [
            { name: 'Kangaroo', extensions: ['kangaroo', 'textbundle'] }
        ]
    });

    if (canceled || !filePath) return null;

    return normalizeBundleSavePath(filePath);
});

ipcMain.handle('dialog:saveMarkdownAs', async (_, options = {}) => {
    const ownerWindow = BrowserWindow.getFocusedWindow() || mainWindow || undefined;
    const { canceled, filePath } = await dialog.showSaveDialog(ownerWindow, {
        title: mainI18n.t('另存为 Markdown'), defaultPath: options.defaultPath,
        filters: [{ name: 'Markdown', extensions: ['md', 'markdown', 'mdown', 'mkd'] }],
        properties: ['showOverwriteConfirmation', 'createDirectory']
    });
    if (canceled || !filePath) return null;
    return /\.(md|markdown|mdown|mkd)$/i.test(filePath) ? filePath : `${filePath}.md`;
});

ipcMain.handle('dialog:chooseTextBundleImport', async (_, options = {}) => {
    const { response } = await dialog.showMessageBox({
        type: 'question',
        title: mainI18n.t('TextBundle 已发生变化'),
        message: mainI18n.t('外部 TextBundle 的内容已发生变化。'),
        detail: `${String(options.sourceName || '')}\n${mainI18n.t('请选择打开已有文档，或重新导入为新的 Kangaroo 文档。')}\n${String(options.existingName || '')}`,
        buttons: [mainI18n.t('打开已有文档'), mainI18n.t('重新导入'), mainI18n.t('取消')],
        defaultId: 0,
        cancelId: 2,
        noLink: true
    });
    return ['existing', 'import', 'cancel'][response] || 'cancel';
});

ipcMain.handle('dialog:saveHtmlExport', async (_, options = {}) => {
    const ownerWindow = BrowserWindow.getFocusedWindow() || mainWindow || undefined;
    const defaultPath = options.defaultPath || `${mainI18n.t('未命名文档')}.html`;
    const { canceled, filePath } = await dialog.showSaveDialog(ownerWindow, {
        title: mainI18n.t('导出 HTML'),
        defaultPath,
        buttonLabel: mainI18n.t('导出'),
        filters: [
            { name: 'HTML', extensions: ['html', 'htm'] }
        ]
    });

    if (canceled || !filePath) return null;

    const extension = path.extname(filePath).toLowerCase();
    if (extension === '.html' || extension === '.htm') {
        return filePath;
    }

    return `${filePath}.html`;
});

ipcMain.handle('dialog:savePdfExport', async (_, options = {}) => {
    const ownerWindow = BrowserWindow.getFocusedWindow() || mainWindow || undefined;
    const { canceled, filePath } = await dialog.showSaveDialog(ownerWindow, {
        title: mainI18n.t('导出 PDF'),
        defaultPath: options.defaultPath || `${mainI18n.t('未命名文档')}.pdf`,
        buttonLabel: mainI18n.t('导出'),
        filters: [{ name: 'PDF', extensions: ['pdf'] }]
    });
    if (canceled || !filePath) return null;
    return path.extname(filePath).toLowerCase() === '.pdf' ? filePath : `${filePath}.pdf`;
});

ipcMain.handle('export:pdf', async (_, options = {}) => {
    const targetPath = String(options.targetPath || '');
    if (!path.isAbsolute(targetPath) || path.extname(targetPath).toLowerCase() !== '.pdf' || typeof options.html !== 'string') {
        throw new Error(mainI18n.t('PDF 导出参数无效。'));
    }
    const pdfWindow = new BrowserWindow({
        show: false,
        width: 794,
        height: 1123,
        webPreferences: { nodeIntegration: false, contextIsolation: true, sandbox: true }
    });
    const temporaryPath = path.join(path.dirname(targetPath), `.${path.basename(targetPath)}.${crypto.randomBytes(8).toString('hex')}.tmp`);
    let renderDirectory = '';
    try {
        renderDirectory = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'kangaroo-pdf-'));
        const renderPath = path.join(renderDirectory, 'document.html');
        await fs.promises.writeFile(renderPath, options.html, { mode: 0o600 });
        pdfWindow.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
        await pdfWindow.loadFile(renderPath);
        await pdfWindow.webContents.executeJavaScript(`Promise.race([
            Promise.all([document.fonts.ready, ...Array.from(document.images, image =>
                image.complete ? Promise.resolve() : new Promise(resolve => {
                    image.addEventListener('load', resolve, { once: true });
                    image.addEventListener('error', resolve, { once: true });
                }))]),
            new Promise(resolve => setTimeout(resolve, 10000))
        ]).then(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))`);
        const pdf = await pdfWindow.webContents.printToPDF({ printBackground: true, preferCSSPageSize: true });
        await fs.promises.writeFile(temporaryPath, pdf, { flag: 'wx' });
        await fs.promises.rename(temporaryPath, targetPath);
        return true;
    } finally {
        await fs.promises.unlink(temporaryPath).catch(() => {});
        if (!pdfWindow.isDestroyed()) pdfWindow.destroy();
        if (renderDirectory) await fs.promises.rm(renderDirectory, { recursive: true, force: true }).catch(() => {});
    }
});

ipcMain.handle('dialog:confirmUnsavedChanges', async (_, options = {}) => {
    const { actionLabel = mainI18n.t('继续当前操作'), canSave = true } = options;

    const buttons = canSave
        ? [mainI18n.t('保存'), mainI18n.t('不保存'), mainI18n.t('取消')]
        : [mainI18n.t('不保存'), mainI18n.t('取消')];

    const { response } = await dialog.showMessageBox({
        type: 'warning',
        buttons,
        defaultId: 0,
        cancelId: buttons.length - 1,
        title: mainI18n.t('未保存内容'),
        message: `${mainI18n.t('当前内容尚未保存，确定要')}${actionLabel}${mainI18n.t('吗？')}`,
        detail: canSave ? mainI18n.t('你可以先保存更改，也可以不保存继续。') : mainI18n.t('当前内容还没有可保存的位置，只能选择不保存或取消。'),
        noLink: true
    });

    if (canSave) {
        return ['save', 'discard', 'cancel'][response] || 'cancel';
    }

    return ['discard', 'cancel'][response] || 'cancel';
});

ipcMain.handle('dialog:confirmDeleteAttachmentEntry', async (_, options = {}) => {
    const {
        entryName = mainI18n.t('该附件'),
        isDirectory = false,
        hasReference = false
    } = options;

    const entryLabel = isDirectory ? mainI18n.t('文件夹') : mainI18n.t('文件');
    const deleteLabel = hasReference
        ? mainI18n.t('删除引用并删除文件')
        : (isDirectory ? mainI18n.t('删除文件夹') : mainI18n.t('删除文件'));
    const referenceOnlyLabel = mainI18n.t('只删除引用');
    const detail = hasReference
        ? (isDirectory
            ? mainI18n.translateText('只删除引用会从正文中移除该文件夹链接，但保留本地文件夹；删除引用并删除文件会把本地文件夹及其中所有内容移到应用回收站。')
            : mainI18n.translateText('只删除引用会从正文中移除该附件链接，但保留本地文件；删除引用并删除文件会把本地文件移到应用回收站。'))
        : (isDirectory
            ? mainI18n.translateText('删除后文件夹及其中所有内容会被移到应用回收站。')
            : mainI18n.translateText('删除后附件文件会被移到应用回收站。'));
    const message = hasReference
        ? (mainI18n.language === 'en'
            ? `This attachment link is still in the document. What do you want to do with “${entryName}”?`
            : `正文中仍有这个附件引用“${entryName}”，要怎么处理？`)
        : (mainI18n.language === 'en'
            ? `Delete the attached ${isDirectory ? 'folder' : 'file'} “${entryName}”?`
            : `是否删除附件${entryLabel}“${entryName}”？`);

    const buttons = hasReference
        ? [referenceOnlyLabel, deleteLabel, mainI18n.t('取消')]
        : [deleteLabel, mainI18n.t('取消')];

    const { response } = await dialog.showMessageBox({
        type: 'warning',
        buttons,
        defaultId: hasReference ? 0 : 1,
        cancelId: buttons.length - 1,
        title: mainI18n.t(isDirectory ? '删除附件文件夹' : '删除附件文件'),
        message,
        detail,
        noLink: true
    });

    if (hasReference) {
        return ['reference', 'both', 'cancel'][response] || 'cancel';
    }

    return ['delete', 'cancel'][response] || 'cancel';
});

ipcMain.handle('dialog:confirmDeleteWorkspaceEntry', async (_, options = {}) => {
    const entryName = options.entryName || mainI18n.t('这个项目');
    const isFolder = Boolean(options.isFolder);
    const buttons = [isFolder ? mainI18n.t('删除文件夹') : mainI18n.t('删除文档'), mainI18n.t('取消')];

    const { response } = await dialog.showMessageBox({
        type: 'warning',
        buttons,
        defaultId: 1,
        cancelId: 1,
        message: mainI18n.language === 'en'
            ? (isFolder ? `Delete folder “${entryName}”?` : `Delete document “${entryName}”?`)
            : (isFolder ? `要删除文件夹“${entryName}”吗？` : `要删除文档“${entryName}”吗？`),
        detail: mainI18n.translateText('删除后会进入应用回收站。'),
        noLink: true
    });

    return response === 0 ? 'delete' : 'cancel';
});

ipcMain.handle('settings:getLanguage', () => appSettings.language);
ipcMain.handle('calendar:getBackground', () => Boolean(appSettings.calendarBackground && calendarTray));
ipcMain.handle('calendar:setBackground', (_event, enabled) => {
    if (enabled && !ensureCalendarTray()) return { ok: false, enabled: false };
    appSettings.calendarBackground = Boolean(enabled);
    if (!enabled && calendarTray) { calendarTray.destroy(); calendarTray = null; }
    saveAppSettings();
    return { ok: true, enabled: appSettings.calendarBackground };
});
ipcMain.handle('calendar:notify', (_event, payload = {}) => {
    if (!Notification.isSupported()) return false;
    const notification = new Notification({ title: String(payload.title || mainI18n.t('待办提醒')).slice(0, 150), body: String(payload.body || '').slice(0, 500) });
    calendarNotifications.add(notification);
    notification.on('close', () => calendarNotifications.delete(notification));
    notification.on('click', () => {
        const win = createWindow();
        win.show(); win.focus();
        win.webContents.send('calendar:notification-click', { key: String(payload.key || '') });
        calendarNotifications.delete(notification);
    });
    notification.show();
    return true;
});

function getWorkspaceTodoWorkerScriptPath() {
    const appPath = app.getAppPath();
    const packedPath = path.join(__dirname, 'workspace-todo-worker.js');
    if (app.isPackaged && appPath.endsWith('.asar')) {
        const unpackedPath = path.join(path.dirname(appPath), 'app.asar.unpacked', 'workspace-todo-worker.js');
        if (fs.existsSync(unpackedPath)) {
            return unpackedPath;
        }
    }
    return packedPath;
}

function rejectAllWorkspaceTodoWorkerRequests(error) {
    for (const [, pending] of workspaceTodoWorkerRequests.entries()) {
        if (pending.timer) {
            clearTimeout(pending.timer);
        }
        pending.reject(error);
    }
    workspaceTodoWorkerRequests.clear();
}

function disposeWorkspaceTodoWorker({ disable = false } = {}) {
    workspaceTodoWorkerGeneration += 1;
    rejectAllWorkspaceTodoWorkerRequests(new Error('Workspace todo worker disposed'));

    const worker = workspaceTodoWorker;
    workspaceTodoWorker = null;
    workspaceTodoWorkerRoot = null;

    if (worker) {
        try {
            worker.postMessage({
                requestId: `shutdown:${Date.now()}`,
                type: 'shutdown',
                payload: {}
            });
        } catch {
            // Ignore shutdown message failures.
        }

        setTimeout(() => {
            try {
                worker.terminate();
            } catch {
                // Ignore termination failures.
            }
        }, 250);
    }

    if (disable) {
        appendStartupLog('workspace todo worker disabled');
    }
}

function ensureWorkspaceTodoWorker(rootPath) {
    if (!rootPath || !NodeWorker) {
        return null;
    }

    const normalizedRoot = path.resolve(rootPath);
    if (workspaceTodoWorker && workspaceTodoWorkerRoot === normalizedRoot) {
        return workspaceTodoWorker;
    }

    disposeWorkspaceTodoWorker();

    try {
        const workerPath = getWorkspaceTodoWorkerScriptPath();
        const worker = new NodeWorker(workerPath, {
            workerData: {
                databasePath: ensureWorkspaceIndexDatabasePath(normalizedRoot)
            }
        });
        workspaceTodoWorker = worker;
        workspaceTodoWorkerRoot = normalizedRoot;
        workspaceTodoWorkerGeneration += 1;

        worker.on('message', (message = {}) => {
            const requestId = String(message.requestId || '');
            const pending = workspaceTodoWorkerRequests.get(requestId);
            if (!pending) return;

            workspaceTodoWorkerRequests.delete(requestId);
            if (pending.timer) {
                clearTimeout(pending.timer);
            }

            if (pending.rootPath !== workspaceTodoWorkerRoot || pending.generation !== workspaceTodoWorkerGeneration) {
                pending.reject(new Error('Stale workspace todo worker response'));
                return;
            }

            if (message.ok) {
                pending.resolve(message.result || {});
            } else {
                pending.reject(new Error(message.error || 'Workspace todo worker request failed'));
            }
        });

        worker.on('error', (error) => {
            appendStartupLog('workspace todo worker error', error);
            if (workspaceTodoWorker === worker) {
                disposeWorkspaceTodoWorker();
            }
        });

        worker.on('exit', (code) => {
            if (workspaceTodoWorker === worker) {
                workspaceTodoWorker = null;
                workspaceTodoWorkerRoot = null;
                if (code !== 0) {
                    rejectAllWorkspaceTodoWorkerRequests(new Error(`Workspace todo worker exited with code ${code}`));
                }
            }
        });

        return worker;
    } catch (error) {
        appendStartupLog('unable to start workspace todo worker', error);
        return null;
    }
}

function requestWorkspaceTodoWorker(type, payload = {}, options = {}) {
    const rootPath = payload.rootPath;
    const worker = ensureWorkspaceTodoWorker(rootPath);
    if (!worker || !rootPath) {
        return Promise.reject(new Error('Workspace todo worker is unavailable'));
    }

    const normalizedRoot = path.resolve(rootPath);
    const requestId = `main-todo-worker:${Date.now()}:${++workspaceTodoWorkerRequestId}`;
    const generation = workspaceTodoWorkerGeneration;
    const timeoutMs = Math.max(1000, Number(options.timeoutMs || 15000) || 15000);

    return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
            workspaceTodoWorkerRequests.delete(requestId);
            reject(new Error(`Workspace todo worker ${type} timed out`));
        }, timeoutMs);

        workspaceTodoWorkerRequests.set(requestId, {
            resolve,
            reject,
            timer,
            rootPath: normalizedRoot,
            generation
        });

        try {
            worker.postMessage({
                requestId,
                type,
                payload: {
                    ...payload,
                    rootPath: normalizedRoot
                }
            });
        } catch (error) {
            clearTimeout(timer);
            workspaceTodoWorkerRequests.delete(requestId);
            reject(error);
        }
    });
}

ipcMain.handle('workspaceTodoWorker:ensure', async (_, rootPath) => {
    const worker = ensureWorkspaceTodoWorker(rootPath);
    return {
        ok: Boolean(worker),
        rootPath: workspaceTodoWorkerRoot
    };
});

ipcMain.handle('workspaceTodoWorker:request', async (_, request = {}) => {
    return await requestWorkspaceTodoWorker(
        String(request.type || ''),
        request.payload && typeof request.payload === 'object' ? request.payload : {},
        { timeoutMs: request.timeoutMs }
    );
});

ipcMain.handle('workspaceTodoWorker:dispose', async () => {
    disposeWorkspaceTodoWorker();
    return { ok: true };
});

ipcMain.handle('cache:getPdfPreviewCacheDir', () => {
    const cacheDir = path.join(app.getPath('userData'), PDF_PREVIEW_CACHE_DIR);
    fs.mkdirSync(cacheDir, { recursive: true });
    return cacheDir;
});

ipcMain.on('cache:getPdfPreviewCacheDirSync', (event) => {
    const cacheDir = path.join(app.getPath('userData'), PDF_PREVIEW_CACHE_DIR);
    fs.mkdirSync(cacheDir, { recursive: true });
    event.returnValue = cacheDir;
});

ipcMain.on('cache:getWorkspaceIndexDatabasePathSync', (event, rootPath) => {
    try {
        event.returnValue = ensureWorkspaceIndexDatabasePath(rootPath);
    } catch (error) {
        appendStartupLog('workspace index path resolution failed', error);
        event.returnValue = '';
    }
});

ipcMain.on('settings:getLanguageSync', (event) => {
    event.returnValue = appSettings.language;
});

ipcMain.handle('settings:setLanguage', async (_, language) => {
    return setAppLanguage(language);
});

ipcMain.on('dialog:showAlertSync', (event, payload = {}) => {
    const message = mainI18n.translateText(String(payload.message || ''));
    dialog.showMessageBoxSync({
        type: 'info',
        buttons: [mainI18n.t('确定')],
        defaultId: 0,
        cancelId: 0,
        title: String(payload.title || app.name || 'Kangaroo'),
        message,
        noLink: true
    });
    event.returnValue = true;
});

ipcMain.on('dialog:confirmSync', (event, payload = {}) => {
    const message = mainI18n.translateText(String(payload.message || ''));
    const response = dialog.showMessageBoxSync({
        type: 'question',
        buttons: [mainI18n.t('确定'), mainI18n.t('取消')],
        defaultId: 0,
        cancelId: 1,
        title: String(payload.title || app.name || 'Kangaroo'),
        message,
        noLink: true
    });
    event.returnValue = response === 0;
});

ipcMain.handle('shell:openLinkTarget', async (_, target) => {
    return openTargetWithSystem(target);
});

ipcMain.handle('shell:previewLinkTarget', async (_, target) => {
    if (process.platform !== 'darwin') {
        return { ok: false, error: mainI18n.translateText('仅 macOS 支持预览。') };
    }

    const normalizedTarget = normalizeOpenTarget(target);
    if (!normalizedTarget || normalizedTarget.type !== 'path' || !normalizedTarget.value) {
        return { ok: false, error: mainI18n.translateText('无效的文件目标。') };
    }

    if (!fs.existsSync(normalizedTarget.value)) {
        return { ok: false, error: `${mainI18n.translateText('目标不存在：')}${normalizedTarget.value}` };
    }

    try {
        const child = spawn('/usr/bin/qlmanage', ['-p', normalizedTarget.value], {
            detached: true,
            stdio: 'ignore'
        });
        child.unref();
        return { ok: true };
    } catch (error) {
        return { ok: false, error: error.message || mainI18n.translateText('预览失败。') };
    }
});

ipcMain.handle('shell:revealLinkTarget', async (_, target) => {
    const normalizedTarget = normalizeOpenTarget(target);
    if (!normalizedTarget || normalizedTarget.type !== 'path' || !normalizedTarget.value) {
        return { ok: false, error: mainI18n.translateText('无效的文件目标。') };
    }

    if (!fs.existsSync(normalizedTarget.value)) {
        return { ok: false, error: `${mainI18n.translateText('目标不存在：')}${normalizedTarget.value}` };
    }

    shell.showItemInFolder(normalizedTarget.value);
    return { ok: true };
});

ipcMain.handle('shell:trashPath', async (_, target) => {
    const normalizedTarget = normalizeOpenTarget(target);
    if (!normalizedTarget || normalizedTarget.type !== 'path' || !normalizedTarget.value) {
        return { ok: false, error: mainI18n.translateText('无效的文件目标。') };
    }

    if (!fs.existsSync(normalizedTarget.value)) {
        return { ok: false, error: `${mainI18n.translateText('目标不存在：')}${normalizedTarget.value}` };
    }

    try {
        await shell.trashItem(normalizedTarget.value);
        return { ok: true };
    } catch (error) {
        return { ok: false, error: error.message };
    }
});

ipcMain.handle('shell:copyFileTarget', async (_, target) => {
    try {
        return await copyPathToSystemClipboard(target);
    } catch (error) {
        return { ok: false, error: error.message || mainI18n.translateText('复制附件失败。') };
    }
});

ipcMain.on('attachment:startDrag', (event, payload = {}) => {
    const targetPath = typeof payload === 'string' ? payload : payload.path;
    if (!targetPath) {
        if (!event.sender.isDestroyed()) event.sender.send('attachment:drag-ended', { id: payload?.id });
        return;
    }

    const normalizedPath = path.resolve(String(targetPath));
    if (!fs.existsSync(normalizedPath)) {
        if (!event.sender.isDestroyed()) event.sender.send('attachment:drag-ended', { id: payload?.id });
        return;
    }

    try {
        event.sender.startDrag({
            file: normalizedPath,
            icon: getAttachmentDragIcon()
        });
    } catch (error) {
        console.warn('启动附件拖拽失败:', error);
    } finally {
        if (!event.sender.isDestroyed()) event.sender.send('attachment:drag-ended', { id: payload?.id });
    }
});

ipcMain.handle('pomodoro:break-show', async (event, payload) => {
    if (!mainWindow || event.sender !== mainWindow.webContents) return false;
    const phase = ['work-complete', 'break', 'break-complete'].includes(payload?.phase) ? payload.phase : 'work-complete';
    pomodoroBreakPayload = { phase, endsAt: Number.isFinite(payload?.endsAt) ? payload.endsAt : null,
        breakMinutes: Math.max(1, Math.min(60, Number(payload?.breakMinutes) || 5)), language: payload?.language === 'en' ? 'en' : 'zh' };
    if (pomodoroBreakWindow && !pomodoroBreakWindow.isDestroyed()) {
        pomodoroBreakWindow.webContents.send('pomodoro:break-state', pomodoroBreakPayload);
        pomodoroBreakWindow.show();
        pomodoroBreakWindow.focus();
        return true;
    }
    const restoreDockAfterBreak = process.platform === 'darwin' && app.dock.isVisible();
    const bounds = screen.getDisplayNearestPoint(screen.getCursorScreenPoint()).bounds;
    const win = new BrowserWindow({ ...bounds, frame: false, show: false, resizable: false, fullscreenable: false,
        skipTaskbar: true, alwaysOnTop: true, backgroundColor: '#f8f2ea',
        webPreferences: { nodeIntegration: true, contextIsolation: false, backgroundThrottling: false } });
    pomodoroBreakWindow = win;
    win.setAlwaysOnTop(true, 'screen-saver');
    if (process.platform === 'darwin') win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
    win.webContents.on('did-finish-load', () => win.webContents.send('pomodoro:break-state', pomodoroBreakPayload));
    win.once('ready-to-show', () => { if (!win.isDestroyed()) { win.show(); win.focus(); } });
    win.on('closed', () => {
        if (pomodoroBreakWindow === win) pomodoroBreakWindow = null;
        if (restoreDockAfterBreak && !isQuitting) {
            app.dock.show().catch(error => console.warn('恢复 Dock 图标失败:', error));
        }
    });
    await win.loadFile(path.join(__dirname, 'pomodoro-break.html'));
    return true;
});

ipcMain.on('pomodoro:break-action', (event, action) => {
    if (!pomodoroBreakWindow || event.sender !== pomodoroBreakWindow.webContents ||
        !['start-break', 'snooze', 'continue', 'stop', 'dismiss'].includes(action)) return;
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('pomodoro:break-action', action);
    if (action !== 'start-break') pomodoroBreakWindow.destroy();
});

ipcMain.handle('window:showAndFocus', async () => {
    const win = createWindow();
    if (!win || win.isDestroyed()) {
        return { ok: false, error: mainI18n.translateText('主窗口不可用。') };
    }

    try {
        if (win.isMinimized()) {
            win.restore();
        }
        win.show();
        win.focus();
        if (process.platform === 'darwin' && app.dock?.bounce) {
            app.dock.bounce('informational');
        } else if (typeof win.flashFrame === 'function') {
            win.flashFrame(true);
            setTimeout(() => {
                try {
                    win.flashFrame(false);
                } catch {
                    // ignore
                }
            }, 1500);
        }
        return { ok: true };
    } catch (error) {
        return { ok: false, error: error.message };
    }
});

const titlebarDrags = new WeakMap();
ipcMain.on('window:titlebarDrag', (event, data = {}) => {
    if (process.platform !== 'darwin') return;
    const win = BrowserWindow.fromWebContents(event.sender);
    if (!win || win.isDestroyed()) return;
    if (data.phase === 'end') { titlebarDrags.delete(win); return; }
    if (!Number.isFinite(data.x) || !Number.isFinite(data.y)) return;
    if (win.isFullScreen() || !win.isMovable()) {
        titlebarDrags.delete(win);
        return;
    }
    if (data.phase === 'start') {
        const [x, y] = win.getPosition();
        titlebarDrags.set(win, { x, y, pointerX: data.x, pointerY: data.y });
    } else if (data.phase === 'move') {
        const start = titlebarDrags.get(win);
        if (!start) return;
        win.setPosition(Math.round(start.x + data.x - start.pointerX),
            Math.round(start.y + data.y - start.pointerY), false);
    }
});
ipcMain.on('window:titlebarDoubleClick', event => {
    if (process.platform !== 'darwin') return;
    const win = BrowserWindow.fromWebContents(event.sender);
    if (!win || win.isDestroyed() || win.isFullScreen()) return;
    const action = systemPreferences.getUserDefault('AppleActionOnDoubleClick', 'string');
    if (action === 'Minimize') win.minimize();
    else if (action !== 'None') {
        if (win.isMaximized()) win.unmaximize(); else win.maximize();
    }
});

ipcMain.handle('window:getState', (event) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    return win && !win.isDestroyed()
        ? { maximized: win.isMaximized(), fullscreen: win.isFullScreen() } : null;
});
ipcMain.handle('window:toggleMaximize', (event) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    if (!win || win.isDestroyed()) return { ok: false };
    if (win.isMaximized()) win.unmaximize(); else win.maximize();
    return { ok: true, maximized: win.isMaximized(), fullscreen: win.isFullScreen() };
});

ipcMain.handle('window:minimize', async (event) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    if (!win || win.isDestroyed()) {
        return { ok: false, error: mainI18n.translateText('主窗口不可用。') };
    }

    try {
        win.minimize();
        return { ok: true };
    } catch (error) {
        return { ok: false, error: error.message || mainI18n.translateText('主窗口不可用。') };
    }
});

ipcMain.handle('window:close', async (event) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    if (!win || win.isDestroyed()) {
        return { ok: false, error: mainI18n.translateText('主窗口不可用。') };
    }

    try {
        win.close();
        return { ok: true };
    } catch (error) {
        return { ok: false, error: error.message || mainI18n.translateText('主窗口不可用。') };
    }
});

ipcMain.handle('dialog:chooseAppForFile', async (_, target) => {
    const normalizedTarget = normalizeOpenTarget(target);
    if (!normalizedTarget || normalizedTarget.type !== 'path' || !normalizedTarget.value) {
        return { ok: false, error: mainI18n.translateText('无效的文件目标。') };
    }

    if (!fs.existsSync(normalizedTarget.value)) {
        return { ok: false, error: `${mainI18n.translateText('目标不存在：')}${normalizedTarget.value}` };
    }

    const dialogOptions = {
        title: mainI18n.t('选择打开目标的应用'),
        properties: ['openFile']
    };

    if (process.platform === 'darwin') {
        dialogOptions.properties = ['openFile', 'openDirectory', 'treatPackageAsDirectory'];
        dialogOptions.filters = [
            { name: mainI18n.t('应用程序'), extensions: ['app'] }
        ];
    }

    const { canceled, filePaths } = await dialog.showOpenDialog(dialogOptions);

    if (canceled || !filePaths.length) {
        return { ok: false, canceled: true };
    }

    const appPath = filePaths[0];

    return await new Promise((resolve) => {
        if (process.platform === 'darwin') {
            execFile('/usr/bin/open', ['-a', appPath, normalizedTarget.value], (error) => {
                if (error) {
                    resolve({ ok: false, error: error.message });
                    return;
                }

                resolve({ ok: true });
            });
            return;
        }

        execFile(appPath, [normalizedTarget.value], (error) => {
            if (error) {
                resolve({ ok: false, error: error.message });
                return;
            }

            resolve({ ok: true });
        });
    });
});

app.on('will-finish-launching', () => {
    app.on('open-file', (event, filePath) => {
        event.preventDefault();
        if (!queueBundleOpen(filePath)) {
            app.whenReady().then(() => dialog.showMessageBox({
                type: 'warning',
                title: APP_NAME,
                message: mainI18n.t('无法打开该文件，请选择有效的 Kangaroo 或 TextBundle 文档。'),
                detail: path.basename(String(filePath || '')),
                buttons: [mainI18n.t('确定')],
                noLink: true
            })).catch(error => console.warn('无法显示打开错误：', error));
        }
    });
});

app.on('second-instance', (_, argv) => {
    const targetBundlePath = getBundlePathFromArgv(argv.slice(1));

    if (targetBundlePath) {
        queueBundleOpen(targetBundlePath);
    } else if (mainWindow && !mainWindow.isDestroyed()) {
        if (mainWindow.isMinimized()) {
            mainWindow.restore();
        }
        mainWindow.show();
        mainWindow.focus();
    } else {
        createWindow();
    }
});

if (hasSingleInstanceLock) {
    app.whenReady()
        .then(() => {
            loadAppSettings();
            if (appSettings.calendarBackground && !ensureCalendarTray()) appSettings.calendarBackground = false;
            appendStartupLog('app.whenReady', {
                platform: process.platform,
                arch: process.arch,
                elapsedMs: Math.round(process.uptime() * 1000),
                appPath: app.getAppPath(),
                exePath: typeof app.getPath === 'function' ? app.getPath('exe') : '',
                argv: process.argv
            });
            buildAppMenu();

            if (process.platform === 'darwin') {
                try {
                    systemPreferences.setUserDefault('ApplePressAndHoldEnabled', 'boolean', false);
                } catch (error) {
                    console.warn('无法关闭 macOS 长按弹音标行为:', error);
                }
            }

            createWindow();
            const startupBundlePath = getBundlePathFromArgv(process.argv.slice(1));
            if (startupBundlePath) {
                queueBundleOpen(startupBundlePath);
            }
        })
        .catch((error) => {
            console.error('应用启动失败:', error);
            appendStartupLog('app.whenReady failed', error);
        });
} else {
    appendStartupLog('requestSingleInstanceLock failed, quitting');
}

ipcMain.handle('bundle:getPendingOpen', () => {
    return pendingBundlePath;
});

ipcMain.handle('bundle:commitFiles', async (_, options = {}) => {
    const committed = await commitBundleFiles(options);
    return {
        manifest: committed.manifest,
        manifestPath: committed.manifestPath,
        documentPath: committed.documentPath,
        markdownPath: committed.markdownPath
    };
});

ipcMain.on('bundle:clearPendingOpen', (_, filePath) => {
    if (!pendingBundlePath) return;

    if (!filePath || path.resolve(filePath) === path.resolve(pendingBundlePath)) {
        pendingBundlePath = null;
    }
});

app.on('before-quit', async (event) => {
    if (isQuitting || isHandlingQuit) return;

    const activeWindow = mainWindow && !mainWindow.isDestroyed()
        ? mainWindow
        : BrowserWindow.getAllWindows()[0];

    if (!activeWindow) {
        disposeWorkspaceTodoWorker();
        isQuitting = true;
        return;
    }

    event.preventDefault();
    isHandlingQuit = true;

    try {
        const shouldQuit = await confirmRendererCanClose(activeWindow);
        if (!shouldQuit) {
            return;
        }

        isQuitting = true;
        disposeWorkspaceTodoWorker();
        app.quit();
    } finally {
        isHandlingQuit = false;
    }
});

app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) {
        createWindow();
        return;
    }

    if (mainWindow && !mainWindow.isDestroyed()) {
        if (mainWindow.isMinimized()) {
            mainWindow.restore();
        }
        mainWindow.show();
        mainWindow.focus();
    }
});

app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit();
});
