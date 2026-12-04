import { resolve } from 'node:path';
import { WorldStore } from './store.js';
import { RuntimeManager, type RuntimeOptions } from './runtime.js';
import { createWorldServer, type Options } from './server.js';
import { limitedErrorLog } from './crash-log.js';
export interface StartOptions {
  port:number;store?:WorldStore;staticRoot?:string;supervisorDir?:string;layoutFile?:string;layoutStore?:'app-data'|'project';
  supervisorDispatchFile?:string;supervisorNodePath?:string;dashboardActionsFile?:string;supervisorRequestsFile?:string;projectRoot?:string;approvalDataRoot?:string;approvalEndpointRoot?:string;
  providers?:RuntimeOptions['providers'];hookScript?:string;agySettingsFile?:string;
  onboarding?:RuntimeOptions['onboarding'];
  devMiddleware?:Options['devMiddleware'];
  errorLog?:(kind:string,detail:unknown)=>void;
}
export async function startWorld(options:StartOptions){
  if(!Number.isInteger(options.port)||options.port<0||options.port>65535)throw Error('Invalid local port');
  const store=options.store||new WorldStore();
  const errorLog=options.errorLog?limitedErrorLog(options.errorLog):undefined;
  const runtime=new RuntimeManager({providers:options.providers,layoutFile:options.layoutFile,layoutStore:options.layoutStore,hookScript:options.hookScript,agySettingsFile:options.agySettingsFile,onboarding:options.onboarding,errorLog});
  await runtime.initialize();
  const server=createWorldServer({store,runtime,supervisorDir:options.supervisorDir,supervisorDispatchFile:options.supervisorDispatchFile,supervisorNodePath:options.supervisorNodePath,dashboardActionsFile:options.dashboardActionsFile,supervisorRequestsFile:options.supervisorRequestsFile,projectRoot:options.projectRoot,approvalDataRoot:options.approvalDataRoot,approvalEndpointRoot:options.approvalEndpointRoot,staticRoot:options.staticRoot?resolve(options.staticRoot):undefined,devMiddleware:options.devMiddleware,errorLog});
  await server.supervisorReady();
  let stopped=false;
  try{await new Promise<void>((accept,reject)=>{server.once('error',reject);server.listen(options.port,'127.0.0.1',()=>{server.removeListener('error',reject);accept();});});}
  catch(error){runtime.close();throw error;}
  const address=server.address() as {port:number};const url=`http://127.0.0.1:${address.port}`;
  try{await server.userApproval.writeEndpoint(address.port);}catch(error){runtime.close();server.closeAllConnections();await new Promise<void>(r=>server.close(()=>r()));throw error;}
  return{store,runtime,server,url,userApproval:server.userApproval,get supervisorActions(){return server.supervisorActions;},get supervisorRequests(){return server.supervisorRequests;},supervisorState:()=>server.supervisorState(),updateProjectRoot:()=>server.updateProjectRoot(),async close(){if(stopped)return;stopped=true;server.supervisorActions?.close();runtime.close();server.closeAllConnections();await new Promise<void>(r=>server.close(()=>r()));await runtime.cleanup();await server.userApproval.removeEndpoint();}};
}
