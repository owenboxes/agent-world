import type {AutoApprove} from './auto-approve.js';
import type {IncomingMessage,ServerResponse,Server} from 'node:http';
import {WebSocketServer,WebSocket} from 'ws';
import {ConversationTargetError,type RuntimeManager} from './runtime.js';
import type {SupervisorTokenItem} from './supervisor-feed.js';
import type {ModelSettingsView} from '../shared/workplace.js';
import {tokenEquals} from './token-compare.js';
import {isOnboardingProvider} from './onboarding.js';
import {APP_DEFAULTS,CATALOG,DEFAULT_BY_WORK_TYPE,EFFORTS,WORK_TYPES,loadPolicy,resolve,savePolicy} from '../shared/model-settings.mjs';

export function attachRuntimeSockets(server:Server,runtime:RuntimeManager,token:string){
  const sockets=new WebSocketServer({noServer:true,maxPayload:16384,handleProtocols:()=> 'agent-world'});
  runtime.events.once('shutdown',()=>{for(const ws of sockets.clients)ws.terminate();sockets.close();});
  const send=(socket:WebSocket,value:unknown)=>{if(socket.readyState!==WebSocket.OPEN)return;if(socket.bufferedAmount>1024*1024){socket.close(1013);return;}socket.send(JSON.stringify(value));};
  server.on('upgrade',(req,socket,head)=>{
    const host=req.headers.host;const expected=`127.0.0.1:${req.socket.localPort}`;const local=`localhost:${req.socket.localPort}`;
    const protocols=(req.headers['sec-websocket-protocol']||'').split(',').map(v=>v.trim());
    if((host!==expected&&host!==local)||req.headers.origin!==`http://${host}`||protocols.length!==2||protocols[0]!=='agent-world'||!tokenEquals(protocols[1],token)){socket.destroy();return;}
    let path:string,url:URL;try{url=new URL(req.url||'/',`http://${host}`);path=url.pathname;}catch{socket.destroy();return;}
    const id=path.startsWith('/api/terminal/')?path.slice('/api/terminal/'.length):null;
    const chatMatch=/^\/api\/workplace\/chat\/events\/(\d+)$/.exec(path);
    const authentication=path==='/api/workplace/auth/terminal';
    if(path!=='/api/workplace/events'&&!id&&!chatMatch&&!authentication){socket.destroy();return;}
    const authTerminal=authentication?runtime.claimAuthTerminal():null;
    if(authentication&&!authTerminal){socket.destroy();return;}
    let chat:ReturnType<RuntimeManager['chat']>|null=null;
    if(chatMatch&&url.searchParams.has('runId')){
      const values=url.searchParams.getAll('runId');
      if(values.length!==1||runtime.snapshot().desks.find(d=>d.id===Number(chatMatch[1]))?.terminalId!==values[0]){socket.destroy();return;}
    }
    let entry:ReturnType<RuntimeManager['terminal']>|null=null;try{if(id){entry=runtime.terminal(id);if(entry.info.kind==='chat')throw Error();}if(chatMatch)chat=runtime.chat(Number(chatMatch[1]));}catch{socket.destroy();return;}
    sockets.handleUpgrade(req,socket,head,ws=>{
      if(authTerminal){
        ws.on('close',()=>authTerminal.close());
        ws.on('message',data=>{
          try{
            const message=JSON.parse(data.toString());
            if(!message||typeof message!=='object'||Array.isArray(message))throw Error();
            if(message.type==='input'&&Object.keys(message).length===2)authTerminal.input(message.data);
            else if(message.type==='resize'&&Object.keys(message).length===3)authTerminal.resize(message.cols,message.rows);
            else throw Error();
          }catch{send(ws,{type:'error',message:'터미널 요청을 처리할 수 없어요.'});}
        });
        authTerminal.open(data=>send(ws,{type:'output',data}),()=>{send(ws,{type:'exit'});ws.close();});
      }else if(chat){
        const current=chat;send(ws,{type:'snapshot',...current.snapshot()});
        const item=(item:unknown)=>send(ws,{type:'item',item});const state=(value:unknown)=>send(ws,{type:'state',...value as object});
        current.events.on('item',item);current.events.on('state',state);
        ws.on('close',()=>{current.events.off('item',item);current.events.off('state',state);});
      }else if(entry&&id){
        const terminal=entry;
        send(ws,{type:'output',data:terminal.output});send(ws,{type:'state',state:terminal.info.state});
        const output=(data:string)=>send(ws,{type:'output',data});const exit=(exitCode:number)=>send(ws,{type:'exit',exitCode});
        terminal.events.on('data',output);terminal.events.on('exit',exit);
        ws.on('message',data=>{try{const message=JSON.parse(data.toString());if(message.type==='input')runtime.input(id,message.data);else if(message.type==='resize')runtime.resize(id,message.cols,message.rows);else throw Error();}catch{send(ws,{type:'error',message:'터미널 요청을 처리할 수 없어요.'});}});
        ws.on('close',()=>{terminal.events.off('data',output);terminal.events.off('exit',exit);});
      }else{
        const update=()=>send(ws,{type:'snapshot',snapshot:runtime.snapshot()});runtime.events.on('change',update);update();ws.on('close',()=>runtime.events.off('change',update));
      }
      ws.on('error',()=>{});
    });
  });
  server.on('close',()=>{for(const ws of sockets.clients)ws.terminate();sockets.close();runtime.close();});
}
export async function autoApproveRequest(req:IncomingMessage,res:ServerResponse,path:string,token:string,setting:AutoApprove):Promise<boolean>{
  if(path!=='/api/workplace/auto-approve')return false;
  const respond=(status:number,value:unknown)=>{res.writeHead(status,{'Content-Type':'application/json; charset=utf-8'});res.end(JSON.stringify(value));};
  if(!tokenEquals(req.headers['x-agent-world-token'],token)){respond(403,{error:'전달 연결을 다시 확인해 주세요.'});return true;}
  if((req.headers.origin && req.headers.origin!==`http://${req.headers.host}`)||(req.method!=='GET'&&req.headers.origin!==`http://${req.headers.host}`)){respond(403,{error:'허용되지 않은 설정 요청'});return true;}
  try{
    if(req.method==='GET'){respond(200,await setting.snapshot());return true;}
    if(req.method!=='POST'||!req.headers['content-type']?.startsWith('application/json')){respond(405,{error:'JSON POST 요청이 필요해요.'});return true;}
    const chunks:Buffer[]=[];let size=0;
    for await(const data of req){size+=data.length;if(size>16384){respond(413,{error:'요청 크기를 초과했어요.'});return true;}chunks.push(data);}
    const body=JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if(!body||typeof body!=='object'||Array.isArray(body)||Object.keys(body).length!==1||typeof body.enabled!=='boolean'){respond(400,{error:'자동 승인 설정을 확인해 주세요.'});return true;}
    const current=await setting.snapshot();if(!current.available){respond(409,{error:current.reason});return true;}
    await setting.update(body.enabled);respond(200,await setting.snapshot());
  }catch(error){
    if(error instanceof SyntaxError){respond(400,{error:'자동 승인 설정을 확인해 주세요.'});return true;}
    const current=await setting.snapshot();
    respond(current.available?400:409,{error:current.available?'자동 승인 설정을 저장하지 못했어요.':current.reason});
  }
  return true;
}
const modelSettingsUnavailable='이 실행에서는 모델 설정을 사용할 수 없어요.';
function projectScope(value:unknown):string|undefined{
  if(value===undefined)return;
  if(typeof value!=='string'||!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$(?![\s\S])/i.test(value))throw Error('프로젝트를 확인해 주세요.');
  return value;
}

