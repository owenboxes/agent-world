import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createHmac,randomUUID} from 'node:crypto';
import {ApprovalBroker} from '../backend/approval.js';

const question={hook_event_name:'PreToolUse',tool_name:'AskUserQuestion',tool_input:{questions:[{question:'어느 폴더?',header:'폴더',options:[{label:'A'},{label:'B'}],multiSelect:false}]}};
function request(broker:ApprovalBroker,terminalId:string,secret:string,payload=question){const id=randomUUID();return broker.receive(terminalId,id,createHmac('sha256',secret).update(id).digest('hex'),payload);}
test('only authenticated owned Claude requests enter the queue and answer exactly once',async()=>{
 const broker=new ApprovalBroker(()=>{},1000);const secret=broker.register('owned');
 assert.throws(()=>request(broker,'other',secret));
 assert.throws(()=>request(broker,'owned','wrong'));
 const pending=request(broker,'owned',secret);const [entry]=broker.snapshot();assert.equal(entry.terminalId,'owned');assert.equal(entry.tool,'AskUserQuestion');
 assert.throws(()=>broker.answer({...entry,terminalId:'other',decision:'allow',answers:{'어느 폴더?':'A'}}));
 assert.throws(()=>broker.answer({...entry,responseToken:'wrong',decision:'allow',answers:{'어느 폴더?':'A'}}));
 assert.throws(()=>broker.answer({...entry,decision:'allow',answers:{}}));
 broker.answer({...entry,decision:'allow',answers:{'어느 폴더?':'A'}});
 const result=await pending;assert.equal(result?.hookSpecificOutput.permissionDecision,'allow');assert.deepEqual(result?.hookSpecificOutput.updatedInput,{...question.tool_input,answers:{'어느 폴더?':'A'}});
 assert.equal(broker.snapshot().length,0);assert.throws(()=>broker.answer({...entry,decision:'allow',answers:{'어느 폴더?':'A'}}));broker.close();
});
test('plan deny returns a reason; nonce replay, unsupported tool and oversized requests are rejected',async()=>{
 const broker=new ApprovalBroker(()=>{},1000),secret=broker.register('owned'),id=randomUUID(),mac=createHmac('sha256',secret).update(id).digest('hex');
 const result=broker.receive('owned',id,mac,{hook_event_name:'PreToolUse',tool_name:'ExitPlanMode',tool_input:{plan:'원문 계획'}});
 assert.throws(()=>broker.receive('owned',id,mac,question));
 const [entry]=broker.snapshot();broker.answer({...entry,decision:'deny',text:'다시 확인'});assert.equal((await result)?.hookSpecificOutput.permissionDecision,'deny');
 assert.throws(()=>request(broker,'owned',secret,{...question,tool_name:'Bash'}));
 assert.throws(()=>request(broker,'owned',secret,{...question,tool_input:{questions:[],extra:'x'.repeat(70000)}} as any));broker.close();
});
test('timeout, disconnect, terminal exit and app shutdown settle without approval and erase request body',async()=>{
 const broker=new ApprovalBroker(()=>{},20),secret=broker.register('owned');
 const timed=request(broker,'owned',secret);await new Promise(r=>setTimeout(r,35));assert.equal(await timed,undefined);assert.equal(broker.snapshot().length,0);
 const pending=request(broker,'owned',secret);broker.cancelTerminal('owned');assert.equal(await pending,undefined);assert.equal(broker.snapshot().length,0);
 assert.throws(()=>request(broker,'owned',secret));const other=broker.register('second'),last=request(broker,'second',other);broker.close();assert.equal(await last,undefined);assert.equal(broker.snapshot().length,0);assert.throws(()=>broker.register('later'));
});
test('duplicate question texts return to native prompt; expiring signed proofs release replay capacity',async()=>{
 const broker=new ApprovalBroker(()=>{},1000),secret=broker.register('owned');
 assert.throws(()=>request(broker,'owned',secret,{...question,tool_input:{questions:[...question.tool_input.questions,...question.tool_input.questions]}}));assert.match(broker.notices.owned,/터미널/);assert.equal(broker.snapshot().length,0);
 const actualNow=Date.now,base=actualNow();try{
  for(let i=0;i<2000;i++){const id=randomUUID(),mac=createHmac('sha256',secret).update(id+':'+base).digest('hex'),waiting=broker.receive('owned',id,mac,question,base),entry=broker.snapshot()[0];broker.answer({...entry,decision:'terminal'});await waiting;}
  assert.throws(()=>request(broker,'owned',secret));Date.now=()=>base+300001;
  const id=randomUUID(),at=Date.now(),proof=createHmac('sha256',secret).update(id+':'+at).digest('hex');const pending=broker.receive('owned',id,proof,question,at);broker.cancelTerminal('owned');assert.equal(await pending,undefined);
  assert.throws(()=>broker.receive('owned',randomUUID(),'wrong',question,base));
 }finally{Date.now=actualNow;broker.close();}
});

test('Claude approval rejects invalid MACs before queuing', t => {
  const broker = new ApprovalBroker(() => {});
  t.after(() => broker.close());
  const secret = broker.register('owned');
  const id = randomUUID();
  const mac = createHmac('sha256', secret).update(id).digest('hex');
  const wrongMac = (mac[0] === '0' ? '1' : '0') + mac.slice(1);
  for (const [label, candidate] of [
    ['same-length mismatch', wrongMac],
    ['short MAC', mac.slice(1)],
    ['non-string MAC', 123 as unknown as string],
  ] as const) {
    assert.throws(() => broker.receive('owned', id, candidate, question),
      { message: '승인 연결이 올바르지 않아요.' }, label);
    assert.deepEqual(broker.snapshot(), [], label);
  }
});

test('Claude approval requires a full string ID and enforces the signed time boundary', t => {
  const broker = new ApprovalBroker(() => {});
  t.after(() => broker.close());
  const secret = broker.register('owned');
  const now = 1_800_000_000_000;
  t.mock.method(Date, 'now', () => now);

  const id = randomUUID();
  for (const [label, candidate, issuedAt] of [
    ['prefixed ID', 'x' + id, now],
    ['suffixed ID', id + 'x', now],
    ['non-string ID', [id] as unknown as string, now],
    ['too old', id, now - 300_001],
    ['too far in the future', id, now + 300_001],
    ['invalid timestamp', id, NaN],
  ] as const) {
    const mac = createHmac('sha256', secret).update(`${candidate}:${issuedAt}`).digest('hex');
    assert.throws(() => broker.receive('owned', candidate, mac, question, issuedAt),
      { message: '승인 연결이 올바르지 않아요.' }, label);
    assert.deepEqual(broker.snapshot(), [], label);
  }

  for (const issuedAt of [now - 300_000, now + 300_000]) {
    const boundaryId = randomUUID();
    const mac = createHmac('sha256', secret).update(`${boundaryId}:${issuedAt}`).digest('hex');
    void broker.receive('owned', boundaryId, mac, question, issuedAt);
    assert.deepEqual(broker.snapshot().map(entry => entry.id), [boundaryId]);
    broker.cancelRequest(boundaryId);
  }
});
