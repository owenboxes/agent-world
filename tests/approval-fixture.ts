import {type TestContext} from 'node:test';
import {mkdtemp,mkdir,writeFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createHash} from 'node:crypto';
import {UserApproval} from '../backend/user-approval.js';

export async function approvalFixture(t:TestContext){
 const root=await mkdtemp(join(tmpdir(),'aw-approval-')),dir=join(root,'supervisor-poc');
 t.after(()=>rm(root,{recursive:true,force:true}));
 await mkdir(join(dir,'one','run'),{recursive:true});
 await writeFile(join(root,'file.txt'),'PRIVATE FILE CONTENT');
 const fileHashes={'file.txt':createHash('sha256').update('PRIVATE FILE CONTENT').digest('hex')};
 await writeFile(join(dir,'one','task.json'),JSON.stringify({title:'Test',prompt:'RISK: high — test\nPRIVATE PROMPT'}));
 const summary={changedFiles:['file.txt'],fileHashes,checks:[{name:'test',pass:true,outputTail:'PRIVATE OUTPUT'}],qa:{verdict:'PASS',report:'PRIVATE REPORT'}};
 await writeFile(join(dir,'one','run','summary.json'),JSON.stringify(summary));
 const run={action:'new',task:1,dir:'one',status:'REVIEW_PENDING'},review={action:'review',task:1,dir:'one',critical:0,important:0};
 await writeFile(join(dir,'tasks.jsonl'),[run,review].map(x=>JSON.stringify(x)).join('\n')+'\n');
 const approvals=new UserApproval(async()=>({supervisorDir:dir,projectRoot:root}));
 return {root,dir,fileHashes,summary,run,review,approvals,log:join(root,'data','user-approvals.jsonl')};
}
