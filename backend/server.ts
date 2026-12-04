import { createServer, type Server, type ServerResponse } from 'node:http';
import { randomBytes } from 'node:crypto';
import { readFile, readdir, realpath } from 'node:fs/promises';
import { resolve, sep, extname, join, dirname, basename } from 'node:path';
import type { WorldStore } from './store.js';
import type {RuntimeManager} from './runtime.js';
import {runtimeRequest,attachRuntimeSockets,autoApproveRequest} from './workplace-api.js';
import {createConversationApi} from './conversation-api.js';
import { readSupervisorQueue, SupervisorFeed, SupervisorFeedError } from './supervisor-feed.js';
import { readSupervisorDashboard } from './supervisor-dashboard.js';
import { SupervisorActions, type SupervisorActionsOptions } from './supervisor-actions.js';
import {UserApproval} from './user-approval.js';
import {UserChoice} from './user-choice.js';
import { SupervisorRequests } from './supervisor-requests.js';
import {AutoApprove} from './auto-approve.js';
import { resolveSupervisorFolder, type SupervisorState } from './supervisor-folder.js';
import { tokenEquals } from './token-compare.js';
import { readSessionHistory } from './session-history.js';
import { claudeTokenRoot, codexTokenRoot } from './pty-token-records.js';
import { writeUsageSnapshot } from './usage-snapshot.js';
import type { SessionHistoryAgent } from '../shared/session-history.js';
import type { Desk } from '../shared/workplace.js';
import type { SupervisorProjectSummary } from '../shared/supervisor.js';

function historyQuery(params: URLSearchParams) {
  const cursors = params.getAll('cursor'), sessions = params.getAll('session');
  if (cursors.length > 1 || sessions.length > 1 || (cursors[0]?.length ?? 0) > 8192) return null;
  return {cursor: cursors[0] ?? null, session: sessions[0] ?? null};
}

