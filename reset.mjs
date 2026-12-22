import { lstatSync, mkdirSync, readdirSync, realpathSync, renameSync, rmdirSync } from 'node:fs';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { createInterface } from 'node:readline';
import { DatabaseSync } from 'node:sqlite';
import { loadRuntimeConfig, runWorkstation } from './lifecycle.mjs';
import { isStoreInUse } from './store.mjs';

const root = realpathSync.native(import.meta.dirname);
const dir = join(root, '.studio');
const backups = join(root, '.studio-backups');
const projects = join(root, 'Projects');
const staging = join(dir, 'Projects');

function checkDirectory(path) {
  const info = lstatSync(path, { throwIfNoEntry: false, bigint: true });
  if (info && (!info.isDirectory() || info.isSymbolicLink() || relative(path, realpathSync.native(path)))) {
    throw new Error('目录包含链接或类型异常，已取消操作：' + path);
  }
  return info;
}

function checkSame(path, source) {
  const current = checkDirectory(path);
  if (!current || current.dev !== source.dev || current.ino !== source.ino) {
    throw new Error('目录已变更，请核对后重试：' + path);
  }
}

function checkStore(source) {
  checkSame(dir, source);
  for (const name of ['studio.sqlite', 'instance.lock.sqlite']) {
    const file = lstatSync(join(dir, name), { throwIfNoEntry: false });
    if (!file?.isFile() || file.nlink !== 1) throw new Error('无法确认工作站数据文件，请检查 ' + join(dir, name));
  }
}

function defaultProjectIds() {
  const db = new DatabaseSync(join(dir, 'studio.sqlite'), { readOnly: true });
  const ids = [], custom = [];
  try {
    for (const { id, data } of db.prepare("SELECT id, data FROM records WHERE collection='projects'").iterate()) {
      const project = JSON.parse(data);
      if (project.baseDir === '') {
        if (project.id !== id || !/^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/i.test(id)) {
          throw new Error('无效的项目编号');
        }
        ids.push(id);
      } else if (project.baseDir != null) {
        if (!isAbsolute(project.baseDir)) throw new Error('无效的项目位置');
        custom.push(project.baseDir);
      }
    }
  } catch {
    throw new Error('无法识别工作站项目记录，请先核对数据库。');
  } finally { db.close(); }
  // Never sweep up a custom project nested in a folder we are about to move.
  const parents = [dir, ...ids.map(id => join(projects, id))];
  for (const base of custom) {
    for (const parent of parents) {
      const diff = relative(parent, base);
      if (!isAbsolute(diff) && diff !== '..' && !diff.startsWith('..' + sep)) {
        throw new Error('自定义项目位置位于待归档目录内，请先核对：' + base);
      }
    }
  }
  return ids;
}

function moveProject({ id, info }, from, to) {
  checkSame(from.path, from.info);
  checkSame(to.path, to.info);
  const origin = join(from.path, id), dest = join(to.path, id);
  checkSame(origin, info);
  if (lstatSync(dest, { throwIfNoEntry: false })) throw new Error('目标已存在，不能覆盖：' + dest);
  renameSync(origin, dest);
}

function archive(source, target) {
  const moved = [];
  let original, staged;
  try {
    // Exclude new launchers until all default project folders have been staged.
    const lock = new DatabaseSync(join(dir, 'instance.lock.sqlite'));
    try {
      lock.exec('BEGIN EXCLUSIVE');
      const ids = defaultProjectIds();
      if (ids.length) original = { path: projects, info: checkDirectory(projects) };
      if (original?.info) {
        const folders = ids.map(id => ({ id, info: checkDirectory(join(projects, id)) })).filter(item => item.info);
        if (folders.length) {
          if (checkDirectory(staging)) throw new Error('归档目录已存在，不能覆盖：' + staging);
          mkdirSync(staging, { mode: 0o700 });
          staged = { path: staging, info: checkDirectory(staging) };
        }
        for (const item of folders) {
          moveProject(item, original, staged);
          moved.push(item);
        }
      }
      checkStore(source);
      if (!checkDirectory(backups)) throw new Error('备份目录已变更，请重新运行。');
      if (lstatSync(target, { throwIfNoEntry: false })) throw new Error('同名备份已存在，请重新运行。');
    } finally { lock.close(); }
    renameSync(dir, target);
  } catch (error) {
    if (staged) {
      let incomplete = false;
      for (const item of moved.reverse()) {
        try { moveProject(item, staged, original); }
        catch { incomplete = true; }
      }
      if (incomplete) throw new Error('部分项目未能回到原位，请检查 ' + staging + ' 和 ' + projects);
      checkSame(staging, staged.info);
      rmdirSync(staging);
    }
    throw error;
  }
}

async function confirm() {
  const lines = createInterface({ input: process.stdin, output: process.stdout });
  process.stdout.write('输入 Y 并按回车确认恢复初始化，直接回车取消：');
  for await (const line of lines) return line.trim().toUpperCase() === 'Y';
  return false;
}

async function reset() {
  const {dataDir}=loadRuntimeConfig(root);
  if (relative(dir, resolve(dataDir))) {
    throw new Error('检测到自定义 ALAYA_DATA_DIR。此脚本仅处理本工程默认的 .studio 目录，请核对环境变量和 .env。');
  }
  const source = checkDirectory(dir);
  if (!source || !readdirSync(dir).length) {
    console.log('当前没有工作站数据，可直接双击 start.cmd 启动。');
    return;
  }
  checkStore(source);
  checkDirectory(backups);
  console.log('将停止本工作站并取消正在执行的任务。');
  console.log('将备份项目、员工、对话、交付和设置，包括本工作站在 Projects 下的默认项目目录。');
  console.log('保留自定义位置的项目文件、其他目录、工程源码和 .env。');
  console.log('数据目录：' + dir + '\n备份位置：' + backups);
  if (!await confirm()) return console.log('已取消。');

  checkStore(source);
  if (!checkDirectory(backups)) mkdirSync(backups, { mode: 0o700 });
  await runWorkstation({ dir, stopOnly: true });

  // Recheck both paths after waiting for the user and the running server.
  checkStore(source);
  if (isStoreInUse(dir)) throw new Error('数据目录仍被占用，请停止工作站后重试。');
  const target = join(backups, new Date().toISOString().replaceAll(':', '-'));
  archive(source, target);
  console.log('已备份至 ' + target + '\n双击 start.cmd 即可启动空白工作站。');
}

try { await reset(); }
catch (error) {
  console.error('恢复初始化失败：' + error.message);
  process.exitCode = 1;
}
