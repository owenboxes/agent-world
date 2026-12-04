import { realpath, stat } from 'node:fs/promises';
import { isAbsolute, join, relative, sep } from 'node:path';
import type { SupervisorDisabledCause } from '../shared/supervisor.js';

export type SupervisorState = {enabled:true;supervisorDir:string;cause?:never} | {enabled:false;cause:SupervisorDisabledCause;supervisorDir?:never};
type Folder = {supervisorDir:string;supervisorDispatchFile:string;projectRoot:string};
type SupervisorFolder = (SupervisorState & {enabled:false}) | (Folder & {enabled:true});
function inside(root:string, path:string) {
  const rel=relative(root,path);
  return !isAbsolute(rel) && rel!=='..' && !rel.startsWith('..'+sep);
}
export async function resolveSupervisorFolder(desks:readonly {projectCwd?:string}[]):Promise<SupervisorFolder> {
  const candidates=new Map<string,Folder>();
  await Promise.all([...new Set(desks.map(d=>d.projectCwd).filter((cwd):cwd is string=>!!cwd))].map(async cwd=>{
    try {
      const projectRoot=await realpath(cwd);
      const supervisorDir=await realpath(join(projectRoot,'supervisor-poc'));
      const supervisorDispatchFile=join(supervisorDir,'dispatch.mjs');
      const dispatch=await realpath(supervisorDispatchFile);
      if(!(await stat(projectRoot)).isDirectory() || !(await stat(dispatch)).isFile() || !inside(projectRoot,supervisorDir) || !inside(projectRoot,dispatch))return;
      candidates.set(supervisorDir,{supervisorDir,supervisorDispatchFile,projectRoot});
    } catch { /* Missing, inaccessible and escaping folders cannot enable Supervisor. */ }
  }));
  if(candidates.size!==1)return {enabled:false,cause:candidates.size?'PROJECT_FOLDER_AMBIGUOUS':'PROJECT_FOLDER_REQUIRED'};
  return {enabled:true,...candidates.values().next().value!};
}