function deskHistoryTarget(runtime: RuntimeManager, desk: Desk | undefined, session: string | null): {agent: SessionHistoryAgent; id?: string; terminalId?: string} | null {
  if (desk?.provider === 'claude-code') {
    const current = typeof desk.claudeSessionId === 'string' ? desk.claudeSessionId : undefined;
    if (session === null) return {agent: 'claude', id: current};
    if (session === current || desk.previousClaudeSessionIds?.includes(session)) return {agent: 'claude', id: session};
  }
  if (desk?.provider === 'codex') {
    const threads = runtime.deskCodexThreads(desk.id);
    if (session !== null && !threads.includes(session)) return null;
    return {agent: 'codex', id: session ?? threads.at(-1), terminalId: desk.terminalId};
  }
  if (session === null && desk?.provider === 'antigravity') return {agent: 'agy'};
  return null;
}
export interface Options extends Partial<SupervisorActionsOptions> { store: WorldStore;
  runtime?:RuntimeManager; staticRoot?:string; supervisorRequestsFile?:string; userApproval?:UserApproval; approvalDataRoot?:string; approvalEndpointRoot?:string; devMiddleware?: (req: any, res: any, next: () => void) => void;
  sessionHistoryRoots?: {claude?: string; codex?: string};
}
export interface SupervisorHandle {
  state:SupervisorState; actions:SupervisorActions|null; requests:SupervisorRequests|null;
  userApproval:UserApproval; userChoice:UserChoice;
}
export type WorldServer = Server & {readonly userApproval:UserApproval;readonly userChoice:UserChoice;readonly supervisorActions:SupervisorActions|null;readonly supervisorRequests:SupervisorRequests|null;supervisorState():SupervisorState;supervisorReady():Promise<void>;updateProjectRoot():Promise<string|null>;supervisorFor(projectId:string|null):SupervisorHandle|null};
const validProjectId=(id:string)=>/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$(?![\s\S])/i.test(id);
function scopedFile(file:string,projectId:string|null){
  if(projectId===null)return file;
  if(!validProjectId(projectId))throw Error('Invalid project');
  return join(dirname(file),'projects',projectId,basename(file));
}
export function createWorldServer({ store, devMiddleware,runtime,staticRoot,supervisorDir,supervisorDispatchFile,supervisorNodePath,dashboardActionsFile,supervisorRequestsFile,projectRoot,userApproval:providedApproval,approvalDataRoot,approvalEndpointRoot,errorLog,sessionHistoryRoots }: Options): WorldServer {
  const token = randomBytes(32).toString('hex');
  const configuredRoots = sessionHistoryRoots ?? {claude: claudeTokenRoot(process.env), codex: codexTokenRoot(process.env)};
  const historyRoots = {claude: configuredRoots.claude, codex: configuredRoots.codex};
  const conversationRequest=runtime?createConversationApi(runtime,historyRoots):undefined;
  type Resource={dir:string;root:string;feed:SupervisorFeed;actions:SupervisorActions;userApproval:UserApproval;userChoice:UserChoice;generation:number;
    timer?:ReturnType<typeof setInterval>;baseline?:Map<string,string>;polling:boolean;pollGeneration:number;members:Set<Slot>};
  type Slot={projectId:string|null;name:string|null;state:SupervisorState;root?:string;desired:string;generation:number;resource:Resource|null;
    requests:SupervisorRequests|null;autoApprove:AutoApprove;clients:Set<ServerResponse>};
  const slots=new Map<string|null,Slot>(),resources=new Map<string,Resource>();
  const eventClients=new Map<ServerResponse,string|null|undefined>();
  let closed=false,folderGeneration=0,folderDirty=false,evaluating:Promise<void>|undefined;
  let nextGeneration=0;
  const disabled:SupervisorState={enabled:false,cause:'PROJECT_FOLDER_REQUIRED'};
  const ambiguous:SupervisorState={enabled:false,cause:'PROJECT_FOLDER_AMBIGUOUS'};
  const isRegistered=(slot:Slot)=>slot.projectId===null||!!runtime?.snapshot().projects?.some(project=>project.id===slot.projectId);
  const compatibilitySlot=()=>{
    const legacy=slots.get(null)!;
    if(legacy.state.enabled)return legacy;
    const enabled=[...slots.values()].filter(slot=>slot.projectId!==null&&slot.state.enabled&&isRegistered(slot));
    return enabled.length===1?enabled[0]:enabled.length>1?null:legacy;
  };
  const slotProject=async(slot:Slot)=>{
    await evaluateSupervisor();
    const resource=slot.resource;
    if(closed||!resource||!isRegistered(slot)||slot.desired!==JSON.stringify([resource.dir,resource.root]))return null;
    return {supervisorDir:resource.dir,projectRoot:resource.root,generation:slot.generation,projectId:slot.projectId};
  };
  const supervisorProject=async()=>{await evaluateSupervisor();const slot=compatibilitySlot();return slot?slotProject(slot):null;};
  const unavailableApproval=new UserApproval(async()=>null,approvalDataRoot,approvalEndpointRoot);
  const unavailableChoice=new UserChoice(async()=>null);
  const unavailableAutoApprove=new AutoApprove(async()=>undefined);
  const createSlot=(projectId:string|null,name:string|null):Slot=>{
    const slot:Slot={projectId,name,state:{...disabled},desired:'',generation:++nextGeneration,resource:null,
      requests:projectId!==null||supervisorDir||runtime||supervisorRequestsFile?new SupervisorRequests(scopedFile(supervisorRequestsFile??resolve('data/supervisor-requests.json'),projectId)):null,
      autoApprove:new AutoApprove(async()=> (await slotProject(slot))?.projectRoot),clients:new Set()};
    slots.set(projectId,slot);return slot;
  };
  createSlot(null,null);
  const handleFor=(slot:Slot):SupervisorHandle=>({state:{...slot.state},actions:slot.resource?.actions??null,requests:slot.requests,
    userApproval:slot.resource?.userApproval??unavailableApproval,userChoice:slot.resource?.userChoice??unavailableChoice});
  const currentApproval=()=>compatibilitySlot()?.resource?.userApproval??unavailableApproval;
  let endpointApproval:UserApproval|undefined,listedApproval:UserApproval|undefined;
  // lifecycle.ts retains this object, so its methods must follow the compatibility slot too.
  const compatibilityApproval=new Proxy(unavailableApproval,{
    get(_target,key){
      if(key==='writeEndpoint')return async(port:number)=>{const approval=currentApproval();await approval.writeEndpoint(port);endpointApproval=approval;};
      if(key==='removeEndpoint')return ()=> (endpointApproval??currentApproval()).removeEndpoint();
      if(key==='pending'){listedApproval=currentApproval();return listedApproval.pending.bind(listedApproval);}
      const approval=key==='approve'?listedApproval??currentApproval():key==='launch'?endpointApproval??currentApproval():currentApproval();
      const value=Reflect.get(approval,key,approval);return typeof value==='function'?value.bind(approval):value;
    },
    defineProperty(_target,key,descriptor){return Reflect.defineProperty(currentApproval(),key,descriptor);},
    set(_target,key,value){return Reflect.set(currentApproval(),key,value);},
  });
  const stopSupervisorPoll=(resource:Resource)=>{clearInterval(resource.timer);resource.timer=undefined;resource.baseline=undefined;resource.pollGeneration++;};
  const sendSupervisor=(slot:Slot,dirs:string[],clients:Iterable<ServerResponse>=slot.clients)=>{
    const frame='event: supervisor\ndata: '+JSON.stringify({dirs,at:new Date().toISOString(),projectId:slot.projectId})+'\n\n';
    for(const client of clients){if(!client.destroyed&&client.writableLength<1024*1024)client.write(frame);else client.destroy();}
  };
  const pollSupervisor=async(resource:Resource)=>{
    if(resource.polling||closed||![...resource.members].some(slot=>slot.clients.size))return;
    resource.polling=true;const generation=resource.generation,pollGeneration=resource.pollGeneration;
    try{
      const previous=resource.baseline,next=await resource.feed.fingerprints();
      if(closed||generation!==resource.generation||pollGeneration!==resource.pollGeneration||![...resource.members].some(slot=>slot.clients.size))return;
      resource.baseline=next;if(!previous)return;
      const keys=new Set([...previous.keys(),...next.keys()]);
      if(![...keys].some(key=>previous.get(key)!==next.get(key)))return;
      const dirs=[...keys].filter(key=>key&&previous.get(key)!==next.get(key));
      for(const slot of resource.members)sendSupervisor(slot,dirs);
    }catch{ /* Concurrent file replacement is retried on the next poll. */ }
    finally{resource.polling=false;}
  };
  const refreshSubscriptions=()=>{
    for(const slot of slots.values())slot.clients.clear();
    const compatible=compatibilitySlot();
    for(const [client,id] of eventClients){
      const slot=id===undefined?compatible:slots.get(id);
      if(slot&&isRegistered(slot))slot.clients.add(client);
    }
    for(const resource of resources.values()){
      if([...resource.members].some(slot=>slot.clients.size)){
        if(!resource.timer&&!closed){resource.timer=setInterval(()=>void pollSupervisor(resource),2000);void pollSupervisor(resource);}
      }else stopSupervisorPoll(resource);
    }
  };
  const detach=(slot:Slot)=>{
    const resource=slot.resource;if(!resource)return;
    slot.resource=null;resource.members.delete(slot);resource.generation=++nextGeneration;
    if(!resource.members.size){stopSupervisorPoll(resource);resource.actions.close();resources.delete(resource.dir);}
  };
  const attach=(slot:Slot,options:SupervisorActionsOptions&{projectRoot:string})=>{
    let resource=resources.get(options.supervisorDir);
    if(!resource){
      const feed=new SupervisorFeed(options.supervisorDir);
      const current=async()=>{
        await evaluateSupervisor();
        const active=[...resource!.members].find(member=>isRegistered(member)&&member.desired===JSON.stringify([resource!.dir,resource!.root]));
        return !closed&&active?{supervisorDir:resource!.dir,projectRoot:resource!.root,generation:resource!.generation,projectId:active.projectId}:null;
      };
      resource={dir:options.supervisorDir,root:options.projectRoot,feed,
        actions:new SupervisorActions(options,()=>{void evaluateSupervisor();},()=>resource!.members.size?
          [...resource!.members].map(member=>scopedFile(dashboardActionsFile??resolve('data/dashboard-actions.jsonl'),member.projectId)):
          [options.dashboardActionsFile??resolve('data/dashboard-actions.jsonl')]),
        userApproval:slot.projectId===null&&providedApproval?providedApproval:new UserApproval(current,approvalDataRoot,approvalEndpointRoot,feed),
        userChoice:new UserChoice(current,feed),generation:++nextGeneration,members:new Set(),polling:false,pollGeneration:0};
      resources.set(resource.dir,resource);
    }
    slot.resource=resource;resource.members.add(slot);
  };
  const headerBindings=new Map<number,string>();
  const bindHeader=(desks:readonly Desk[])=>{
    const live=new Set<number>();
    for(const header of desks.filter(desk=>desk.header&&desk.terminalId)){
      live.add(header.id);
      const key=JSON.stringify([header.terminalId,header.projectId??null]);
      if(headerBindings.get(header.id)===key)continue;
      if(runtime)try{
        runtime.chat(header.id).setSupervisorDir(async()=>{await evaluateSupervisor();const slot=slots.get(header.projectId??null);return slot?(await slotProject(slot))?.supervisorDir:undefined;});
        headerBindings.set(header.id,key);
      }catch{ /* A header terminal can run without chat. */ }
    }
    for(const id of headerBindings.keys())if(!live.has(id))headerBindings.delete(id);
  };
  const evaluateSupervisor=():Promise<void>=>{
    if(closed)return Promise.resolve();
    folderGeneration++;folderDirty=true;
    if(!evaluating){
      evaluating=(async()=>{
        while(folderDirty&&!closed){
          folderDirty=false;const generation=folderGeneration;
          const snapshot=runtime?.snapshot(),projects=snapshot?.projects??[],desks=snapshot?.desks??[];
          for(const project of projects)if(validProjectId(project.id)&&!slots.has(project.id))createSlot(project.id,project.name);
          const changes=await Promise.all([...slots.values()].map(async slot=>{
            const project=projects.find(project=>project.id===slot.projectId);
            if(slot.projectId!==null&&!project)return {slot,next:null};
            const next=slot.projectId===null&&supervisorDir?{enabled:true as const,
              supervisorDir:await realpath(supervisorDir).catch(()=>resolve(supervisorDir)),projectRoot:await realpath(projectRoot??'.').catch(()=>resolve(projectRoot??'.')),supervisorDispatchFile:supervisorDispatchFile??resolve('supervisor-poc/dispatch.mjs')}:
              await resolveSupervisorFolder(project?[{projectCwd:project.rootCwd}]:desks.filter(desk=>!desk.projectId));
            return {slot,next};
          }));
          if(closed)return;if(generation!==folderGeneration)continue;
          const changed:Slot[]=[];
          const previousClients=new Map([...slots.values()].flatMap(slot=>[...slot.clients].map(client=>[client,slot] as const)));
          for(const {slot,next} of changes){
            if(slot.projectId!==null)slot.name=projects.find(project=>project.id===slot.projectId)?.name??slot.name;
            const desired=next?.enabled?JSON.stringify([next.supervisorDir,next.projectRoot]):JSON.stringify(next?.cause??'deleted');
            if(slot.desired!==desired){slot.desired=desired;slot.generation=++nextGeneration;if(slot.resource)slot.resource.generation=++nextGeneration;}
            const same=next?.enabled?slot.state.enabled&&slot.resource?.dir===next.supervisorDir&&slot.root===next.projectRoot:
              next&&!slot.state.enabled&&slot.state.cause===next.cause;
            if(same)continue;
            // Keep submissions validating paths and running commands on their original folder until idle.
            if(slot.resource?.actions.hasRunning())continue;
            detach(slot);slot.generation=++nextGeneration;
            if(!next){slots.delete(slot.projectId);changed.push(slot);continue;}
            slot.state=next.enabled?{enabled:true,supervisorDir:next.supervisorDir}:next;
            slot.root=next.enabled?next.projectRoot:undefined;
            if(next.enabled)attach(slot,{...next,supervisorNodePath,errorLog,dashboardActionsFile:scopedFile(dashboardActionsFile??resolve('data/dashboard-actions.jsonl'),slot.projectId)});
            changed.push(slot);
          }
          refreshSubscriptions();
          const nextClients=new Map([...slots.values()].flatMap(slot=>[...slot.clients].map(client=>[client,slot] as const)));
          for(const client of eventClients.keys()){
            const previous=previousClients.get(client),next=nextClients.get(client),slot=next??previous;
            if(slot&&(previous!==next||changed.includes(slot)))sendSupervisor(slot,[],[client]);
          }
          bindHeader(desks);
        }
      })().finally(()=>{evaluating=undefined;});
    }
    return evaluating;
  };
  runtime?.setPendingDecisions(async(projectId)=>{
    await evaluateSupervisor();const slot=slots.get(projectId);if(!slot)return false;
    const project=await slotProject(slot);if(!project)return false;
    const {userApproval,userChoice}=handleFor(slot);
    if((await userChoice.pending()).length||(await userApproval.pending()).length)return true;
    try{
      const entries=await readdir(join(project.supervisorDir,'locks'),{withFileTypes:true});
      if(entries.some(entry=>entry.isFile()&&entry.name.endsWith('.json')))return true;
    }catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error;}
    const queue=await readSupervisorQueue(project.supervisorDir);
    return !!queue&&(queue.running.length>0||queue.blocked.length>0||queue.items.some(item=>item.status==='queued'||item.status==='delegate'));
  });
  const onRuntimeChange=()=>{void evaluateSupervisor();};
  runtime?.events.on('change',onRuntimeChange);onRuntimeChange();
  const server=createServer(async (req, res) => {
    const json = (status: number, data: unknown) => { res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' }); res.end(JSON.stringify(data)); };
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Content-Security-Policy', `default-src 'self'; script-src 'self'${devMiddleware ? " 'unsafe-inline'" : ''}; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; connect-src 'self'${devMiddleware ? ' ws://127.0.0.1:* ws://localhost:*' : ''}; font-src 'self' data:; frame-ancestors 'none'`);
    const expectedHost = `127.0.0.1:${req.socket.localPort}`;
    const localhost = `localhost:${req.socket.localPort}`;
    if (req.headers.host !== expectedHost && req.headers.host !== localhost) return json(403, { error: '허용되지 않은 Host' });
    if (req.headers.origin && req.headers.origin !== `http://${req.headers.host}`) return json(403, { error: '허용되지 않은 Origin' });
    let url: URL;
    try { url = new URL(req.url || '/', `http://${expectedHost}`); }
    catch { return json(400, { error: '잘못된 요청 주소' }); }
    const path = url.pathname;
    try {
      // Inspect the raw request target before URL normalisation can erase dot segments.
      const supervisorPath = (req.url || '').split('?')[0];
      if(conversationRequest&&await conversationRequest(req,res,supervisorPath,url.searchParams,token))return;
      const selectSupervisor=async(write=false,allowAmbiguous=false)=>{
        const ids=url.searchParams.getAll('projectId'),id=ids[0];
        if(ids.length>1||(id!==undefined&&!validProjectId(id))){json(400,{error:'잘못된 프로젝트 번호'});return;}
        if(id!==undefined&&!runtime?.snapshot().projects?.some(project=>project.id===id)){json(404,{error:'프로젝트를 찾을 수 없어요.'});return;}
        await evaluateSupervisor();
        const slot=id===undefined?compatibilitySlot():slots.get(id)??null;
        if(!slot&&!allowAmbiguous){
          const list=supervisorPath==='/api/supervisor/tasks'?{tasks:[]}:supervisorPath==='/api/supervisor/approvals'||supervisorPath==='/api/supervisor/choices'?{items:[]}:supervisorPath==='/api/supervisor/requests'?{requests:[]}:{};
          json(write?409:200,write?{error:'PROJECT_FOLDER_AMBIGUOUS'}:{...ambiguous,...list});return;
        }
        return {slot,supervisor:slot?.resource?.feed??null,actions:slot?.resource?.actions??null,requests:slot?.requests??null,
          state:slot?.state??ambiguous,supervisorProjectRoot:slot?.root,supervisorGeneration:slot?.generation??-1,
          userApproval:slot?.resource?.userApproval??unavailableApproval,userChoice:slot?.resource?.userChoice??unavailableChoice,
          autoApprove:slot?.autoApprove??unavailableAutoApprove};
      };
      if(supervisorPath==='/api/supervisor/projects'){
        if(!tokenEquals(req.headers['x-agent-world-token'],token))return json(403,{error:'잘못된 요청 토큰'});
        if(req.method!=='GET')return json(405,{error:'GET 요청이 필요해요.'});
        if(!await selectSupervisor(false,true))return;
        const summaries:SupervisorProjectSummary[]=await Promise.all([...slots.values()].filter(slot=>isRegistered(slot)&&(slot.projectId!==null||slot.state.enabled)).map(async slot=>{
          const {userApproval,userChoice}=handleFor(slot);
          const [approvals,choices,workers]=slot.state.enabled?await Promise.all([userApproval.pending(),userChoice.pending(),slot.resource?.feed.workers()??null]):[[],[],null];
          return {projectId:slot.projectId,name:slot.name,enabled:slot.state.enabled,...(!slot.state.enabled?{cause:slot.state.cause}:{workers}),pendingApprovals:approvals.length,pendingChoices:choices.length};
        }));
        return json(200,summaries);
      }
      if(supervisorPath==='/api/supervisor/approvals'||supervisorPath==='/api/supervisor/choices') {
        if(!tokenEquals(req.headers['x-agent-world-token'],token))return json(403,{error:'잘못된 요청 토큰'});
        if(req.method!=='GET')return json(405,{error:'GET 요청만 받아요.'});
        const selected=await selectSupervisor();if(!selected)return;
        const {slot,userApproval,userChoice}=selected;
        const items=await (supervisorPath==='/api/supervisor/choices'?userChoice:userApproval).pending();
        return json(200,{items:url.searchParams.has('projectId')?items.map(item=>({...item,projectId:slot!.projectId})):items});
      }
      if(supervisorPath==='/api/supervisor/user-approval/verify'||supervisorPath==='/api/supervisor/user-choice/verify') {
        if(req.method!=='POST')return json(405,{error:'POST 요청만 받아요.'});
        if(!req.headers['content-type']?.startsWith('application/json'))return json(415,{error:'JSON만 받아요.'});
        const chunks:Buffer[]=[];let size=0;
        for await(const chunk of req){const buffer=Buffer.from(chunk);size+=buffer.length;if(size>4096)return json(413,{error:'요청 본문이 너무 커요.'});chunks.push(buffer);}
        let body:unknown;try{body=JSON.parse(Buffer.concat(chunks).toString('utf8'));}catch{return json(400,{error:'잘못된 JSON'});}
        const selected=await selectSupervisor(true);if(!selected)return;
        const {userApproval,userChoice}=selected;
        return json(200,await (supervisorPath==='/api/supervisor/user-choice/verify'?userChoice:userApproval).verify(body));
      }
      if (supervisorPath === '/api/supervisor/actions' || supervisorPath.startsWith('/api/supervisor/actions/') || supervisorPath === '/api/supervisor/requests' || supervisorPath.startsWith('/api/supervisor/requests/')) {
        if(!tokenEquals(req.headers['x-agent-world-token'],token))return json(403,{error:'잘못된 요청 토큰'});
        const selected=await selectSupervisor(req.method==='POST'||req.method==='DELETE');if(!selected)return;
        const {actions,requests}=selected;
        if(!actions || !requests)return json(404,{error:'Supervisor가 설정되지 않았어요.'});
        const isAction=supervisorPath.startsWith('/api/supervisor/actions');
        const collection=isAction?'/api/supervisor/actions':'/api/supervisor/requests';
        const id=supervisorPath===collection ? null : supervisorPath.slice(collection.length+1);
        if(isAction && id!==null) {
          if(req.method!=='GET')return json(405,{error:'GET 요청이 필요해요.'});
          const action=actions.get(id);return action?json(200,action):json(404,{error:'실행 기록이 없어요.'});
        }
        if(!isAction && req.method==='GET' && id===null)return json(200,await requests.list());
        if(!isAction && (req.method==='POST' || req.method==='DELETE'))return json(403,{error:'DESKTOP_ONLY'});
        if(req.method!=='POST' || id!==null)return json(405,{error:'허용되지 않은 메서드'});
        if(!req.headers['content-type']?.startsWith('application/json'))return json(415,{error:'JSON만 허용'});
        const chunks:Buffer[]=[];let bytes=0;
        for await(const chunk of req) {const buffer=Buffer.from(chunk);bytes+=buffer.length;if(bytes>128*1024)return json(413,{error:'요청 크기 초과'});chunks.push(buffer);}
        let body:unknown;try {body=JSON.parse(Buffer.concat(chunks).toString('utf8'));}catch {return json(400,{error:'잘못된 JSON'});}
        const reply=await actions.submit(body,'http-read');return json(reply.status,reply.body);
      }
      if (supervisorPath === '/api/supervisor/dashboard') {
        if (!tokenEquals(req.headers['x-agent-world-token'], token)) return json(403, {error: '잘못된 요청 토큰'});
        if (req.method !== 'GET') return json(405, {error: 'GET 요청이 필요해요.'});
        const selected=await selectSupervisor();if(!selected)return;
        const {slot,supervisor,state,supervisorProjectRoot,supervisorGeneration,userApproval,autoApprove}=selected;
        if (!supervisor || !state.enabled || !supervisorProjectRoot) return json(404, {error: 'Supervisor가 설정되지 않았어요.'});
        const project = {projectRoot: supervisorProjectRoot, supervisorDir: state.supervisorDir, feed: supervisor};
        const generation = supervisorGeneration;
        if(slot!.desired!==JSON.stringify([project.supervisorDir,project.projectRoot]))return json(409,{error:'Supervisor 프로젝트가 변경됐어요.'});
        if (slot!.projectId!==null || !supervisorDir) {
          const selected = await resolveSupervisorFolder([{projectCwd: project.projectRoot}]);
          if (!selected.enabled || selected.supervisorDir !== project.supervisorDir) return json(409, {error: 'Supervisor 프로젝트가 변경됐어요.'});
        }
        const [pending, settings] = await Promise.all([
          userApproval.pending().catch(() => null), autoApprove.snapshot().catch(() => null),
        ]);
        const data = await readSupervisorDashboard(project, pending, settings);
        await evaluating;
        if (generation !== slot!.generation || project.feed !== slot!.resource?.feed || project.projectRoot !== slot!.root || !isRegistered(slot!)) {
          return json(409, {error: 'Supervisor 프로젝트가 변경됐어요.'});
        }
        return json(200, data);
      }
      if (supervisorPath === '/api/supervisor/tasks' || supervisorPath.startsWith('/api/supervisor/tasks/')) {
        if (!tokenEquals(req.headers['x-agent-world-token'], token)) return json(403, {error: '잘못된 요청 토큰'});
        if (req.method !== 'GET') return json(405, {error: 'GET 요청이 필요해요.'});
        const selected=await selectSupervisor();if(!selected)return;
        const {slot,supervisor,state,supervisorProjectRoot,supervisorGeneration}=selected;
        if (supervisorPath === '/api/supervisor/tasks') return json(200, supervisor ? await supervisor.list() : {enabled: false, tasks: [], cause:state.enabled?undefined:state.cause});
        const tail = supervisorPath.slice('/api/supervisor/tasks/'.length);
        const isHistory = tail.endsWith('/history');
        const isDiff = tail.endsWith('/diff');
        const query = isHistory ? historyQuery(url.searchParams) : null;
        if (isHistory && !query) return json(400, {error: '잘못된 기록 조회 조건'});
        if (query) await evaluating;
        const feed = supervisor, projectRoot = supervisorProjectRoot;
        if (!feed || (query && !projectRoot)) return json(404, {error: 'Supervisor가 설정되지 않았어요.'});
        let dir: string;
        try { dir = decodeURIComponent(isHistory ? tail.slice(0, -8) : isDiff ? tail.slice(0, -5) : tail); }
        catch { return json(400, {error: '잘못된 과제 경로'}); }
        try {
          if (query) {
            const generation = supervisorGeneration;
            if(slot!.desired!==JSON.stringify([state.supervisorDir,projectRoot]))return json(409,{error:'Supervisor 프로젝트가 변경됐어요.'});
            if (slot!.projectId!==null || !supervisorDir) {
              const selectedDir = state.enabled ? state.supervisorDir : undefined;
              const selected = await resolveSupervisorFolder([{projectCwd: projectRoot}]);
              if (!selected.enabled || selected.supervisorDir !== selectedDir) {
                return json(409, {error: 'Supervisor 프로젝트가 변경됐어요.'});
              }
            }
            const target = await feed.historyTarget(dir);
            const data = await readSessionHistory({...target, roots: historyRoots, cursor: query.cursor});
            await evaluating;
            if (generation !== slot!.generation || feed !== slot!.resource?.feed || projectRoot !== slot!.root || !isRegistered(slot!)) {
              return json(409, {error: 'Supervisor 프로젝트가 변경됐어요.'});
            }
            return json(200, data);
          }
          return json(200, isDiff ? await feed.diff(dir) : await feed.detail(dir));
        }
        catch (error) { if (error instanceof SupervisorFeedError) return json(error.status, {error: '과제 기록을 확인할 수 없어요.'}); throw error; }
      }
      if(runtime&&path==='/api/hooks/activity'){
        if(req.method!=='POST'||req.headers.origin||!req.headers['content-type']?.startsWith('application/json'))return json(403,{error:'허용되지 않은 상태 요청'});
        let raw='',size=0;for await(const chunk of req){size+=chunk.length;if(size>2048)return json(413,{error:'상태 크기 초과'});raw+=chunk;}
        try{
          const id=String(req.headers['x-agent-world-event-terminal']||''),info=runtime.terminal(id).info,event=JSON.parse(raw);raw='';
          const supported=event.type==='claude-limits'?info.limitsSupported:event.type==='agent-turn-complete'?info.notifySupported:event.type==='agy-state'?info.statusSupported:info.approvalSupported;
          if(info.state!=='running'||!supported)throw Error();
          runtime.activity.receive(id,String(req.headers['x-agent-world-event-nonce']||''),Number(req.headers['x-agent-world-event-at']),String(req.headers['x-agent-world-event-proof']||''),event);
          return json(200,{ok:true});
        }catch{return json(403,{error:'상태 이벤트를 확인할 수 없어요.'});}
      }
      if(runtime&&path==='/api/hooks/claude'){
        if(req.method!=='POST'||req.headers.origin||!req.headers['content-type']?.startsWith('application/json'))return json(403,{error:'허용되지 않은 hook 요청'});
        const chunks:Buffer[]=[];let size=0;for await(const chunk of req){size+=chunk.length;if(size>65536)return json(413,{error:'hook 요청 크기 초과'});chunks.push(chunk);}
        let id='';try{
          const terminal=String(req.headers['x-agent-world-hook-terminal']||'');
          if(runtime.terminal(terminal).info.state!=='running'||!runtime.terminal(terminal).info.approvalSupported)throw Error();
          id=String(req.headers['x-agent-world-hook-id']||'');
          const waiting=runtime.approvals.receive(terminal,id,String(req.headers['x-agent-world-hook-proof']||''),JSON.parse(Buffer.concat(chunks).toString('utf8')),Number(req.headers['x-agent-world-hook-at']));
          const close=()=>runtime.approvals.cancelRequest(id);res.once('close',close);
          const result=await waiting;res.off('close',close);if(!res.destroyed)json(200,result||{});
        }catch{json(403,{error:'승인 요청을 확인할 수 없어요.'});}return;
      }
      if(supervisorPath==='/api/workplace/auto-approve'||supervisorPath==='/api/supervisor/auto-approve'){
        // Preserve the settings endpoint's authentication and Origin checks before scope selection.
        if(!tokenEquals(req.headers['x-agent-world-token'],token))return json(403,{error:'전달 연결을 다시 확인해 주세요.'});
        if((req.headers.origin&&req.headers.origin!==`http://${req.headers.host}`)||(req.method!=='GET'&&req.headers.origin!==`http://${req.headers.host}`))return json(403,{error:'허용되지 않은 설정 요청'});
        const selected=await selectSupervisor(req.method!=='GET');if(!selected)return;
        if(await autoApproveRequest(req,res,'/api/workplace/auto-approve',token,selected.autoApprove))return;
      }
      const deskHistory = /^\/api\/workplace\/desks\/([^/]*)\/history$/.exec(supervisorPath);
      if (runtime && deskHistory) {
        if (!tokenEquals(req.headers['x-agent-world-token'], token)) return json(403, {error: '잘못된 요청 토큰'});
        if (req.method !== 'GET') return json(405, {error: 'GET 요청이 필요해요.'});
        const deskId = Number(deskHistory[1]);
        if (!/^(0|[1-9]\d*)$/.test(deskHistory[1]) || !Number.isSafeInteger(deskId)) return json(400, {error: '잘못된 책상 번호'});
        const query = historyQuery(url.searchParams);
        if (!query) return json(400, {error: '잘못된 기록 조회 조건'});
        const findTarget = () => deskHistoryTarget(runtime, runtime.snapshot().desks.find(desk => desk.id === deskId), query.session);
        const target = findTarget();
        if (!target) return json(404, {error: '책상 대화 기록을 찾을 수 없어요.'});
        const data = await readSessionHistory({agent: target.agent, id: target.id, roots: historyRoots, cursor: query.cursor});
        const latest = findTarget();
        if (latest?.agent !== target.agent || latest.id !== target.id || latest.terminalId !== target.terminalId) {
          return json(200, {status: 'changed', message: '대화 기록이 변경됐어요. 처음부터 다시 열어 주세요'});
        }
        return json(200, data);
      }
      let runtimePath=path;
      if(supervisorPath==='/api/supervisor/usage'||supervisorPath==='/api/workplace/usage-limits'){
        if(!tokenEquals(req.headers['x-agent-world-token'],token))return json(403,{error:'전달 연결을 다시 확인해 주세요.'});
        if(req.method!=='GET'){res.setHeader('Allow','GET');return json(405,{error:'GET 요청이 필요해요.'});}
        if(!await selectSupervisor(false,supervisorPath==='/api/workplace/usage-limits'))return;
        runtimePath='/api/workplace/usage-limits';
      }
      if(runtime&&await runtimeRequest(req,res,runtimePath,runtime,token,async since=>{
        await evaluating;
        const slot=compatibilitySlot(),feed=slot?.resource?.feed;
        if(!feed)return null;
        const items=await feed.tokenTotals(since);
        return feed===slot?.resource?.feed?items:null;
      }))return;
      if (req.method === 'GET' && path === '/api/bootstrap') {await evaluating;return json(200, { token,workplace:!!runtime });}
      if (req.method === 'GET' && path === '/api/snapshot') return json(200, store.snapshot());
      if (req.method === 'GET' && path === '/api/events') {
        if (store.changes.listenerCount('change') >= 30) return json(503, { error: '스트림 연결 한도' });
        if(!await selectSupervisor(false,true))return;
        eventClients.set(res,url.searchParams.has('projectId')?url.searchParams.get('projectId')!:undefined);
        res.once('close', () => { eventClients.delete(res);refreshSubscriptions(); });
        res.writeHead(200, { 'Content-Type': 'text/event-stream', Connection: 'keep-alive' });
        const push = () => { if (!res.destroyed && res.writableLength < 1024 * 1024) res.write(`data: ${JSON.stringify(store.snapshot())}\n\n`); else res.destroy(); };
        push(); store.changes.on('change', push);
        const heartbeat = setInterval(() => res.write(': heartbeat\n\n'), 15000);
        res.on('close', () => { clearInterval(heartbeat); store.changes.off('change', push); });
        refreshSubscriptions();
        return;
      }
      if(supervisorPath.startsWith('/api/supervisor/')){
        if(!tokenEquals(req.headers['x-agent-world-token'],token))return json(403,{error:'잘못된 요청 토큰'});
        if(!await selectSupervisor(req.method!=='GET',req.method==='GET'))return;
      }
      if (path.startsWith('/api/')) return json(404, { error: 'API를 찾을 수 없습니다.' });
      if (req.method !== 'GET' && req.method !== 'HEAD') return json(405, { error: '허용되지 않은 메서드' });
      if (devMiddleware) return devMiddleware(req, res, () => json(404, { error: '찾을 수 없습니다.' }));
      const root = resolve(staticRoot||'dist');
      const file = resolve(root, '.' + decodeURIComponent(path === '/' ? '/index.html' : path));
      if (!file.startsWith(root + sep)) return json(403, { error: '허용되지 않은 경로' });
      try {
        const bytes = await readFile(file);
        const mime: Record<string, string> = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon' };
        res.setHeader('Content-Type', mime[extname(file)] || 'application/octet-stream'); res.end(req.method === 'HEAD' ? undefined : bytes);
      } catch { return json(404, { error: '먼저 npm run build를 실행하세요.' }); }
    } catch { if (!res.headersSent) json(500, { error: '요청 처리 실패' }); else res.end(); }
  });
  let usageSnapshotTimer: ReturnType<typeof setInterval> | undefined;
  const stopUsageSnapshot = () => { clearInterval(usageSnapshotTimer); usageSnapshotTimer = undefined; };
  if (runtime) {
    let refreshing = false;
    const refreshUsageSnapshot = async () => {
      if (closed || refreshing) return;
      refreshing = true;
      try {
        await evaluateSupervisor();
        const dirs=[...resources.keys()];
        if (closed || !dirs.length) return;
        const snapshot = await runtime.usageLimits(true);
        if (!closed) await Promise.all(dirs.filter(dir=>resources.has(dir)).map(dir=>writeUsageSnapshot(dir,snapshot,Date.now())));
      } catch {} finally {
        refreshing = false;
      }
    };
    server.once('listening', () => {
      if (closed) return;
      usageSnapshotTimer = setInterval(() => void refreshUsageSnapshot(), 10 * 60 * 1000);
      usageSnapshotTimer.unref();
      void refreshUsageSnapshot();
    });
  }
  const close=server.close;
  const shutdown=()=>{
    closed=true;runtime?.events.off('change',onRuntimeChange);
    for(const resource of resources.values()){resource.actions.close();stopSupervisorPoll(resource);}
    stopUsageSnapshot();eventClients.clear();
  };
  server.close=function(callback) {shutdown();return close.call(this,callback);};
  server.on('close',shutdown);
  if(runtime){attachRuntimeSockets(server,runtime,token);server.on('listening',()=>runtime.configureHookUrl(`http://127.0.0.1:${(server.address() as {port:number}).port}`));}
  return Object.defineProperties(server,{
    userApproval:{value:compatibilityApproval},userChoice:{get:()=>compatibilitySlot()?.resource?.userChoice??unavailableChoice},
    supervisorActions:{get:()=>compatibilitySlot()?.resource?.actions??null},supervisorRequests:{get:()=>compatibilitySlot()?.requests??null},
    supervisorState:{value:()=>({...compatibilitySlot()?.state??ambiguous})},supervisorReady:{value:()=>evaluating ?? Promise.resolve()},
    supervisorFor:{value:(projectId:string|null)=>{
      if(projectId!==null&&(!validProjectId(projectId)||!runtime?.snapshot().projects?.some(project=>project.id===projectId)))return null;
      const slot=slots.get(projectId);return slot?handleFor(slot):null;
    }},
    updateProjectRoot:{value:async()=>(await supervisorProject())?.projectRoot??null}
  }) as WorldServer;
}