async function modelSettingsView(settings:RuntimeManager['modelSettings']):Promise<ModelSettingsView>{
  const loaded=settings?await loadPolicy(settings.file):{policy:{version:APP_DEFAULTS.version},error:modelSettingsUnavailable};
  const {policy}=loaded;
  const header=Object.fromEntries(WORK_TYPES.map(workType=>[workType,resolve({agent:'claude',workType,policy})])) as ModelSettingsView['next']['header'];
  return{
    available:!!settings,file:settings?.store??null,policy,catalog:CATALOG,efforts:EFFORTS,workTypes:WORK_TYPES,defaultByWorkType:DEFAULT_BY_WORK_TYPE,
    next:{claude:resolve({agent:'claude',policy}),codex:resolve({agent:'codex',policy}),antigravity:resolve({agent:'antigravity',policy}),header},
    ...('error' in loaded?{loadError:loaded.error}:{})
  };
}

const ptyReadResponses=new WeakMap<Promise<void>,Promise<boolean>>();

async function readPtyTokens(runtime:RuntimeManager){
  try{
    const read=runtime.refreshPtyTokens();
    const pending=ptyReadResponses.get(read);
    if(pending)return pending;
    const response=new Promise<boolean>(resolve=>{
      const timer=setTimeout(()=>resolve(false),250);
      const settle=(ok:boolean)=>{clearTimeout(timer);resolve(ok);};
      void read.then(()=>settle(true),()=>settle(false));
    });
    ptyReadResponses.set(read,response);
    return response;
  }catch{return false;}
}

