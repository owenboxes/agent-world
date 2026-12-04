import {deskBounds,type Desk,type ProviderId} from '../shared/workplace.js';
export interface CreationInput {kind:'individual'|'project';cwd:string;members:{provider:ProviderId;displayName?:string}[];deskId?:number;key:string;
}
export function partyLayout(desks:Desk[],ids:number[]):Desk[]{
 for(let z=deskBounds.top;z<=deskBounds.bottom-2.75;z+=.5)for(let x=deskBounds.left;x<=deskBounds.right-2.75;x+=.5){
  const points=ids.map((id,i)=>({id,x:x+(i%2)*2.75,z:z+Math.floor(i/2)*2.75}));
  if(points.every(p=>desks.every(d=>ids.includes(d.id)||Math.hypot(d.x-p.x,d.z-p.z)>3.3)))return desks.map(d=>points.find(p=>p.id===d.id)?{...d,...points.find(p=>p.id===d.id)!}:d);
 }throw Error('인접한 빈 공간이 없어요. 책상 배치를 조정한 뒤 다시 시도해 주세요.');
}
