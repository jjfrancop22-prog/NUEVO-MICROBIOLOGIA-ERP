import {qcPhase} from './qc-intelligence.js';
export const q2Add=(d,n)=>{const x=new Date(d+'T12:00:00Z');x.setUTCDate(x.getUTCDate()+n);return x.toISOString().slice(0,10);};
export const q2Allowed=d=>[2,3,4].includes(new Date(d+'T12:00:00Z').getUTCDay());
export const q2Window=target=>{const weekday=new Date(target+'T12:00:00Z').getUTCDay(),weekend=[0,6].includes(weekday);return {target,weekend,windowStart:weekend?q2Add(target,weekday===6?-2:-3):target,windowEnd:weekend?q2Add(target,weekday===6?3:2):target};};
export function q2Calendar(history,today){
 const done=history.map(x=>x.controls?.Q2).filter(c=>c&&['CONFORME','NO_CONFORME'].includes(c.status)&&/^\d{4}-\d{2}-\d{2}$/.test(c.date||'')).sort((a,b)=>a.date.localeCompare(b.date));
 if(!done.length)return {...q2Window(today),anchor:null,phase:qcPhase(history,today,''),lastDate:''};
 const anchor=done[0].cycleTarget||done[0].date;let target=q2Add(anchor,15),lastDate=done[0].date;
 for(const c of done.slice(1)){if(c.date===lastDate)continue; if(c.cycleTarget){if(c.cycleTarget>=target)target=q2Add(c.cycleTarget,15);}else if(c.date>=q2Window(target).windowStart){while(c.date>=q2Window(q2Add(target,15)).windowStart)target=q2Add(target,15);target=q2Add(target,15);}lastDate=c.date;}
 const phaseAnchor=done.find(c=>['POSITIVO','NEGATIVO'].includes(c.phase));const periods=phaseAnchor?Math.round((Date.parse(target)-Date.parse(phaseAnchor.cycleTarget||anchor))/1296000000):0;
 return {...q2Window(target),anchor,lastDate,phase:qcPhase(history,target,'')};
}
