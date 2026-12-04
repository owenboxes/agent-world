import {test} from 'node:test';
import assert from 'node:assert/strict';
import {TokenTotals} from '../backend/token-totals.js';

const source='header-chat';
const usage=(input:number,cacheRead=0)=>({input,output:3,cacheRead,cacheCreation:0});

test('adds Claude PTY increments separately from Codex and header usage',()=>{
 const totals=new TokenTotals();
 totals.record(source,'header','model',usage(1));
 totals.addPtyCodex('model',usage(2));
 assert.equal(totals.addPtyClaude('model',usage(3,4)),true);
 assert.equal(totals.addPtyClaude('model',usage(5,6)),true);
 assert.equal(totals.addPtyClaude('other',usage(7)),true);
 assert.equal(totals.addPtyClaude('model',usage(-1)),false);
 assert.equal(totals.addPtyClaude('model',usage(Number.MAX_SAFE_INTEGER)),false);
 assert.equal(totals.addPtyClaude('bad/model',usage(1)),false);
 assert.deepEqual(totals.snapshot().items,[
  {source:'app-pty-codex',model:'model',...usage(2)},
  {source:'app-pty-claude',model:'model',...usage(8,10),output:6},
  {source:'app-pty-claude',model:'other',...usage(7)},
  {source,model:'model',...usage(1)},
 ]);
});

test('adds Codex PTY increments per source and model without replacing header counts',()=>{
 const totals=new TokenTotals();
 totals.record(source,'header','model',usage(1));
 totals.addPtyCodex('model',usage(2,4));
 totals.addPtyCodex('model',usage(3,5));
 totals.addPtyCodex('other',usage(7));
 assert.deepEqual(totals.snapshot().items,[
  {source:'app-pty-codex',model:'model',...usage(5,9),output:6},
  {source:'app-pty-codex',model:'other',...usage(7)},
  {source,model:'model',...usage(1)},
 ]);
});

test('keeps the latest cumulative sample per model and adds replacement processes',()=>{
 const totals=new TokenTotals();
 const {since}=totals.snapshot();
 assert.equal(new Date(since).toISOString(),since);
 totals.record(source,'first',' claude.one[1] ',usage(2,14511));
 totals.record(source,'first','claude.one[1]',usage(4,32167));
 totals.record(source,'first','claude_two:2',usage(8));
 const first=[{source,model:'claude.one[1]',...usage(4,32167)},{source,model:'claude_two:2',...usage(8)}];
 assert.deepEqual(totals.snapshot(),{since,items:first});
 totals.close('first');
 totals.close('first');
 assert.deepEqual(totals.snapshot(),{since,items:first});
 totals.record(source,'replacement','claude.one[1]',usage(1,27));
 assert.deepEqual(totals.snapshot(),{since,items:[{source,model:'claude.one[1]',...usage(5,32194),output:6},first[1]]});
 assert.deepEqual(new TokenTotals().snapshot().items,[]);
});

test('a decreasing counter starts a new cumulative sample sequence for that model',()=>{
 const totals=new TokenTotals();
 totals.record(source,'child','model',usage(4,10));
 totals.record(source,'child','model',usage(5,1));
 totals.record(source,'child','model',usage(6,2));
 totals.close('child');
 assert.deepEqual(totals.snapshot().items,[{source,model:'model',...usage(10,12),output:6}]);
});

test('ignores malformed model IDs and invalid counters without replacing a valid sample',()=>{
 const totals=new TokenTotals();
 for(const model of ['', 'invalid/model', 'bad model', 'é', 'a'.repeat(101)])totals.record(source,'child',model,usage(2));
 totals.record(source,'child','model',usage(2));
 for(const invalid of [-1,NaN,'2',Infinity,0.5,Number.MAX_SAFE_INTEGER+1,undefined]){
  totals.record(source,'child','model',{...usage(4),cacheCreation:invalid});
 }
 assert.deepEqual(totals.snapshot().items,[{source,model:'model',...usage(2)}]);
});
