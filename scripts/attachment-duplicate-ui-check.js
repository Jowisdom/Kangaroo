const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
if (!process.versions.electron) {
    const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE;
    const result = spawnSync(require('electron'), [__filename], { env, stdio: 'inherit', timeout: 60000 });
    if (result.error) console.error(result.error);
    process.exit(result.status ?? 1);
}
const { app, BrowserWindow } = require('electron');
const root = path.resolve(__dirname, '..');
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'kangaroo-duplicate-ui-'));
app.setPath('userData', path.join(temp, 'profile'));
app.setAppPath(root);
BrowserWindow.prototype.show = () => {};
BrowserWindow.prototype.focus = () => {};
const timer = setTimeout(() => app.exit(1), 55000);
app.once('browser-window-created', (_, win) => {
    win.webContents.setBackgroundThrottling(false);
    win.webContents.once('did-finish-load', async () => {
        try {
            const result = await win.webContents.executeJavaScript(`(async () => {
                const assert=nodeRequire('assert/strict');
                const root=${JSON.stringify(temp)};
                const wait=ms=>new Promise(r=>setTimeout(r,ms));
                async function until(predicate) { for(let i=0;i<300;i++){if(predicate())return;await wait(10);}throw Error('Timed out'); }
                await waitForEditorReady();
                const a=path.join(root,'A.kangaroo'), b=path.join(root,'B.kangaroo');
                for(const bundle of [a,b]) {
                    ensureBundleStructure(bundle);
                    writeBundlePackageToPath(bundle,'sample',{type:'doc',content:[{type:'paragraph',content:[{type:'text',text:'sample'}]}]},null,{title:path.basename(bundle)});
                    fs.writeFileSync(path.join(bundle,'attachments','report.txt'),'original bytes');
                }
                await openBundleFromExternalPath(a,{skipConfirm:true});
                const source=path.join(a,'attachments','report.txt');
                const copies=await Promise.all([copyPathIntoCurrentAttachments(source,null,{forceCopy:true}),copyPathIntoCurrentAttachments(source,null,{forceCopy:true})]);
                const distinct=copies[0].absolutePath!==copies[1].absolutePath;
                assert.ok(distinct,'Concurrent copies reserve distinct paths');
                for(const copy of copies) assert.equal(fs.readFileSync(copy.absolutePath,'utf8'),'original bytes');
                const before=new Set(fs.readdirSync(path.join(a,'attachments')));
                let release,started=false;
                const gate=new Promise(r=>{release=r;});
                const originalCopy=copyFileRobustAsync;
                copyFileRobustAsync=async(...args)=>{started=true;await gate;return originalCopy(...args);};
                const alerts=[];window.alert=message=>alerts.push(String(message));
                const row=document.createElement('div');document.getElementById('attachment-container').appendChild(row);
                showAttachmentContextMenu({clientX:100,clientY:100},{absolutePath:source,element:row});
                document.getElementById('attachment-menu-duplicate').click();
                await until(()=>started);
                assert.equal(await duplicateAttachmentTarget({absolutePath:source}),false,'Repeated commands cannot join an unfinished transaction');
                await openBundleFromExternalPath(b,{skipConfirm:true});
                release();await until(()=>!activeHistoryTransaction);await wait(50);
                copyFileRobustAsync=originalCopy;
                const leftovers=fs.readdirSync(path.join(a,'attachments')).filter(name=>!before.has(name));
                assert.equal(leftovers.length,1,'Sidebar copy creates exactly one file');
                const sidebarCopy=path.join(a,'attachments',leftovers[0]);
                assert.equal(window.editor.editor.state.doc.textContent,'sample','Sidebar copy does not insert a card');
                await undoActiveTabState();assert.equal(fs.existsSync(sidebarCopy),false);
                await redoActiveTabState();assert.equal(fs.readFileSync(sidebarCopy,'utf8'),'original bytes');
                assert.equal(window.currentPath,a,'Document switching is already blocked during a copy transaction');
                assert.equal(fs.readFileSync(source,'utf8'),'original bytes');
                // A copy error must not erase text typed while asynchronous I/O was pending.
                started=false;
                const failureGate=new Promise(r=>{release=r;});
                copyFileRobustAsync=async(...args)=>{started=true;await failureGate;fs.writeFileSync(args[1],'partial bytes');throw Error('Simulated disk error');};
                showAttachmentContextMenu({clientX:100,clientY:100},{absolutePath:source,element:row});
                document.getElementById('attachment-menu-duplicate').click();
                await until(()=>started);
                window.editor.editor.commands.insertContent('typing during copy');
                const typed=window.editor.editor.state.doc.textContent;
                release();await until(()=>!activeHistoryTransaction);await wait(30);
                copyFileRobustAsync=originalCopy;
                const preservedTyping=window.editor.editor.state.doc.textContent===typed;
                assert.ok(preservedTyping,'Copy failure must preserve concurrent typing');
                assert.deepEqual(fs.readdirSync(path.join(a,'attachments')).sort(),[...before,...leftovers].sort(),'Failure removes its reserved filename');
                await undoActiveTabState();assert.equal(window.editor.editor.state.doc.textContent,'sample','Concurrent typing remains undoable');
                await redoActiveTabState();assert.equal(window.editor.editor.state.doc.textContent,typed);
                // External files always copy into this document, including Unicode/escaped names.
                const external=path.join(root,'中文 #100%.txt');fs.writeFileSync(external,'external content');
                assert.equal(await duplicateAttachmentTarget({absolutePath:external}),true);
                assert.equal(fs.readFileSync(path.join(a,'attachments',path.basename(external)),'utf8'),'external content');
                const folder=path.join(root,'资料.v1');fs.mkdirSync(path.join(folder,'nested','empty'),{recursive:true});
                fs.writeFileSync(path.join(folder,'nested','data.txt'),'folder bytes');
                assert.equal(await duplicateAttachmentTarget({absolutePath:folder}),true);
                const folderCopy=path.join(a,'attachments','资料.v1');
                assert.equal(fs.readFileSync(path.join(folderCopy,'nested','data.txt'),'utf8'),'folder bytes');
                assert.ok(fs.statSync(path.join(folderCopy,'nested','empty')).isDirectory());
                await undoActiveTabState();assert.equal(fs.existsSync(folderCopy),false);
                await redoActiveTabState();assert.ok(fs.existsSync(folderCopy));
                await assert.rejects(copyPathIntoCurrentAttachments(a,null,{forceCopy:true}),/自身或子目录/);
                // Exercise real node-view context menus for ordinary, PDF and video cards.
                for(const [type,name,selector] of [
                    ['kangarooAttachment','中文 #100%.txt','[data-kangaroo-attachment]'],
                    ['kangarooPdf','paper.pdf','[data-kangaroo-pdf]'],
                    ['kangarooVideo','clip.mp4','[data-kangaroo-video]']
                ]) {
                    fs.writeFileSync(path.join(a,'attachments',name),'card bytes');
                    window.editor.setDocumentJson({type:'doc',content:[{type,attrs:{href:toMarkdownRelativeLink('attachments/'+name),label:name,id:'original-card',width:480}},{type:'paragraph',content:[{type:'text',text:'after'}]}]});
                    persistActiveTabState();
                    const beforeFiles=new Set(fs.readdirSync(path.join(a,'attachments')));
                    const card=window.editor.getRootElement().querySelector(selector);
                    assert.ok(card,'Card is rendered: '+type);
                    card.dispatchEvent(new MouseEvent('contextmenu',{bubbles:true,cancelable:true,clientX:100,clientY:100}));
                    assert.ok(attachmentContextTarget?.nodeView,'Editor menu retains node view');
                    const target=attachmentContextTarget;hideAttachmentContextMenu();
                    assert.equal(await duplicateAttachmentTarget(target),true,type+' duplicates');
                    const documentJson=window.editor.getDocumentJson();
                    const nodes=documentJson.content.filter(n=>n.type===type);
                    assert.equal(nodes.length,2);assert.notEqual(nodes[1].attrs.id,nodes[0].attrs.id);
                    assert.notEqual(nodes[1].attrs.href,nodes[0].attrs.href);
                    const added=fs.readdirSync(path.join(a,'attachments')).filter(n=>!beforeFiles.has(n));
                    assert.equal(added.length,1);
                    const copyPath=path.resolve(a,fromMarkdownRelativeLink(nodes[1].attrs.href));
                    assert.equal(copyPath,path.join(a,'attachments',added[0]));
                    assert.equal(fs.readFileSync(copyPath,'utf8'),'card bytes');
                    assert.deepEqual(nodes[1].attrs.identity,getAttachmentIdentityForAbsolutePath(copyPath));
                    await undoActiveTabState();assert.equal(fs.existsSync(copyPath),false);
                    assert.equal(window.editor.getDocumentJson().content.filter(n=>n.type===type).length,1);
                    await redoActiveTabState();assert.ok(fs.existsSync(copyPath));
                }
                // A card deleted while copying must stay deleted; the aborted copy is rolled back.
                window.editor.setDocumentJson({type:'doc',content:[{type:'kangarooAttachment',attrs:{href:'attachments/report.txt',label:'report.txt'}}]});
                const card=window.editor.getRootElement().querySelector('[data-kangaroo-attachment]');
                card.dispatchEvent(new MouseEvent('contextmenu',{bubbles:true,cancelable:true,clientX:100,clientY:100}));
                const target=attachmentContextTarget;hideAttachmentContextMenu();
                started=false;const changedGate=new Promise(r=>{release=r;});
                copyFileRobustAsync=async(...args)=>{started=true;await changedGate;return originalCopy(...args);};
                const beforeAbort=fs.readdirSync(path.join(a,'attachments')).sort();
                const operation=duplicateAttachmentTarget(target);await until(()=>started);
                window.editor.editor.commands.setContent({type:'doc',content:[{type:'paragraph',content:[{type:'text',text:'keep my replacement'}]}]});
                release();assert.equal(await operation,false);copyFileRobustAsync=originalCopy;
                assert.equal(window.editor.editor.state.doc.textContent,'keep my replacement');
                assert.deepEqual(fs.readdirSync(path.join(a,'attachments')).sort(),beforeAbort);
                // Stale menus cannot act on a newly activated document.
                showAttachmentContextMenu({clientX:100,clientY:100},{absolutePath:source,element:row});
                const stale=attachmentContextTarget;hideAttachmentContextMenu();
                await openBundleFromExternalPath(b,{skipConfirm:true});
                const beforeStale=fs.readdirSync(path.join(b,'attachments')).sort();
                assert.equal(await duplicateAttachmentTarget(stale),false);
                assert.deepEqual(fs.readdirSync(path.join(b,'attachments')).sort(),beforeStale);
                await openBundleFromExternalPath(a,{skipConfirm:true});
                const linkFolder=path.join(root,'contains-link');fs.mkdirSync(linkFolder);fs.writeFileSync(path.join(linkFolder,'a.txt'),'copied before the link');
                fs.symlinkSync(folder,path.join(linkFolder,'linked'),processRef.platform==='win32'?'junction':'dir');
                assert.equal(await duplicateAttachmentTarget({absolutePath:linkFolder}),false,'Linked content cannot silently disappear from a folder duplicate');
                assert.equal(fs.existsSync(path.join(a,'attachments','contains-link')),false);
                assert.equal(fs.readFileSync(path.join(folder,'nested','data.txt'),'utf8'),'folder bytes');
                return {concurrentCopies:'distinct',typing:'preserved and undoable',editorCards:3,sidebar:'copy/undo/redo',folders:'nested contents and empty directories',guards:'stale menus, repeated clicks, recursive copies, symbolic links',expectedErrors:alerts.length};
            })().catch(error=>({failure:error.stack}))`);
            if (result?.failure) throw Error(result.failure);
            console.log(JSON.stringify(result));
            clearTimeout(timer);win.destroy();app.exit(0);
        } catch(error) { console.error(error);clearTimeout(timer);win.destroy();app.exit(1); }
    });
});
require('../main');
