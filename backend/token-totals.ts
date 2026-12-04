export type PtyTokenSource='app-pty-codex'|'app-pty-claude';
type TokenSource='header-chat'|PtyTokenSource;
export type TokenUsage={input:number;output:number;cacheRead:number;cacheCreation:number};
type TokenItem=TokenUsage&{source:TokenSource;model:string};

export function isCount(value:unknown):value is number{
 return typeof value==='number'&&Number.isSafeInteger(value)&&value>=0;
}

export function tokenModelId(value:unknown){
 if(typeof value!=='string')return undefined;
 const id=value.trim();
 return /^[A-Za-z0-9_.:\[\]-]{1,100}$/.test(id)?id:undefined;
}

function addItem(items:Map<string,TokenItem>,key:string,item:TokenItem){
 const prior=items.get(key);
 items.set(key,prior?{
  source:item.source,model:item.model,input:prior.input+item.input,output:prior.output+item.output,
  cacheRead:prior.cacheRead+item.cacheRead,cacheCreation:prior.cacheCreation+item.cacheCreation,
 }:item);
}

export class TokenTotals{
 readonly since=new Date().toISOString();
 private readonly closed=new Map<string,TokenItem>();
 private readonly active=new Map<string,Map<string,TokenItem>>();

 record(source:'header-chat',processKey:string,model:unknown,usage:unknown){
  const modelId=tokenModelId(model);
  if(!modelId||!usage||typeof usage!=='object')return;
  const {input,output,cacheRead,cacheCreation}=usage as Partial<Record<keyof TokenUsage,unknown>>;
  if(!isCount(input)||!isCount(output)||!isCount(cacheRead)||!isCount(cacheCreation))return;

  let processItems=this.active.get(processKey);
  if(!processItems){processItems=new Map();this.active.set(processKey,processItems);}
  const key=`${source}:${modelId}`,prior=processItems.get(key);
  if(prior&&(input<prior.input||output<prior.output||cacheRead<prior.cacheRead||cacheCreation<prior.cacheCreation)){
   addItem(this.closed,key,prior);
  }
  processItems.set(key,{source,model:modelId,input,output,cacheRead,cacheCreation});
 }

 addPtyCodex(model:string,usage:TokenUsage){
  return this.addPty('app-pty-codex',model,usage);
 }

 addPtyClaude(model:string,usage:TokenUsage){
  return this.addPty('app-pty-claude',model,usage);
 }

 private addPty(source:PtyTokenSource,model:string,usage:TokenUsage){
  const modelId=tokenModelId(model);
  if(!modelId)return false;
  const key=`${source}:${modelId}`,prior=this.closed.get(key);
  if(!(['input','output','cacheRead','cacheCreation'] as const).every(field=>
   isCount(usage[field])&&isCount(usage[field]+(prior?.[field]??0))))return false;
  addItem(this.closed,key,{source,model:modelId,...usage});
  return true;
 }

 close(processKey:string){
  const processItems=this.active.get(processKey);
  if(!processItems)return;
  for(const [key,item] of processItems)addItem(this.closed,key,item);
  this.active.delete(processKey);
 }

 snapshot(){
  const items=new Map(this.closed);
  for(const processItems of this.active.values()){
   for(const [key,item] of processItems)addItem(items,key,item);
  }
  return {since:this.since,items:Array.from(items.values(),item=>({...item}))};
 }
}
