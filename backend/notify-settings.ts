import {readFile,mkdtemp,copyFile,unlink,rmdir} from 'node:fs/promises';import {homedir,tmpdir} from 'node:os';import {join,resolve} from 'node:path';
export async function existingNotify(configRoot=process.env.CODEX_HOME||join(homedir(),'.codex')){
 const system=process.platform==='win32'?join(process.env.ProgramData||'C:/ProgramData','OpenAI','Codex','config.toml'):'/etc/codex/config.toml';
 for(const path of[join(configRoot,'config.toml'),system])try{const raw=await readFile(path,'utf8');if(/(?:^|\n)\s*(?:notify|["']notify["'])\s*=/.test(raw)||/(?:^|\n)\s*profile\s*=/.test(raw))return true;}catch(e){if((e as NodeJS.ErrnoException).code!=='ENOENT')return true;}
 return false;
}
export async function createNotifyProgram(source=resolve('hooks/codex-notify.cjs')){
 if(process.versions.electron)return{program:[process.execPath,'--agent-world-notify'],cleanup:async()=>{}};
 const dir=await mkdtemp(join(tmpdir(),'agent-world-notify-')),script=join(dir,'receiver.cjs');
 const cleanup=async()=>{await unlink(script).catch(()=>{});await rmdir(dir).catch(()=>{});};
 try{await copyFile(source,script);return{program:[process.execPath,script],cleanup};}catch(e){await cleanup();throw e;}
}
