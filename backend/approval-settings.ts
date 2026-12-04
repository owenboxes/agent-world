import {access,stat,readFile,mkdtemp,copyFile,writeFile,unlink,rmdir} from 'node:fs/promises';
import {constants} from 'node:fs';
import {join,delimiter,resolve} from 'node:path';
import {tmpdir} from 'node:os';

export async function existingClaudeStatusLine(files:string[]){
 for(const file of files){
  try{const data=JSON.parse(await readFile(file,'utf8'));if(data&&Object.hasOwn(data,'statusLine'))return true;}
  catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')return true;}
 }
 return false;
}

async function hasNodeOnPath(){
 const node=process.platform==='win32'?'node.exe':'node';
 for(const folder of (process.env.PATH||'').split(delimiter)){
  if(!folder)continue;
  const file=join(folder,node);
  try{await access(file,constants.X_OK);if((await stat(file)).isFile())return true;}catch{}
 }
 return false;
}

type Sources={approvalSource?:string;statusLineSource?:string};
type SettingsFiles={settings:string;cleanup:()=>Promise<void>;limitsSupported:boolean;limitsNote:string};
type UnavailableSettings={settings:null;cleanup?:undefined;limitsSupported:false;limitsNote:string};

// These files contain only fixed commands, never body/token/answer.
export function createApprovalSettings(source?:string):Promise<SettingsFiles>;
export function createApprovalSettings(sources:Sources):Promise<SettingsFiles|UnavailableSettings>;
export async function createApprovalSettings(source:Sources|string=resolve('hooks/claude-approval.cjs')):Promise<SettingsFiles|UnavailableSettings>{
 const sources:Sources=typeof source==='string'?{approvalSource:source}:source;
 const {approvalSource}=sources;
 let {statusLineSource}=sources;
 let limitsNote='';
 if(statusLineSource&&!await hasNodeOnPath()){statusLineSource=undefined;limitsNote='node 없음';}
 if(!approvalSource&&!statusLineSource)return{settings:null,limitsSupported:false,limitsNote};
 const directory=await mkdtemp(join(tmpdir(),'agent-world-approval-')),script=join(directory,'receiver.cjs'),settings=join(directory,'settings.json');
 const statusScript=join(directory,'statusline.cjs');
 const cleanup=async()=>{await Promise.all([script,statusScript,settings].map(file=>unlink(file).catch(()=>{})));await rmdir(directory).catch(()=>{});};
 try{
  const config:{hooks?:object;statusLine?:{type:'command';command:string}}={};
  if(approvalSource){
   await copyFile(approvalSource,script);
   const quote=(s:string)=>"'"+s.replaceAll("'","''")+"'";
   const hook=process.versions.electron
    ?process.platform==='win32'?{type:'command',shell:'powershell',command:`$env:ELECTRON_RUN_AS_NODE='1'; & ${quote(process.execPath)} ${quote(script)}`,timeout:190,onFailure:'continue'}
      :{type:'command',command:`ELECTRON_RUN_AS_NODE=1 '${process.execPath.replaceAll("'","'\\''")}' '${script.replaceAll("'","'\\''")}'`,timeout:190,onFailure:'continue'}
    :{type:'command',command:process.execPath,args:[script],timeout:190,onFailure:'continue'};
   const statusHook={...hook,timeout:10};
   config.hooks={PreToolUse:[{matcher:'AskUserQuestion|ExitPlanMode',hooks:[hook]}],UserPromptSubmit:[{hooks:[statusHook]}],Stop:[{hooks:[statusHook]}]};
  }
  if(statusLineSource){
   const commandPath=process.platform==='win32'?statusScript.replace(/\\/g,'/'):statusScript;
   // Claude runs this unquoted command through bash.
   if(/[\s"'`$;&|<>()*?\[\]{}!\\]/.test(commandPath))limitsNote='임시 경로에 공백 또는 특수 문자';
   else{
    try{await copyFile(statusLineSource,statusScript);config.statusLine={type:'command',command:'node '+commandPath};}
    catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error;limitsNote='한도 수신기 없음';}
   }
  }
  if(!config.hooks&&!config.statusLine){await cleanup();return{settings:null,limitsSupported:false,limitsNote};}
  await writeFile(settings,JSON.stringify(config),{mode:0o600,flag:'wx'});
  return{settings,cleanup,limitsSupported:!!config.statusLine,limitsNote};
 }catch(error){await cleanup();throw error;}
}
