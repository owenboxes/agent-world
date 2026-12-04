import {test} from 'node:test';
import assert from 'node:assert/strict';
import {queueItemDetail,rotationFirstMessage} from '../backend/header-rotation.js';

test('queue details parse supported IDs and require an exact heading',()=>{
 for(const [next,id] of [['S4 앱이 이어짐','S4'],['5-1. WP7 작업','5-1'],['3-3d. HUD','3-3d']]){
  const buffer=Buffer.from(`## S\n잘못된 짧은 ID\n## ${id}x\n잘못된 긴 ID\n## ${id}  \r\n\n상세 본문\n### 하위 제목\n추가 내용\n\n## 다음\n다른 본문`);
  assert.deepEqual(queueItemDetail(buffer,next),{id,text:'상세 본문\n### 하위 제목\n추가 내용',truncated:false});
 }
 assert.equal(queueItemDetail(Buffer.from('## 한글\n본문'),'한글 시작'),null);
 assert.equal(queueItemDetail(Buffer.from('## S\n본문\n## S4x\n본문'),'S4 작업'),null);
 assert.equal(queueItemDetail(Buffer.from('## S4\n \n## S5\n본문'),'S4 작업'),null);
});

test('queue details truncate Korean and supplementary characters at a valid UTF-8 boundary',()=>{
 for(const body of ['한'.repeat(1400),'a'.repeat(4095)+'😀끝']){
  const detail=queueItemDetail(Buffer.from(`## S4\n${body}`),'S4 작업');
  assert.ok(detail);assert.equal(detail.truncated,true);
  const bytes=Buffer.from(detail.text);assert.ok(bytes.length<=4096);
  assert.ok(body.startsWith(detail.text));assert.doesNotMatch(detail.text,/\uFFFD/);
  assert.deepEqual(Buffer.from(bytes.toString('utf8')),bytes);
  assert.match(rotationFirstMessage(2,'S4 작업',detail),/이하 생략 — docs\/QUEUE_DETAILS\.md '## S4' 참조\)/);
 }
 const exact=queueItemDetail(Buffer.from('## S4\n'+'a'.repeat(4096)),'S4 작업');
 assert.equal(exact?.truncated,false);
});

test('first message carries next item and detail or the missing-detail guidance',()=>{
 const detail=queueItemDetail(Buffer.from('## S4\n구현할 상세'),'S4 앱이 이어짐');
 const message=rotationFirstMessage(3,'S4 앱이 이어짐',detail);
 assert.match(message,/새 세션입니다\(자동 교체 #3\)/);
 assert.match(message,/HANDOFF\.md는 필요할 때 해당 부분만 검색해 읽으세요\./);
 assert.ok(message.includes('다음 할 일: S4 앱이 이어짐\n\n[대기열 상세 docs/QUEUE_DETAILS.md ## S4]\n구현할 상세'));
 assert.doesNotMatch(message,/이하 생략/);
 assert.match(rotationFirstMessage(1,'S4 작업',queueItemDetail(Buffer.from('## S5\n다른 상세'),'S4 작업')),/대기열 상세 없음 — 필요하면 docs\/QUEUE_DETAILS\.md 검색\)/);
 const next='S4  '+ '가'.repeat(600);
 assert.ok(rotationFirstMessage(1,next,null).includes(`다음 할 일: ${next.slice(0,500)}\n(`));
});