export async function runtimeRequest(req:IncomingMessage,res:ServerResponse,path:string,runtime:RuntimeManager,token:string,supervisorTokens?:(since:string)=>Promise<SupervisorTokenItem[]|null>):Promise<boolean>{
  if(!path.startsWith('/api/workplace'))return false;
  const respond=(status:number,value:unknown)=>{res.writeHead(status,{'Content-Type':'application/json; charset=utf-8'});res.end(JSON.stringify(value));};
  const isOnboarding=path==='/api/workplace/onboarding'||path==='/api/workplace/auth/status'||path==='/api/workplace/auth/login'||path==='/api/workplace/auth/logout';
  if(!tokenEquals(req.headers['x-agent-world-token'],token)){respond(403,isOnboarding?{ok:false,error:'token'}:{error:'전달 연결을 다시 확인해 주세요.'});return true;}
  const isModelSettings=path==='/api/workplace/model-settings';
  const isUsageLimits=path==='/api/workplace/usage-limits';
  const isProjects=path==='/api/workplace/projects'||path==='/api/workplace/projects/plan';
  try{
    if(isOnboarding){
      if((req.headers.origin&&req.headers.origin!==`http://${req.headers.host}`)||(req.method!=='GET'&&req.headers.origin!==`http://${req.headers.host}`)){respond(403,{ok:false,error:'origin'});return true;}
      if(req.method==='GET'&&path==='/api/workplace/onboarding'){respond(200,await runtime.onboarding.read());return true;}
    }
    if(req.method==='GET'&&path==='/api/workplace'){respond(200,runtime.snapshot());return true;}
    if(isUsageLimits&&req.method!=='GET'){
      res.setHeader('Allow','GET');
      respond(405,{error:'GET 요청이 필요해요.'});return true;
    }
    if(isModelSettings||isUsageLimits||isProjects){
      if((req.headers.origin&&req.headers.origin!==`http://${req.headers.host}`)||(req.method!=='GET'&&req.headers.origin!==`http://${req.headers.host}`)){respond(403,{error:'허용되지 않은 설정 요청'});return true;}
      if(isProjects&&req.method==='GET'&&path==='/api/workplace/projects/plan'){
        const {rootCwd,candidateDeskIds,personalDeskIds}=await runtime.planProjects();
        respond(200,{rootCwd,candidateDeskIds,personalDeskIds});return true;
      }
      if(isUsageLimits){
        const [limits,ptyRead]=await Promise.all([
          runtime.usageLimits(true),
          readPtyTokens(runtime),
        ]);
        const {since,items}=runtime.tokenTotals();
        let supervisorItems:SupervisorTokenItem[]|null=null;
        try{supervisorItems=await supervisorTokens?.(since)??null;}catch{/* Keep the other usage data available. */}
        const unavailable=[];
        if(!ptyRead||runtime.ptyCodexTokensUnavailable())unavailable.push({source:'app-pty-codex'});
        if(!ptyRead||runtime.ptyClaudeTokensUnavailable())unavailable.push({source:'app-pty-claude'});
        unavailable.push({source:'app-pty-agy'});
        if(supervisorItems===null)unavailable.push({source:'supervisor'});
        respond(200,{...limits,tokens:{since,items:[...items,...(supervisorItems??[])],unavailable}});
        return true;
      }
      if(isModelSettings&&req.method==='GET'){respond(200,await modelSettingsView(runtime.modelSettings));return true;}
    }
    if(path==='/api/workplace/chat/rotation'){
      if(req.method==='GET'){
        const query=new URL(req.url||'/',`http://${req.headers.host}`).searchParams;
        const rotation=runtime.rotationFor(projectScope(query.has('projectId')?query.get('projectId'):undefined));
        await rotation.initialize();respond(200,rotation.snapshot());return true;
      }
      if(req.headers.origin!==`http://${req.headers.host}`){respond(403,{error:'허용되지 않은 설정 요청'});return true;}
    }
    if(path.startsWith('/api/workplace/desk-chat/')&&req.headers.origin!==`http://${req.headers.host}`){respond(403,{error:'허용되지 않은 대화 요청'});return true;}
    if(req.method!=='POST'||!req.headers['content-type']?.startsWith('application/json')){respond(405,isOnboarding?{ok:false,error:'invalid'}:{error:'JSON POST 요청이 필요해요.'});return true;}
    const chunks:Buffer[]=[];let size=0;const limit=path==='/api/workplace/chat/send'||path==='/api/workplace/desk-chat/send'?262144:path==='/api/workplace/approval'?65536:16384;for await(const data of req){size+=data.length;if(size>limit){respond(413,isOnboarding?{ok:false,error:'invalid'}:{error:'요청 크기를 초과했어요.'});return true;}chunks.push(data);}
    const body=JSON.parse(Buffer.concat(chunks).toString('utf8'));
    switch(path){
      case '/api/workplace/projects':respond(200,await runtime.applyProjectMigration({name:body?.name,rootCwd:body?.rootCwd,deskIds:body?.deskIds}));break;
      case '/api/workplace/onboarding':{
        const result=await runtime.onboarding.save(body);respond(result.ok?200:400,result);break;
      }
      case '/api/workplace/auth/status':
      case '/api/workplace/auth/login':
      case '/api/workplace/auth/logout':{
        if(!body||typeof body!=='object'||Array.isArray(body)||Object.keys(body).length!==1||!Object.hasOwn(body,'provider')||!isOnboardingProvider(body.provider)){respond(400,{ok:false,error:'invalid'});break;}
        const operation=path==='/api/workplace/auth/status'?'status':path==='/api/workplace/auth/login'?'login':'logout';
        const result=await runtime.onboarding.auth(body.provider,operation);respond(result.ok?200:409,result);break;
      }
      case '/api/workplace/model-settings':{
        const settings=runtime.modelSettings;
        if(!settings){respond(409,{error:modelSettingsUnavailable});break;}
        const result=await savePolicy(settings.file,body);
        if(!result.ok){respond(400,{error:result.reason});break;}
        respond(200,await modelSettingsView(settings));break;
      }
      case '/api/workplace/chat/rotation':{
        const rotation=runtime.rotationFor(projectScope(body.projectId));await rotation.update(body.enabled);respond(200,rotation.snapshot());break;
      }
      case '/api/workplace/chat/start':respond(200,await runtime.startChat({deskId:body.deskId,resume:body.resume,key:body.key,workType:body.workType,taskKey:body.taskKey,...conversationFields(body)}));break;
      case '/api/workplace/chat/send':respond(200,runtime.sendChat({deskId:body.deskId,text:body.text,key:body.key,...targetField(body)}));break;
      case '/api/workplace/chat/stop':respond(200,runtime.stopChat(body.deskId,body.target));break;
      case '/api/workplace/desk-chat/prepare':respond(200,await runtime.prepareDeskChat(body));break;
      case '/api/workplace/desk-chat/start':{
        if(!body||typeof body!=='object'||Array.isArray(body)||Object.keys(body).some(key=>!['deskId','runId','key','conversationId','target','newConversation'].includes(key)))throw Error('저장된 대화 ID로만 이어갈 수 있어요.');
        respond(200,await runtime.startDeskChat({deskId:body?.deskId,runId:body?.runId,key:body?.key,...conversationFields(body)}));break;
      }
      case '/api/workplace/desk-chat/send':respond(200,runtime.sendDeskChat({deskId:body?.deskId,runId:body?.runId,text:body?.text,key:body?.key,...targetField(body)}));break;
      case '/api/workplace/desk-chat/stop':respond(200,runtime.stopDeskChat(body?.deskId,body?.runId,body?.target));break;
      case '/api/workplace/dismiss-layout-notice':respond(200,runtime.dismissLayoutNotice());break;
      case '/api/workplace/header':respond(200,await runtime.setHeader(body.deskId,projectScope(body.projectId)));break;
      case '/api/workplace/layout':respond(200,await runtime.updateLayout(body.desks));break;
      case '/api/workplace/launch':respond(200,await runtime.launch({provider:body.provider,cwd:body.cwd,deskId:body.deskId,key:body.key,displayName:body.displayName}));break;
      case '/api/workplace/reopen':respond(200,await runtime.reopen({deskId:body.deskId,key:body.key,resume:body.resume}));break;
      case '/api/workplace/desk-folder':respond(200,await runtime.changeDeskFolder({deskId:body.deskId,cwd:body.cwd}));break;
      case '/api/workplace/create':respond(200,await runtime.create(body));break;
      case '/api/workplace/stop':respond(200,runtime.stop(body.id));break;
      case '/api/workplace/approval':runtime.approvals.answer(body);respond(200,{notice:body.decision==='allow'?'승인 전달됨':body.decision==='deny'?'거절 전달됨':'터미널에서 답해 주세요.'});break;
      default:respond(404,{error:'지원하지 않는 작업이에요.'});
    }
  }catch(e){
    if(e instanceof ConversationTargetError)respond(409,{error:e.message,code:e.code});
    else respond(400,isOnboarding?{ok:false,error:'invalid'}:{error:isModelSettings?'모델 설정 요청을 처리할 수 없어요.':!isUsageLimits&&e instanceof Error?e.message:'요청을 처리할 수 없어요.'});
  }return true;
}
function targetField(body:Record<string,unknown>){return body&&Object.hasOwn(body,'target')?{target:body.target}:{};}
function conversationFields(body:Record<string,unknown>){
  return {...targetField(body),...(Object.hasOwn(body,'conversationId')?{conversationId:body.conversationId}:{}),...(Object.hasOwn(body,'newConversation')?{newConversation:body.newConversation}:{})};
}
