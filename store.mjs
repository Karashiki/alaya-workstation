import { createHash, randomUUID } from 'node:crypto';
import {
  closeSync, constants, copyFileSync, existsSync, fstatSync, lstatSync, mkdirSync, openSync,
  readFileSync, readSync, readdirSync, realpathSync, renameSync, rmdirSync, rmSync, unlinkSync, writeFileSync, writeSync
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { open } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';

const tables = new Set([
  'projects', 'workers', 'tasks', 'runs', 'messages', 'artifacts', 'approvals', 'meetings', 'events', 'requests', 'deepseek',
  'memories', 'policies', 'templates', 'handovers', 'imageNotes'
]);
const excluded = new Set(['.git', '.svn', 'node_modules', '.venv', '__pycache__']);
// Previous installations may still have browser profiles in the old scratch folder.
export const scratchFolders = Object.freeze(['.alaya-tmp', '.sworld-tmp']);
const archiveExcluded = new Set(['.inputs', ...scratchFolders, '.hg', '.bzr']);
const credentialName = /^(?:\.env(?:\.|$)|\.ssh$|\.aws$|\.npmrc$|\.netrc$|\.git-credentials$|id_(?:rsa|dsa|ecdsa|ed25519)(?:\.|$))|(?:^|[._ -])(?:credentials?|secrets?|passwd|passwords?|(?:api|private)[-_ ]?key|(?:access|refresh)[-_ ]?token)(?:[._ -]|$)|密钥|密码|私钥|\.(?:pem|key|pfx|p12|kdbx|jks|env)$/i;
const browserDirectories = new Set(['default', 'component_crx_cache', 'extensions_crx_cache', 'crashpad']);
const qaBrowserProfile = /^qa-profile(?:-[\w]+)*-(?:edge|chrome|chromium)$/i;
const localStateMarker=1, dataDirectoryMarker=2;
const badComponent = /[\x00-\x1f<>:"|?*]|[. ]$|^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i;
const imageExtensions = new Set(['.png', '.jpg', '.jpeg', '.webp', '.avif', '.gif', '.bmp']);
const projectFolders = ['Resources', 'Employees', 'Shared', 'Deliverables', 'Docs', 'Knowledge', 'Management'];

// Project handover has a deliberately smaller scope than a database backup.
// Connection settings, request receipts and cross-project templates stay local.
export const projectCollections = Object.freeze([
  'projects', 'workers', 'tasks', 'runs', 'messages', 'artifacts', 'approvals',
  'meetings', 'memories', 'policies', 'handovers', 'imageNotes', 'events'
]);
export { allowedName, identifier, workspaceNames, unityCacheFolders, credentialName, baselineProfiles };

function identifier(value) {
  if (typeof value !== 'string' || !/^[a-zA-Z0-9_-]{1,100}$/.test(value) || badComponent.test(value)) {
    throw new Error('无效的记录编号');
  }
  return value;
}

function allowedName(name) {
  return typeof name === 'string' && name.length > 0 && !name.includes('\\') &&
    name.split('/').every(part => part && part !== '.' && part !== '..' && !badComponent.test(part));
}

function within(base, target) {
  const relative = path.relative(base, target);
  return relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative);
}

function infoOrNull(filename) {
  try {
    return lstatSync(filename);
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

function unityCacheFolders(directory, baseline) {
  // Keep ignoring caches if the project version file disappears during a run.
  // lstat also prevents following a ProjectSettings junction to identify Unity.
  if (!baseline.some(([name]) => name === 'ProjectSettings/ProjectVersion.txt')) {
    const settings = path.join(directory, 'ProjectSettings');
    if (!infoOrNull(settings)?.isDirectory()) return;
    const version = infoOrNull(path.join(settings, 'ProjectVersion.txt'));
    if (!version?.isFile() || version.nlink !== 1) return;
  }
  const caches = new Set(['library', 'temp', 'logs', 'obj', 'usersettings']);
  // Initializing Unity must not hide files already tracked at the start.
  for (const [name] of baseline) caches.delete(name.split('/', 1)[0].toLowerCase());
  return caches;
}

function profileMarker(name, directory) {
  const lower=name.toLowerCase();
  if (!directory && lower==='local state') return localStateMarker;
  return directory && (browserDirectories.has(lower) || /^profile \d+$/.test(lower)) ? dataDirectoryMarker : 0;
}

function browserProfile(relative, markers) {
  // Arbitrary Chromium user-data directories contain Local State and a profile/cache.
  // Named QA profiles can still be starting up or shutting down with only one marker.
  return markers===(localStateMarker | dataDirectoryMarker) || (markers!==0 && qaBrowserProfile.test(path.posix.basename(relative)));
}

function workspaceNames(folder, prefix, imagesOnly=false) {
  // Avoid stat/realpath calls on every script, Unity metadata file and build artifact
  // when only collecting pictures. Keep directory and browser-profile markers.
  const names = imagesOnly ? readdirSync(folder,{withFileTypes:true})
    .filter(item=>item.isDirectory() || (item.isFile() && (profileMarker(item.name,false) || fileKind(item.name)==='image')))
    .map(item=>item.name) : readdirSync(folder);
  if (!prefix) return names;
  let markers = 0;
  for (const name of names) {
    if (!profileMarker(name,true) && !profileMarker(name,false)) continue;
    const info = infoOrNull(path.join(folder,name));
    if (info && !info.isSymbolicLink()) markers |= profileMarker(name,info.isDirectory());
  }
  return browserProfile(prefix,markers) ? null : names;
}

// Browser reads share ZIP exclusions and additionally hide likely credentials.
function workspaceEntry(folder, name, mode, unityCaches) {
  const lower = name.toLowerCase();
  if (excluded.has(lower) || !allowedName(name) ||
      (mode !== 'snapshot' && archiveExcluded.has(lower)) ||
      (mode === 'browser' && credentialName.test(name))) return;
  const filename = path.join(folder,name);
  const info = infoOrNull(filename);
  if (!info || info.isSymbolicLink()) return;
  if (info.isDirectory()) {
    if (unityCaches?.has(lower)) return;
  } else if (!info.isFile() || info.nlink !== 1) return;
  // The snapshot reader checks each regular file's canonical path against its
  // open handle. Directory descent and the other readers still check it here.
  if ((mode !== 'snapshot' || info.isDirectory()) && path.relative(filename,realpathSync.native(filename))) return;
  return {filename,info};
}

function baselineProfiles(entries) {
  const omitted=new Set();
  const markers=new Map();
  // Old snapshots may contain a user-data directory that no longer exists on disk.
  for (const [name] of entries) {
    const parts=name.split('/');
    for (let i=1; i<parts.length; i++) {
      const marker=profileMarker(parts[i],i<parts.length-1);
      if (marker) {
        const parent=parts.slice(0,i).join('/');
        markers.set(parent,(markers.get(parent) || 0) | marker);
      }
    }
  }
  for (const [parent,flags] of markers) if (browserProfile(parent,flags)) omitted.add(parent);
  return omitted;
}

// Check each ancestor before descending. In particular, worker-created junctions cannot
// redirect staging or restore writes outside this workspace.
function chain(base, parts, create = true, mkdir = mkdirSync) {
  let current = base;
  for (const part of parts) {
    if (!allowedName(part) || part.includes('/')) throw new Error('无效的本地目录');
    current = path.join(current, part);
    const info = infoOrNull(current);
    if (info) {
      if (!info.isDirectory() || info.isSymbolicLink() || !within(base, realpathSync(current))) {
        throw new Error('工作目录包含不受支持的链接或文件');
      }
    } else if (create) {
      mkdir(current);
    } else {
      throw Object.assign(new Error('本地目录不存在'),{code:'ENOENT'});
    }
  }
  return current;
}

function fileKind(name) {
  const extension = path.extname(name).toLowerCase();
  if (imageExtensions.has(extension) || extension === '.svg') return 'image';
  if (['.htm', '.html'].includes(extension)) return 'html';
  if (['.mp4', '.webm', '.mov'].includes(extension)) return 'video';
  if (['.m4a', '.mp3', '.wav', '.ogg'].includes(extension)) return 'audio';
  if (extension === '.pdf') return 'document';
  if (/^\.(md|txt|csv|tsv|json|js|ts|css|yml|yaml|xml|py|cs|toml|ini|log)$/.test(extension)) return 'text';
  return 'file';
}

function writeSnapshot(source, destinationRoot, relativeName) {
  if (!allowedName(relativeName)) throw new Error('无效的快照路径');
  const parts = relativeName.split('/');
  const filename = parts.pop();
  const directory = chain(destinationRoot, parts);
  const destination = path.join(directory, filename);
  const existing = infoOrNull(destination);
  if (existing && (existing.isSymbolicLink() || !existing.isFile() || existing.nlink !== 1)) {
    throw new Error('无法写入链接或特殊文件');
  }
  const temp = path.join(directory, '.alaya-' + randomUUID() + '.tmp');
  try {
    copyFileSync(source, temp);
    renameSync(temp, destination);
  } finally {
    rmSync(temp, { force: true });
  }
  return destination;
}

function lockDirectory(root) {
  // Keep one writer/scheduler per data directory. SQLite releases this OS-backed
  // exclusive lock immediately if the process terminates unexpectedly.
  const lock = new DatabaseSync(path.join(root, 'instance.lock.sqlite'));
  try {
    lock.exec('PRAGMA busy_timeout = 0; BEGIN EXCLUSIVE');
  } catch (error) {
    lock.close();
    if (error.errcode === 5 || error.errcode === 6) {
      throw Object.assign(new Error('此数据目录已有工作站正在运行，请打开现有工作站或选择其他数据目录'), { code: 'STUDIO_RUNNING' });
    }
    throw error;
  }
  return lock;
}

export function isStoreInUse(dataDir) {
  if (!existsSync(path.join(dataDir, 'instance.lock.sqlite'))) return false;
  try { lockDirectory(dataDir).close(); return false; }
  catch (error) { if (error.code === 'STUDIO_RUNNING') return true; throw error; }
}

export function createStore(dataDir) {
  mkdirSync(dataDir, { recursive: true });
  const root = realpathSync.native(dataDir);
  const lock = lockDirectory(root);
  let db;
  try {
    db = new DatabaseSync(path.join(root, 'studio.sqlite'));
    const store = openRecords(root, db);
    let closed = false;
    return { ...store, close() {
      if (closed) return;
      closed = true;
      try { db.close(); } finally { lock.close(); }
    } };
  } catch (error) {
    try { db?.close(); } finally { lock.close(); }
    throw error;
  }
}

function openRecords(root, db) {
  const blobs = chain(root, ['blobs']);
  // Each standalone ALAYA_DATA_DIR has its own project tree. In the standard
  // layout only system data lives under .studio.
  const standard = path.basename(root).toLowerCase() === '.studio';
  const projectsRoot = path.join(standard ? path.dirname(root) : root, 'Projects');
  db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL; PRAGMA busy_timeout = 3000;');
  db.exec(`CREATE TABLE IF NOT EXISTS records (
    collection TEXT NOT NULL, id TEXT NOT NULL, data TEXT NOT NULL,
    PRIMARY KEY(collection,id)
  );
  CREATE INDEX IF NOT EXISTS queued_runs ON records(collection)
    WHERE collection='runs' AND json_extract(data,'$.status')='queued';
  CREATE TABLE IF NOT EXISTS snapshots (
    run TEXT PRIMARY KEY, baseline TEXT NOT NULL, manifest TEXT, runtimeDirs TEXT NOT NULL DEFAULT '[]'
  );
  CREATE TABLE IF NOT EXISTS interrupted_snapshots (
    run TEXT PRIMARY KEY, manifest TEXT NOT NULL
  );`);
  if (!db.prepare('PRAGMA table_info(snapshots)').all().some(column => column.name==='runtimeDirs')) {
    db.exec("ALTER TABLE snapshots ADD COLUMN runtimeDirs TEXT NOT NULL DEFAULT '[]'");
  }
  const rowsQuery = db.prepare('SELECT data FROM records WHERE collection=? ORDER BY rowid');
  const queuedRunsQuery = db.prepare("SELECT data FROM records WHERE collection='runs' AND json_extract(data,'$.status')='queued' ORDER BY rowid");
  const recentEventsQuery = db.prepare("SELECT data FROM records WHERE collection='events' ORDER BY rowid DESC LIMIT 400");
  const getQuery = db.prepare('SELECT data FROM records WHERE collection=? AND id=?');
  const insertQuery = db.prepare('INSERT INTO records(collection,id,data) VALUES(?,?,?)');
  const updateQuery = db.prepare('UPDATE records SET data=? WHERE collection=? AND id=?');
  const snapshotQuery = db.prepare('SELECT baseline,manifest,runtimeDirs FROM snapshots WHERE run=?');
  const highestNumber = db.prepare("SELECT MAX(CAST(json_extract(data,'$.employeeNo') AS INTEGER)) AS n FROM records WHERE collection='workers'");
  let sequence = 0;
  const created = [];
  let depth = 0;
  let versions = new Map(), nextVersion = 0;
  let runView;

  // Versions only live for this store instance. Each savepoint restores its own
  // version map on rollback. Never issue a previously observed version again.
  function collectionRevision(name) {
    return name===undefined ? Math.max(0,...versions.values()) : versions.get(table(name)) || 0;
  }
  function changed(name,record) {
    versions.set(name,++nextVersion);
    // Keep committed JSON semantics and detach nested fields from the caller.
    // The next poll need not read even the active run's full prompt again.
    if (name==='runs' && runView) runView.set(record.id, JSON.parse(JSON.stringify(desktopRun(record))));
  }

  function recentEvents() {
    return recentEventsQuery.all().reverse().map(row=>JSON.parse(row.data));
  }

  function desktopRun({prompt,hostRetryNote,sentImageHashes,...run}) {
    if(run.failureKind==='timeout' && run.progressCount===undefined) run.progressCount=progressFiles(run).length;
    // Only a taskless conversation may need a fallback queue title. Meeting
    // prompts can contain the entire transcript, repeated for every turn.
    if (!run.roomId && !run.meetingId && !run.taskId && !run.displayPrompt && typeof prompt==='string') {
      run.displayPrompt=prompt.slice(0,120);
    }
    return run;
  }

  function desktopRuns() {
    // Cache only compact rows. An activity update should never parse every
    // past run's full execution context again.
    if (!runView) {
      const records = new Map();
      for (const row of rowsQuery.iterate('runs')) {
        const run=desktopRun(JSON.parse(row.data));
        records.set(run.id,run);
      }
      runView=records;
    }
    const result=structuredClone([...runView.values()]);
    const retries=new Map(result.filter(r=>r.retriedBy).map(r=>[r.retriedBy,r]));
    for(const r of result) {
      const prev=retries.get(r.id);
      if(prev && prev.projectId===r.projectId && prev.workerId===r.workerId) r.retryOf=prev.id;
    }
    return result;
  }

  // A single action can include several employees and a request receipt.
  // Roll back only entries created here, and never recursively remove a tree.
  function rememberCreated(filename, backup) {
    if (depth) created.push({filename, stat:lstatSync(filename,{bigint:true}), backup});
  }
  function createFolder(dirname) {
    mkdirSync(dirname);
    rememberCreated(dirname);
  }
  function undoCreated(start) {
    while (created.length > start) {
      const {filename,stat,backup} = created.pop();
      try {
        const current = lstatSync(filename,{bigint:true});
        if (current.ino !== stat.ino || current.dev !== stat.dev || current.isSymbolicLink() ||
            path.relative(filename,realpathSync.native(filename))) continue;
        if (stat.isDirectory()) rmdirSync(filename);
        else if (stat.isFile() && current.mtimeNs === stat.mtimeNs) {
          if (backup) renameSync(backup,filename);
          else unlinkSync(filename);
        }
      } catch { /* An occupied, removed or replaced entry is left alone. */ }
    }
  }

  function table(name) {
    if (!tables.has(name)) throw new Error('无效的数据表');
    return name;
  }
  function rows(name) {
    return rowsQuery.all(table(name)).map(row => JSON.parse(row.data));
  }
  function queuedRuns() {
    return queuedRunsQuery.all().map(row => JSON.parse(row.data));
  }
  function get(name, id) {
    const result = getQuery.get(table(name), identifier(id));
    return result ? JSON.parse(result.data) : null;
  }
  function add(name, fields = {}) {
    const record = { ...fields, id: identifier(fields.id ?? randomUUID()), createdAt: fields.createdAt ?? new Date().toISOString() };
    insertQuery.run(table(name), record.id, JSON.stringify(record));
    changed(name,record);
    return record;
  }
  function patch(name, id, fields) {
    const current = get(name, id);
    if (!current) throw new Error('记录不存在');
    const next = { ...current, ...fields, id: current.id, createdAt: current.createdAt };
    updateQuery.run(JSON.stringify(next), name, id);
    changed(name,next);
    return next;
  }
  function clearConnection(id) {
    const {changes}=db.prepare("DELETE FROM records WHERE collection='deepseek' AND id=?").run(identifier(id));
    if(changes) changed('deepseek');
  }
  function tx(fn) {
    const savepoint = 's' + ++sequence;
    const start = created.length;
    const beforeVersions = new Map(versions);
    db.exec('SAVEPOINT ' + savepoint);
    depth++;
    try {
      const result = fn();
      if (result && typeof result.then === 'function') throw new Error('存储事务仅支持同步操作');
      db.exec('RELEASE ' + savepoint);
      return result;
    } catch (error) {
      db.exec('ROLLBACK TO ' + savepoint + '; RELEASE ' + savepoint);
      if (versions.get('runs')!==beforeVersions.get('runs')) runView=undefined;
      versions=beforeVersions;
      undoCreated(start);
      throw error;
    } finally {
      if (--depth === 0) {
        for (const {backup} of created) if (backup) {
          try {
            if (!path.relative(backup,realpathSync.native(backup))) unlinkSync(backup);
          } catch { /* Never fail an already committed transaction. */ }
        }
        created.length = 0;
      }
    }
  }

  function nextEmployeeNo() {
    const next = (highestNumber.get().n || 0) + 1;
    if (!Number.isSafeInteger(next) || next < 1) throw new Error('工号超出可分配范围');
    return String(next).padStart(4,'0');
  }
  const projectBase = p => p.baseDir || projectsRoot;
  const projectPath = p => path.join(projectBase(p),identifier(p.id));
  function employeeParts(p,w) {
    if (!w || w.projectId !== p.id) throw new Error('员工不属于当前项目');
    if (!/^\d{4,}$/.test(w.employeeNo)) throw new Error('员工工号无效');
    return ['Employees', w.employeeNo];
  }
  function syncWorkspaces() {
    // Refresh displayed paths if the application was moved. Do not touch
    // external disks during startup, as they may be temporarily offline.
    const projects = new Map();
    for (const p of rows('projects')) {
      const workspace = projectPath(p);
      if (p.workspace !== workspace) patch('projects',p.id,{workspace});
      projects.set(p.id,p);
    }
    for (const w of rows('workers')) {
      const p = projects.get(w.projectId);
      const workspace = path.join(projectPath(p),...employeeParts(p,w));
      if (w.workspace !== workspace) patch('workers',w.id,{workspace});
    }
  }
  function ensureBase(value) {
    if (typeof value !== 'string') throw new Error('请选择有效的本地父目录');
    const input = value.trim() || projectsRoot;
    if (!path.isAbsolute(input) || (process.platform === 'win32' && !/^[a-z]:[\\/]/i.test(input)) ||
        input.split(/[\\/]/).includes('..')) throw new Error('请填写完整的本地绝对路径');
    const base = path.resolve(input);
    const prohibited = [blobs, path.join(root,'Templates'), ...rows('projects').map(projectPath)];
    if (standard) prohibited.push(root,path.join(path.dirname(root),'.studio-backups'));
    const check = target => {
      if (!prohibited.some(folder=>within(folder,target))) return;
      throw new Error('请选择工作站数据目录、备份和已有项目之外的父目录');
    };
    check(base);
    const drive = path.parse(base).root;
    chain(drive,base.slice(drive.length).split(path.sep).filter(Boolean),true,createFolder);
    const actual = realpathSync.native(base);
    check(actual);
    return actual;
  }
  function createProject(name,baseDir='') {
    const base = ensureBase(baseDir);
    const id = randomUUID();
    const workspace = path.join(base,id);
    createFolder(workspace);
    for (const folder of projectFolders) createFolder(path.join(workspace,folder));
    createFolder(path.join(workspace,'Shared','Workspace'));
    createFolder(path.join(workspace,'Management','Handover'));
    return add('projects',{id,name,storage:'local',baseDir:path.relative(base,projectsRoot) ? base : '',workspace});
  }
  function projectDir(projectId) {
    const p = get('projects',projectId);
    if (!p) throw new Error('项目不存在');
    const base = projectBase(p);
    const info = infoOrNull(base);
    if (!info?.isDirectory() || info.isSymbolicLink() || path.relative(base,realpathSync.native(base))) {
      throw new Error('项目父目录不可用，请检查磁盘和目录链接');
    }
    return chain(base,[identifier(p.id)],false);
  }
  function sharedWorkspace(projectId) {
    return chain(projectDir(projectId), ['Shared','Workspace'], false);
  }
  function createWorkspace(w) {
    const p = get('projects',w.projectId);
    const [employees,number] = employeeParts(p,w);
    const parent = chain(projectDir(p.id),[employees],true,createFolder);
    const workspace = path.join(parent,number);
    if (infoOrNull(workspace)) throw new Error('工号目录已存在，请先检查 ' + workspace);
    createFolder(workspace);
    for (const name of ['Profile','Memory','Tasks','Workspace']) createFolder(path.join(workspace,name));
    return patch('workers',w.id,{workspace});
  }
  function workerDir(projectId,workerId) {
    const directory = projectDir(projectId);
    const p = get('projects',projectId), w = get('workers',workerId);
    return chain(directory,employeeParts(p,w),false);
  }
  function runDir(record) {
    if (!record.shared) return chain(workerDir(record.projectId,record.workerId),['Workspace'],false);
    if (get('workers',record.workerId)?.projectId !== record.projectId) throw new Error('员工不属于当前项目');
    return sharedWorkspace(record.projectId);
  }

  // The records in SQLite are authoritative. Documents are projections outside the
  // agent's working directory. Keep replacements reversible through outer savepoints.
  function writeDocument({projectId, workerId, templateId}, relativeName, text) {
    if (!depth) return tx(()=>writeDocument({projectId,workerId,templateId},relativeName,text));
    if (!allowedName(relativeName) || !relativeName.endsWith('.md')) throw new Error('无效的文档路径');
    const parts=relativeName.split('/'), leaf=parts.pop();
    const base=templateId ? chain(root,['Templates','Roles',identifier(templateId)],true,createFolder)
      : workerId ? workerDir(projectId,workerId) : projectDir(projectId);
    const directory=chain(base,parts,true,createFolder);
    const filename=path.join(directory,leaf);
    const existing=infoOrNull(filename);
    if (existing) {
      if (!existing.isFile() || existing.nlink!==1 || existing.isSymbolicLink() ||
          path.relative(filename,realpathSync.native(filename))) throw new Error('文档路径包含链接或特殊文件');
      if (existing.size===Buffer.byteLength(text) && readFileSync(filename,'utf8')===text) return;
    }
    const temp=path.join(directory,'.alaya-'+randomUUID()+'.tmp');
    const backup=existing ? temp+'.bak' : undefined;
    try {
      writeFileSync(temp,text,{flag:'wx',mode:0o600});
      if (backup) renameSync(filename,backup);
      try { renameSync(temp,filename); }
      catch (error) {
        if (backup) renameSync(backup,filename);
        throw error;
      }
      rememberCreated(filename,backup);
    } finally { rmSync(temp,{force:true}); }
  }

  function importFile(run,name,bytes) {
    if (!allowedName(name) || name.includes('/')) throw new Error('文件名无效');
    before(run);
    const directory=path.join(runDir(run),'import-'+identifier(run.id));
    createFolder(directory);
    const target=path.join(directory,name);
    writeFileSync(target,bytes,{flag:'wx'});
    rememberCreated(target);
    const imported=collect(run).find(a=>a.name==='import-'+run.id+'/'+name);
    if (!imported) throw new Error('无法保存导入的文件');
    return publish(imported.id,'Resources');
  }

  // A chat can add inputs while a worker is running. Create a one-file
  // snapshot without touching its workspace or publishing to other meetings.
  function attachFile(run,name,bytes) {
    if (!allowedName(name) || name.includes('/')) throw new Error('文件名无效');
    const relative='import-'+identifier(run.id)+'/'+name;
    const hash=createHash('sha256').update(bytes).digest('hex'), size=bytes.length;
    const target=blobPath(hash);
    if (!existsSync(target)) {
      const temp=path.join(blobs,randomUUID()+'.tmp');
      try {
        writeFileSync(temp,bytes,{flag:'wx'});
        renameSync(temp,target);
        rememberCreated(target);
      } finally { rmSync(temp,{force:true}); }
    }
    return inputSnapshot(run,relative,{hash,size});
  }

  function referenceWorkspace(project,name) {
    const {filename}=workspacePath(project.id,name,false);
    const blob=saveBlob(filename,sharedWorkspace(project.id));
    const existing=rows('artifacts').find(a=>a.projectId===project.id && a.shared && !a.deleted &&
      a.name===name && a.hash===blob.hash);
    if(existing) return existing;
    const run=add('runs',{projectId:project.id,workerId:project.pmId,kind:'import',engine:'local',
      shared:true,status:'completed',prompt:'引用 '+name,taskId:null});
    return inputSnapshot(run,name,blob);
  }

  function inputSnapshot(run,relative,{hash,size}) {
    db.prepare('INSERT INTO snapshots(run,baseline,manifest) VALUES(?,?,?)')
      .run(run.id,'{}',JSON.stringify({[relative]:{hash,size}}));
    return add('artifacts',{
      name:relative,kind:fileKind(relative),projectId:run.projectId,workerId:run.workerId,
      runId:run.id,taskId:null,shared:!!run.shared,hash,size,change:'created',deleted:false,adopted:false
    });
  }

  // Keep project-level copies outside employee snapshots. Use immutable source
  // bytes so editing a worker file after submission cannot change the export.
  function publish(id,area) {
    const key = {Resources:'resourcePath',Shared:'sharedPath',Deliverables:'deliveryPath'}[area];
    const a = artifact(id);
    if (!key || a.deleted || !allowedName(a.name)) throw new Error('无法发布该文件');
    if (a[key]) return a;
    const p = get('projects',a.projectId), w = get('workers',a.workerId);
    const [,number] = employeeParts(p,w);
    const parts = area === 'Resources' ? [area] : [area,number,identifier(a.runId)];
    const name = a.name.split('/');
    const leaf = name.pop();
    const parent = chain(projectDir(a.projectId),[...parts,...name],true,createFolder);
    const destination = path.join(parent,leaf);
    copyFileSync(file(a.id),destination,constants.COPYFILE_EXCL);
    rememberCreated(destination);
    return patch('artifacts',a.id,{[key]:[...parts,a.name].join('/')});
  }
  function adopt(id,fields={}) {
    publish(id,'Deliverables');
    return patch('artifacts',id,{...fields,adopted:true});
  }
  function saveMinutes(room) {
    const directory = chain(projectDir(room.projectId),['Docs'],true,createFolder);
    const name = 'meeting-'+identifier(room.id)+'.md';
    const lines = ['# '+room.title,''];
    for (const entry of room.entries) {
      if (entry.role==='system') continue;
      const w = entry.workerId && get('workers',entry.workerId);
      const speaker = entry.role==='user' ? '负责人' : entry.role==='coordinator' ? '会议协调员' : w?.name || '员工';
      lines.push('## '+speaker+(w?' #'+w.employeeNo:''),'',entry.text,'');
    }
    for (const id of room.resultArtifactIds) lines.push('- '+artifact(id).deliveryPath);
    const filename = path.join(directory,name);
    writeFileSync(filename,lines.join('\n'),{flag:'wx'});
    rememberCreated(filename);
    return 'Docs/'+name;
  }
  function blobPath(hash) {
    if (!/^[a-f0-9]{64}$/.test(hash)) throw new Error('无效的快照摘要');
    return path.join(blobs, hash);
  }

  // Hash every workspace file, even when the name, size and timestamps match.
  // Only immutable objects managed by this store can reuse an integrity check.
  const verifiedBlobs = new Map();
  const snapshotVersion = info => [info.dev, info.ino, info.size, info.mtimeNs, info.ctimeNs, info.birthtimeNs, info.nlink, info.mode].join('/');
  const readFlags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0);
  function checkSnapshotFile(filename, info) {
    if (!info.isFile() || info.nlink !== 1n || path.relative(filename, realpathSync.native(filename))) {
      throw new Error('文件已被移动，或包含不支持的链接');
    }
  }
  function writeBytes(out, buffer, count) {
    let offset = 0;
    while (offset < count) {
      const written = writeSync(out, buffer, offset, count - offset);
      if (!written) throw new Error('无法写入完整快照');
      offset += written;
    }
  }
  function hashBytes(fd, size, buffer, out) {
    const digest = createHash('sha256');
    let position = 0;
    while (position < size) {
      const count = Math.min(size - position, buffer.length);
      let filled = 0;
      while (filled < count) {
        const n = readSync(fd, buffer, filled, count - filled, position + filled);
        if (!n) throw new Error('快照读取期间文件已发生变化');
        filled += n;
      }
      digest.update(buffer.subarray(0, count));
      if (out !== undefined) writeBytes(out, buffer, count);
      position += count;
    }
    return digest.digest('hex');
  }
  function verifyBlob(object, info, hash, size, buffer) {
    const version = snapshotVersion(info);
    if (verifiedBlobs.get(hash) === version) return;
    checkSnapshotFile(object, info);
    const fd = openSync(object, readFlags);
    try {
      const opened = fstatSync(fd, {bigint:true});
      if (Number(info.size) !== size || opened.nlink !== 1n || snapshotVersion(opened) !== version ||
          hashBytes(fd, size, buffer) !== hash || snapshotVersion(fstatSync(fd,{bigint:true})) !== version) {
        throw new Error('已有快照内容损坏，无法安全复用');
      }
    } finally {
      closeSync(fd);
    }
    rememberVerified(hash, version);
  }
  function rememberVerified(hash, version) {
    verifiedBlobs.set(hash, version);
    if (verifiedBlobs.size > 65536) verifiedBlobs.delete(verifiedBlobs.keys().next().value);
  }
  function scanBuffer() {
    chain(root, ['blobs'], false);
    return Buffer.allocUnsafe(1024 * 1024);
  }
  function saveBlob(source, allowedRoot, buffer = scanBuffer(), stats) {
    if (!within(allowedRoot, source)) throw new Error('文件超出快照范围');
    const src = openSync(source, readFlags);
    try {
      const info = fstatSync(src, {bigint:true});
      checkSnapshotFile(source, info);
      const size = Number(info.size);
      if (!Number.isSafeInteger(size)) throw new Error('文件大小超出快照范围');
      const hash = hashBytes(src, size, buffer);
      const target = lstatSync(source, {bigint:true});
      if (!target.isFile() || target.nlink !== 1n || snapshotVersion(info) !== snapshotVersion(target)) {
        throw new Error('快照读取期间文件已发生变化');
      }
      const object = blobPath(hash);
      const existing = lstatSync(object, {bigint:true, throwIfNoEntry:false});
      if (existing) {
        verifyBlob(object, existing, hash, size, buffer);
        return {hash, size};
      }
      // Small files are still in the scan buffer. Stream larger new objects
      // from the same handle and compare the exact bytes before installation.
      const temp = path.join(blobs, randomUUID() + '.tmp');
      const out = openSync(temp, 'wx');
      try {
        try {
          if (size <= buffer.length) writeBytes(out, buffer, size);
          else if (hashBytes(src, size, buffer, out) !== hash ||
              snapshotVersion(fstatSync(src, {bigint:true})) !== snapshotVersion(info)) {
            throw new Error('快照写入期间文件已发生变化');
          }
        } finally {
          closeSync(out);
        }
        renameSync(temp, object);
        rememberVerified(hash, snapshotVersion(lstatSync(object, {bigint:true})));
        if (stats) { stats.written++; stats.writtenBytes += size; }
      } catch (error) {
        rmSync(temp, {force:true});
        throw error;
      }
      return {hash, size};
    } finally {
      closeSync(src);
    }
  }

  function walkWorkspace(directory, {shared, omitted=new Set(), baseline=[], mode='snapshot'}, onFile) {
    const unityCaches = shared ? unityCacheFolders(directory, baseline) : null;
    function visit(folder, prefix) {
      const names=workspaceNames(folder,prefix,mode==='browser');
      if (!names) { omitted.add(prefix); return; }
      for (const name of names) {
        const relative = prefix ? prefix+'/'+name : name;
        try {
          const entry = workspaceEntry(folder,name,mode,prefix ? null : unityCaches);
          if (!entry) continue;
          const {filename,info} = entry;
          if (info.isDirectory()) {
            if (omitted.has(relative) || (!prefix && scratchFolders.includes(name.toLowerCase()))) continue;
            visit(filename, relative);
          } else onFile(relative, filename, info);
        } catch (error) {
          // A source can disappear after enumeration. Errors writing the blob store,
          // or reading an existing delivery, must still fail the snapshot.
          const fromWorkspace=!error.path || within(directory,path.resolve(error.path));
          if (error.code==='ENOENT' && fromWorkspace) continue;
          if (mode==='browser' && ['ENOTDIR','EBUSY','EACCES','EPERM'].includes(error.code)) continue;
          if (fromWorkspace && !error.snapshotPath && ['EBUSY','EACCES','EPERM'].includes(error.code)) {
            error.snapshotPath=relative;
            error.message='无法读取工位快照中的 '+relative+'（'+error.message+'）';
          }
          throw error;
        }
      }
    }
    visit(directory, '');
  }

  function workspaceFiles(projectId, {imagesOnly=false}={}) {
    let directory;
    try { directory = sharedWorkspace(projectId); }
    catch (error) {
      if (imagesOnly && error.code === 'ENOENT') return [];
      throw error;
    }
    const files = [];
    walkWorkspace(directory, {shared:true,mode:imagesOnly?'browser':'archive'}, (name, path, info) => {
      if (!imagesOnly) files.push({name,path});
      else if (fileKind(name) === 'image') files.push({name,filename:path,info});
    });
    return files;
  }

  function workspacePath(projectId, relative, directory) {
    if (relative && !allowedName(relative)) throw new Error('无效的工作区路径');
    const root = sharedWorkspace(projectId);
    let filename = root, info;
    const parts = relative ? relative.split('/') : [];
    for (const [index,name] of parts.entries()) {
      // Match actual directory entries, never Windows short aliases for hidden paths.
      const names = workspaceNames(filename,index ? parts[index-1] : '');
      const entry = names?.includes(name) && workspaceEntry(filename,name,'browser',index ? null : unityCacheFolders(root,[]));
      if (!entry || entry.info.isDirectory() !== (directory || index < parts.length-1)) {
        throw new Error('工作区路径不可用');
      }
      ({filename,info} = entry);
    }
    if (!directory && !info) throw new Error('请指定文件');
    return {filename,info};
  }

  function workspaceFolder(projectId, relative='') {
    const {filename:folder} = workspacePath(projectId,relative,true);
    const names = workspaceNames(folder,relative);
    if (!names) throw new Error('工作区目录不可用');
    const unityCaches = relative ? null : unityCacheFolders(folder,[]);
    const entries = [];
    for (const name of names) {
      try {
        const entry = workspaceEntry(folder,name,'browser',unityCaches);
        if (!entry) continue;
        const {filename,info} = entry;
        if (info.isDirectory()) {
          // Only inspect children with browser markers. Never walk a whole project to show one level.
          if ((qaBrowserProfile.test(name) || infoOrNull(path.join(filename,'Local State'))) && !workspaceNames(filename,name)) continue;
          entries.push({name,directory:true});
        } else {
          entries.push({name,directory:false,kind:fileKind(name),size:info.size,modifiedAt:info.mtime.toISOString()});
        }
      } catch (error) {
        if (!['ENOENT','ENOTDIR','EACCES','EPERM','EBUSY'].includes(error.code)) throw error;
      }
    }
    const order = new Intl.Collator('zh-CN',{numeric:true});
    entries.sort((a,b)=>b.directory-a.directory || order.compare(a.name,b.name));
    return {path:relative,entries};
  }

  async function openCheckedFile({filename,info}) {
    const file = await open(filename,constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    try {
      // Recheck identity after the asynchronous open and stream from this exact handle.
      const opened = await file.stat();
      if (!opened.isFile() || opened.nlink !== 1 || opened.dev !== info.dev || opened.ino !== info.ino ||
          path.relative(filename,realpathSync.native(filename))) throw new Error('工作区文件已变更');
      return file;
    } catch (error) {
      await file.close();
      throw error;
    }
  }

  async function openWorkspaceFile(projectId, relative) {
    const entry = workspacePath(projectId,relative,false);
    return {file:await openCheckedFile(entry),kind:fileKind(entry.filename)};
  }

  const imageHashes = new Map(), imageRequests = new Map();
  const imageVersion = stat => [stat.dev,stat.ino,stat.size,stat.mtimeMs,stat.ctimeMs,stat.birthtimeMs,stat.nlink].join('/');
  function cachedImageHash({filename,info}) {
    const cached = imageHashes.get(filename);
    if (cached?.version !== imageVersion(info)) return null;
    imageHashes.delete(filename);
    imageHashes.set(filename,cached);
    return cached.hash;
  }

  // Annotation transactions are synchronous. Revalidate visibility and file identity
  // without reading arbitrary amounts of image data in the write transaction.
  function checkedImageHash(projectId, relative, hash) {
    if (allowedName(relative) && fileKind(relative)==='image' && typeof hash==='string' && /^[a-f0-9]{64}$/.test(hash)) {
      try {
        if (cachedImageHash(workspacePath(projectId,relative,false)) === hash) return hash;
      } catch { /* No project or filesystem details in action errors. */ }
    }
    throw new Error('工程图片已变更或不可用，请刷新图库后再试。');
  }

  async function imageHash({filename,info}, signal, buffer) {
    const version = imageVersion(info);
    const file = await openCheckedFile({filename,info});
    try {
      const digest = createHash('sha256');
      let size = 0;
      while (size < info.size) {
        signal.throwIfAborted();
        const {bytesRead} = await file.read(buffer,0,Math.min(info.size-size,buffer.length),size);
        if (!bytesRead) return null;
        digest.update(buffer.subarray(0,bytesRead));
        size += bytesRead;
      }
      signal.throwIfAborted();
      if (imageVersion(await file.stat()) !== version ||
          imageVersion(lstatSync(filename)) !== version || path.relative(filename,realpathSync.native(filename))) return null;
      const hash = digest.digest('hex');
      imageHashes.set(filename,{version,hash});
      if (imageHashes.size > 16384) imageHashes.delete(imageHashes.keys().next().value);
      return hash;
    } finally {
      await file.close();
    }
  }

  async function readWorkspaceImages(projectId, allHashes, signal) {
    const files = workspaceFiles(projectId,{imagesOnly:true});
    const sizes = allHashes ? null : new Set(rows('artifacts').filter(a=>a.projectId===projectId && a.kind==='image' && !a.deleted).map(a=>a.size));
    // Collect hits before adding misses. Even a gallery larger than the cache can
    // reuse its cached hashes without evicting them one by one during the scan.
    const missing = [];
    const images = files.map((entry,index)=>{
      const {name,info} = entry;
      const needed = allHashes || sizes.has(info.size);
      const hash = needed ? cachedImageHash(entry) : null;
      if (needed && !hash) missing.push(index);
      return {path:name,size:info.size,modifiedAt:info.mtime.toISOString(),hash};
    });
    let next = 0;
    async function readNext() {
      const buffer = Buffer.allocUnsafe(128*1024);
      while (next < missing.length) {
        signal.throwIfAborted();
        const index = missing[next++];
        try { images[index].hash = await imageHash(files[index],signal,buffer); }
        catch { signal.throwIfAborted(); } // A file can move between enumeration and opening.
        if (!images[index].hash) images[index] = null;
      }
    }
    await Promise.all(Array.from({length:Math.min(3,missing.length)},readNext));
    return images.filter(Boolean);
  }

  async function workspaceImages(projectId,{allHashes=false,signal}={}) {
    signal?.throwIfAborted();
    const key = identifier(projectId)+'/'+Boolean(allHashes);
    let request = imageRequests.get(key);
    if (!request || request.controller.signal.aborted) {
      const controller = new AbortController();
      request = {controller,clients:0};
      request.result = readWorkspaceImages(projectId,allHashes,controller.signal).finally(()=>{
        if (imageRequests.get(key)===request) imageRequests.delete(key);
      });
      imageRequests.set(key,request);
    }
    // Concurrent viewers share a scan. A disconnected client cancels its own
    // wait immediately, but only the last one may stop the underlying reads.
    request.clients++;
    let cancel;
    try {
      if (!signal) return await request.result;
      const cancelled = new Promise((_,reject)=>{
        cancel = ()=>reject(signal.reason);
        signal.addEventListener('abort',cancel,{once:true});
      });
      return await Promise.race([request.result,cancelled]);
    } finally {
      if (cancel) signal.removeEventListener('abort',cancel);
      if (!--request.clients) request.controller.abort();
    }
  }

  function scan(directory, omitted, run, baseline=[], stats) {
    const manifest = Object.create(null);
    let buffer;
    walkWorkspace(directory, {shared:run.shared, omitted, baseline}, (name, filename) => {
      manifest[name] = saveBlob(filename, directory, buffer ??= scanBuffer(), stats);
      if (stats) { stats.files++; stats.bytes += manifest[name].size; }
    });
    return manifest;
  }

  function scanChanges(directory, snapshot, run) {
    const entries=Object.entries(JSON.parse(snapshot.baseline));
    const omitted=baselineProfiles(entries);
    for (const root of JSON.parse(snapshot.runtimeDirs)) omitted.add(root);
    const current=scan(directory,omitted,run,entries);
    const baseline=new Map(entries.filter(([name])=>{
      if (name.startsWith('.') && scratchFolders.some(folder=>name.toLowerCase().startsWith(folder+'/'))) return false;
      let parent=path.posix.dirname(name);
      while (parent!=='.') {
        if (omitted.has(parent)) return false;
        parent=path.posix.dirname(parent);
      }
      return true;
    }));
    return {baseline,current};
  }

  function before(run) {
    identifier(run.id);
    const stats = {files:0, written:0, bytes:0, writtenBytes:0};
    if (snapshotQuery.get(run.id)) return stats;
    const omitted=new Set();
    const baseline = scan(runDir(run),omitted,run,[],stats);
    db.prepare('INSERT INTO snapshots(run,baseline,runtimeDirs) VALUES(?,?,?)')
      .run(run.id, JSON.stringify(baseline),JSON.stringify([...omitted]));
    return stats;
  }

  function importImages(run, directory, imagePaths) {
    const canonicalDirectory = realpathSync(directory);
    const generated = path.resolve(process.env.CODEX_HOME || path.join(os.homedir(), '.codex'), 'generated_images');
    let index = 0;
    for (const candidate of new Set(imagePaths)) {
      if (typeof candidate !== 'string' || !candidate || candidate.includes('\0')) continue;
      const filename = path.resolve(directory, candidate);
      // The worker's own files are already picked up by scan(). Other imports are restricted
      // to real image files in the official CLI's output directory.
      if (!within(generated, filename) || !existsSync(filename) || !existsSync(generated)) continue;
      if (!imageExtensions.has(path.extname(filename).toLowerCase())) continue;
      const info = lstatSync(filename);
      if (!info.isFile() || info.nlink !== 1 || info.isSymbolicLink()) continue;
      if (lstatSync(generated).isSymbolicLink() || !within(realpathSync(generated), realpathSync(filename))) continue;
      const name = path.basename(filename);
      if (!allowedName(name)) continue;
      index += 1;
      const imported = saveBlob(filename, realpathSync(generated));
      writeSnapshot(blobPath(imported.hash), canonicalDirectory, 'generated/' + identifier(run.id) + '/' + index + '-' + name);
    }
  }

  function collect(run, { imagePaths = [], textFallback } = {}) {
    identifier(run.id);
    const snapshot = snapshotQuery.get(run.id);
    if (!snapshot) throw new Error('该运行缺少开始前的快照');
    if (snapshot.manifest !== null) return rows('artifacts').filter(item => item.runId === run.id);
    const directory = runDir(run);
    importImages(run, directory, imagePaths);
    const {baseline,current} = scanChanges(directory,snapshot,run);
    if (textFallback?.trim() && !Object.entries(current).some(([name,file])=>
      !name.toLowerCase().startsWith('.inputs/') && file.hash!==baseline.get(name)?.hash)) {
      const name='meeting-'+identifier(run.id)+'.md';
      const filename=path.join(directory,name);
      writeFileSync(filename,textFallback,{flag:'wx'});
      current[name]=saveBlob(filename,directory);
    }
    const names = new Set([...baseline.keys(), ...Object.keys(current)]);
    return tx(() => {
      const artifacts = [];
      for (const name of names) {
        if (name.toLowerCase().startsWith('.inputs/')) continue;
        const prior = baseline.get(name);
        const next = current[name];
        if (prior?.hash === next?.hash) continue;
        const bytes = next ?? prior;
        artifacts.push(add('artifacts', {
          name, kind: fileKind(name), projectId: run.projectId, workerId: run.workerId,
          shared: !!run.shared,
          runId: run.id, taskId: run.taskId ?? null, hash: bytes.hash, size: bytes.size,
          change: !next ? 'deleted' : prior ? 'modified' : 'created', deleted: !next, adopted: false
        }));
      }
      db.prepare('UPDATE snapshots SET manifest=? WHERE run=?').run(JSON.stringify(current), run.id);
      return artifacts;
    });
  }

  function rollbackRun(run) {
    const snap = snapshotQuery.get(identifier(run.id));
    const counts = { restored: 0, removed: 0, quarantined: 0 };
    if (!snap || snap.manifest !== null) return counts;
    const directory = runDir(run);
    const {baseline,current} = scanChanges(directory,snap,run);
    // Partial bytes remain in the immutable blob store for recovery. They never
    // become gallery deliveries or inputs to another worker.
    db.prepare('INSERT OR IGNORE INTO interrupted_snapshots(run,manifest) VALUES(?,?)')
      .run(run.id, JSON.stringify(current));
    // Check the required originals before removing or replacing anything, even
    // when this is recovery after a restart and no object has been verified yet.
    let buffer;
    for (const [name, prior] of baseline) {
      if (current[name]?.hash === prior.hash) continue;
      const object = blobPath(prior.hash);
      verifyBlob(object, lstatSync(object, {bigint:true}), prior.hash, prior.size, buffer ??= scanBuffer());
    }
    for (const name of Object.keys(current)) {
      if (baseline.has(name)) continue;
      const parts = name.split('/');
      const leaf = parts.pop();
      const parent = chain(directory, parts, false);
      const filename = path.join(parent, leaf);
      const info = lstatSync(filename);
      if (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1 ||
          !within(directory, realpathSync(filename))) throw new Error('回滚时工作区文件发生了变化');
      unlinkSync(filename);
      counts.removed++;
    }
    function quarantine(filename) {
      // Move the entry itself, including a junction, without following its target.
      const recovery = chain(root, ['recovery', identifier(run.id)]);
      try { renameSync(filename, path.join(recovery, randomUUID())); }
      catch(error) {
        if (error.code !== 'EXDEV') throw error;
        const local = chain(projectDir(run.projectId), ['.recovery', identifier(run.id)]);
        renameSync(filename,path.join(local,randomUUID()));
      }
      counts.quarantined++;
    }
    for (const [name, prior] of baseline) {
      if (current[name]?.hash === prior.hash) continue;
      const parts = name.split('/');
      let parent = directory;
      for (const part of parts.slice(0, -1)) {
        const next = path.join(parent, part);
        const info = infoOrNull(next);
        if (info && (!info.isDirectory() || info.isSymbolicLink())) quarantine(next);
        parent = chain(parent, [part]);
      }
      const dest = path.join(parent, parts.at(-1));
      const info = infoOrNull(dest);
      if (info && (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1)) quarantine(dest);
      writeSnapshot(blobPath(prior.hash), directory, name);
      counts.restored++;
    }
    db.prepare('UPDATE snapshots SET manifest=? WHERE run=?').run(JSON.stringify(Object.fromEntries(baseline)),run.id);
    return counts;
  }

  function artifact(id) {
    const record = get('artifacts', id);
    if (!record) throw new Error('产物不存在');
    return record;
  }
  function file(id) {
    return blobPath(artifact(id).hash);
  }
  function preview(id, name) {
    const record = artifact(id);
    if (!allowedName(name)) throw new Error('无效的预览路径');
    if (name === record.name) return file(id);
    const snap = snapshotQuery.get(record.runId);
    if (!snap) throw new Error('快照不存在');
    const manifest = JSON.parse(record.deleted ? snap.baseline : snap.manifest);
    if (!Object.hasOwn(manifest, name)) throw new Error('快照中没有这个文件');
    return blobPath(manifest[name].hash);
  }
  function relative(id, reference) {
    const record = artifact(id);
    if (typeof reference !== 'string' || reference.startsWith('/') || reference.includes('\\')) {
      throw new Error('无效的预览路径');
    }
    return preview(id, path.posix.join(path.posix.dirname(record.name), reference));
  }
  const partialQuery=db.prepare('SELECT manifest FROM interrupted_snapshots WHERE run=?');
  function progressFiles(run) {
    if(run.failureKind!=='timeout' || run.recoveryError || run.unconfirmed) return [];
    const partial=partialQuery.get(identifier(run.id));
    if(!partial) return [];
    const before=JSON.parse(snapshotQuery.get(run.id).baseline);
    const files=[];
    for(const [name,item] of Object.entries(JSON.parse(partial.manifest))) {
      if(!allowedName(name) || item.hash===before[name]?.hash ||
        name.split('/').some(part=>archiveExcluded.has(part.toLowerCase()) || excluded.has(part.toLowerCase()) ||
          credentialName.test(part) || part.startsWith('.'))) continue;
      files.push({name,path:blobPath(item.hash),hash:item.hash,size:item.size});
    }
    return files;
  }

  // Also follows pre-upgrade retry chains. A second interruption must not
  // strand the original artist's work. Never cross assignments or employees.
  function stageProgress(run) {
    const prior=new Map([...runViewForRetries()].filter(r=>r.retriedBy && r.workerId===run.workerId &&
      r.projectId===run.projectId && r.taskId===run.taskId && r.roomId===run.roomId &&
      r.kind===run.kind && !!r.shared===!!run.shared).map(r=>[r.retriedBy,r]));
    const files=new Map(),visited=new Set();
    for(let prev=prior.get(run.id);prev && !visited.has(prev.id);prev=prior.get(prev.id)) {
      visited.add(prev.id);
      for(const file of progressFiles(prev)) if(!files.has(file.name)) files.set(file.name,file);
    }
    if(!files.size) return;
    const directory=runDir(run),folder='.inputs/progress-'+identifier(run.id);
    const buffer=scanBuffer();
    for(const {name,path:source,hash,size} of files.values()) {
      verifyBlob(source,lstatSync(source,{bigint:true}),hash,size,buffer);
      writeSnapshot(source,directory,folder+'/'+name);
    }
    return {folder,count:files.size,names:[...files.keys()].slice(0,100)};
  }

  function runViewForRetries() {
    if(!runView) desktopRuns();
    return runView.values();
  }

  const seenQuery=db.prepare(`SELECT json_extract(data,'$.sentImageHashes') hashes FROM records
    WHERE collection='runs' AND json_extract(data,'$.codexThreadId')=? AND json_extract(data,'$.workerId')=?
    AND json_extract(data,'$.projectId')=? AND json_extract(data,'$.status')='completed'`);
  function seenImages(run,threadId) {
    return new Set(threadId?seenQuery.all(threadId,run.workerId,run.projectId).flatMap(r=>JSON.parse(r.hashes || '[]')):[]);
  }

  function stage(worker, ids, shared=false) {
    const directory = runDir({projectId:worker.projectId,workerId:worker.id,shared});
    return [...new Set(ids)].map(id => {
      const record = artifact(id);
      if (record.projectId !== worker.projectId) throw new Error('员工仅可接收本项目的产物');
      if (record.deleted) throw new Error('请先恢复已删除的产物');
      return writeSnapshot(file(id), directory, '.inputs/' + identifier(id) + '/' + record.name);
    });
  }
  function restore(id) {
    const record = artifact(id);
    const directory = runDir(record);
    return tx(() => {
      const run = add('runs', {
        projectId: record.projectId, workerId: record.workerId, taskId: record.taskId, shared: !!record.shared,
        kind: 'restore', engine: 'local', status: 'completed', sourceArtifactId: id,
        prompt: '恢复快照 ' + record.name
      });
      before(run);
      // The selected immutable object is precisely the one file replaced. Construct
      // the next manifest before touching disk, then atomically install its bytes.
      const baseline = JSON.parse(snapshotQuery.get(run.id).baseline);
      const manifest = { ...baseline, [record.name]: { hash: record.hash, size: record.size } };
      db.prepare('UPDATE snapshots SET manifest=? WHERE run=?').run(JSON.stringify(manifest), run.id);
      add('artifacts', {
        name: record.name, kind: record.kind, projectId: record.projectId,
        workerId: record.workerId, taskId: record.taskId, runId: run.id, shared: !!record.shared,
        hash: record.hash, size: record.size, change: 'restored', deleted: false,
        adopted: false, sourceArtifactId: id
      });
      return writeSnapshot(file(id), directory, record.name);
    });
  }

  // The portable representation includes file histories which aren't ordinary
  // records. Keep SQL and cache invalidation here, with the other store writes.
  function projectRecords(projectId) {
    const project = get('projects',projectId);
    if (!project) throw new Error('项目不存在');
    const records = {projects:[project]};
    const query = db.prepare("SELECT data FROM records WHERE collection=? AND json_extract(data,'$.projectId')=? ORDER BY rowid");
    for (const name of projectCollections) {
      if (name==='projects' || name==='events') continue;
      records[name] = query.all(name,projectId).map(row=>JSON.parse(row.data));
    }
    const runs = new Set(records.runs.map(run=>run.id));
    records.events = rows('events').filter(event=>runs.has(event.runId));
    const snapshots = [];
    const interrupted = db.prepare('SELECT manifest FROM interrupted_snapshots WHERE run=?');
    for (const run of runs) {
      const snap = snapshotQuery.get(run);
      if (!snap) continue;
      snapshots.push({run, baseline:JSON.parse(snap.baseline), manifest:JSON.parse(snap.manifest),
        runtimeDirs:JSON.parse(snap.runtimeDirs), interrupted:JSON.parse(interrupted.get(run)?.manifest ?? null)});
    }
    return {records,snapshots};
  }
  function replaceProjectRecords(projectId, prior, {records,snapshots}) {
    if (!depth) throw new Error('替换项目档案需要存储事务');
    const remove = db.prepare('DELETE FROM records WHERE collection=? AND id=?');
    const removeSnap = db.prepare('DELETE FROM snapshots WHERE run=?');
    const removePartial = db.prepare('DELETE FROM interrupted_snapshots WHERE run=?');
    for (const {id} of prior?.records.runs || []) {
      removeSnap.run(id);
      removePartial.run(id);
    }
    runView = undefined;
    for (const name of projectCollections) {
      for (const {id} of prior?.records[name] || []) remove.run(name,id);
      if (prior?.records[name].length) versions.set(name,++nextVersion);
      // INSERT, never UPSERT. An id already owned by another project must
      // abort the entire handover instead of replacing that project's data.
      for (const record of records[name]) add(name,record);
    }
    const insert = db.prepare('INSERT INTO snapshots(run,baseline,manifest,runtimeDirs) VALUES(?,?,?,?)');
    const partial = db.prepare('INSERT INTO interrupted_snapshots(run,manifest) VALUES(?,?)');
    for (const {run,baseline,manifest,runtimeDirs,interrupted} of snapshots) {
      insert.run(run,JSON.stringify(baseline),manifest===null?null:JSON.stringify(manifest),JSON.stringify(runtimeDirs));
      if (interrupted) partial.run(run,JSON.stringify(interrupted));
    }
    if (!get('projects',projectId)) throw new Error('项目档案编号不符');
  }
  const transfer = {
    read:projectRecords, replace:replaceProjectRecords,
    location:id=>get('projects',id) ? projectDir(id) : path.join(ensureBase(''),identifier(id)),
    blobs:()=>chain(root,['blobs'],false)
  };
  const changes = db.prepare('SELECT total_changes() AS n');
  return { rows, queuedRuns, get, add, patch, tx, clearConnection, writeDocument, revision: () => changes.get().n, collectionRevision, desktopRuns, recentEvents,
    projectDir, workerDir, sharedWorkspace, workspaceFiles,
    workspaceFolder, workspaceImages, checkedImageHash, openWorkspaceFile,
    projectsRoot, createProject, createWorkspace, nextEmployeeNo, syncWorkspaces, runDir, importFile, attachFile, referenceWorkspace, publish, adopt, saveMinutes,
    before, collect, rollbackRun, progressFiles, stageProgress, seenImages, stage, file, preview, relative, restore, transfer };
}
