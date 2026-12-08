export const eventDate=(id,e)=>String(id==='hood'?(e.analysis?.date||e.plannedDate||''):(e.reactivationDate||e.date||''));
export const eventEligible=(id,e)=>id==='hood'?['ASSIGNED','FINISHED'].includes(e.status)&&!!eventDate(id,e):['balance','ph'].includes(id)?String(e.type||'').toUpperCase()==='CALDO'||(!e.type&&['AS1','AC1','LMX','BHI'].includes(e.mediumId)):true;
export const eventCovered=(records,id,e,date)=>records.some(r=>r.element===id&&((r.sourceId===e.id&&r.sourceCollection===e.source)||(!r.sourceId&&r.date===date&&r.moment==='UNICA')));
export const eventActor=e=>e.responsibleCode||e.analyst||e.actorCode||'No identificado';
