import {readFile,mkdtemp,copyFile,unlink,rmdir,access,stat} from 'node:fs/promises';
import {constants} from 'node:fs';
import {homedir,tmpdir} from 'node:os';
import {join,delimiter} from 'node:path';
export async function existingAgyStatusLine(file=join(homedir(),'.gemini','antigravity-cli','settings.json')){
 try{return /"statusLine"\s*:/.test(await readFile(file,'utf8'));}catch(error){return(error as NodeJS.ErrnoException).code!=='ENOENT';}
}
export async function createAgyStatusLine(source:string){
 let found=false;
 for(const folder of(process.env.PATH||'').split(delimiter)){
  if(!folder)continue;const file=join(folder,process.platform==='win32'?'node.exe':'node');
  try{await access(file,constants.X_OK);if((await stat(file)).isFile()){found=true;break;}}catch{}
 }
 if(!found)return{ok:false as const,note:'node 없음'};
 const dir=await mkdtemp(join(tmpdir(),'agent-world-agy-')),script=join(dir,'receiver.cjs');
 const cleanup=async()=>{await unlink(script).catch(()=>{});await rmdir(dir).catch(()=>{});};
 try{
  await copyFile(source,script);const scriptPath=script.replace(/\\/g,'/');
  if(/[\s"']/.test(scriptPath)){await cleanup();return{ok:false as const,note:'임시 경로에 공백'};}
  return{ok:true as const,settings:JSON.stringify({statusLine:{type:'command',command:'node '+scriptPath}}),cleanup};
 }catch(error){await cleanup();throw error;}
}
