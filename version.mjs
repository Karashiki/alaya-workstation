import { readFileSync } from 'node:fs';

// Keep numeric identifiers as strings. SemVer does not limit their precision.
const pattern=/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;
function parse(value) {
  const parts=typeof value==='string' && pattern.exec(value);
  if(!parts) return null;
  const pre=parts[4]?.split('.');
  if(pre?.some(s=>/^0\d+$/.test(s))) return null;
  return {core:parts.slice(1,4),pre};
}
export const isVersion=value=>!!parse(value);

function comparePart(a,b) {
  if(a===b) return 0;
  const x=/^\d+$/.test(a), y=/^\d+$/.test(b);
  if(x!==y) return x?-1:1;
  if(x && a.length!==b.length) return a.length<b.length?-1:1;
  return a<b?-1:1;
}
export function compareVersions(a,b) {
  const x=parse(a),y=parse(b);
  if(!x || !y) throw new TypeError('版本号无效，请使用语义化版本号');
  for(let i=0;i<3;i++) {
    const order=comparePart(x.core[i],y.core[i]);
    if(order) return order;
  }
  if(!x.pre || !y.pre) return x.pre?-1:y.pre?1:0;
  for(let i=0;i<Math.min(x.pre.length,y.pre.length);i++) {
    const order=comparePart(x.pre[i],y.pre[i]);
    if(order) return order;
  }
  return Math.sign(x.pre.length-y.pre.length);
}

export const VERSION=JSON.parse(readFileSync(new URL('./package.json',import.meta.url),'utf8')).version;
export const SYNC_VERSION=1;
export const DATA_VERSION=1;
export const MINIMUM_STUDIO_VERSION='0.1.0';
const legacy='0.1.0';
if(!isVersion(VERSION)) throw Error('package.json 中的工作站版本号无效');

// Unversioned 0.1.0 clients only check control.schema and snapshot.version.
// Never advertise 1 in those fields after a breaking change, even if only
// the required application version changed. Later clients check all fields.
export const HANDOFF_SCHEMA=SYNC_VERSION===1 && DATA_VERSION===1 && MINIMUM_STUDIO_VERSION===legacy ? 1 : 2;
export function syncMetadata() {
  return {studioVersion:VERSION,minimumStudioVersion:MINIMUM_STUDIO_VERSION,
    dataVersion:DATA_VERSION,syncVersion:SYNC_VERSION};
}
const fields=Object.keys(syncMetadata());
const validNumber=n=>Number.isSafeInteger(n) && n>0;

// These project snapshots predate the final 0.5.0 version number. Preserve
// their serialized metadata and ordering without changing release SemVer.
function handoffVersion(value) {
  return /^2\.0\.0-preview\.(?:[1-9]|1[0-2])$/.test(value) ? value.replace('2.0.0-', '0.5.0-') : value;
}
const compareHandoff=(a,b)=>compareVersions(handoffVersion(a),handoffVersion(b));

// A missing *group* of metadata identifies a legacy envelope. A partial group
// is malformed and must not fall back to the permissive legacy defaults.
export function compatibility(record={},schema=record?.schema,minimum=MINIMUM_STUDIO_VERSION) {
  const hasMetadata=record && fields.some(key=>Object.hasOwn(record,key));
  const source=hasMetadata?record:{studioVersion:legacy,minimumStudioVersion:legacy,dataVersion:1,syncVersion:1};
  const studioVersion=isVersion(source.studioVersion)?source.studioVersion:null;
  const minimumStudioVersion=isVersion(source.minimumStudioVersion)?source.minimumStudioVersion:null;
  const dataVersion=validNumber(source.dataVersion)?source.dataVersion:null;
  const syncVersion=validNumber(source.syncVersion)?source.syncVersion:null;
  let error='';
  if(schema!==undefined && schema!==HANDOFF_SCHEMA) error='无法识别此交接格式';
  else if(!studioVersion || !minimumStudioVersion || !dataVersion || !syncVersion) error='交接版本信息不完整或无效';
  else if(syncVersion!==SYNC_VERSION) error='交接协议版本不兼容（项目 '+syncVersion+'，本机 '+SYNC_VERSION+'）';
  else if(dataVersion!==DATA_VERSION) error='项目数据版本不兼容（项目 '+dataVersion+'，本机 '+DATA_VERSION+'）';
  else if(compareHandoff(VERSION,minimumStudioVersion)<0) error='项目需要工作站 '+minimumStudioVersion+' 或更高版本，本机为 '+VERSION;
  else if(compareHandoff(studioVersion,minimumStudioVersion)<0) error='来源工作站版本低于项目要求';
  else if(compareHandoff(studioVersion,minimum)<0) error='来源工作站版本过旧，至少需要 '+minimum;
  return {studioVersion,minimumStudioVersion,dataVersion,syncVersion,incompatible:!!error,
    compatibilityError:error?error+'。请将两台工作站更新至兼容版本后重试。':''};
}
export function assertCompatible(record,schema,minimum) {
  const info=compatibility(record,schema,minimum);
  if(info.incompatible) throw Object.assign(Error(info.compatibilityError),{code:'INCOMPATIBLE_VERSION',compatibility:info});
  return info;
}

// The author of a remote stop request is not necessarily the device that
// saved the snapshot. Verify the requester before interrupting the owner.
export function assertControl(data) {
  const info=assertCompatible(data,data?.schema??null);
  if(data.snapshot) assertCompatible(data.snapshot);
  const minimum=compareHandoff(info.minimumStudioVersion,MINIMUM_STUDIO_VERSION)>0 ?
    info.minimumStudioVersion:MINIMUM_STUDIO_VERSION;
  if(data.owner) assertCompatible(data.owner,undefined,minimum);
  if(data.request) assertCompatible(data.request,undefined,minimum);
  return info;
}
