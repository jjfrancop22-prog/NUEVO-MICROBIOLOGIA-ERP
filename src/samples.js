import './qc-center-390.css';
import {q2Calendar,q2Allowed} from './q2-calendar.js';
import { enhanceQcAnalytics } from './qc-analytics-238.js';
import { enhanceQcExpediente } from './qc-expediente-236.js';
import { enhanceQcExpediente237 } from './qc-expediente-237.js';
import { openQcOperation, showQcLoadedIndicators } from './qc-operations-234.js';
import { enhanceQcHistory } from './qc-history-235.js';
import { enhanceQcPlanner } from './qc-premium-233.js';
import {qcPhase,qcPhaseFor,qcResources,qcVerdict} from './qc-intelligence';
import {db} from './firebase';
import {collection,doc,query,orderBy,limit,onSnapshot,runTransaction,serverTimestamp,getDoc,getDocs,setDoc,arrayUnion,getCountFromServer,startAfter,where} from 'firebase/firestore';
let dailyControls=[];let unsubDaily=null;
// V1.0.255: ventana viva pequeña + historial paginado bajo demanda.
const SAMPLE_PAGE_SIZE=10;
const SAMPLE_HISTORY_BATCH=100;

const METRIC_CACHE_KEY='microSamples_globalMetrics_v282';
// El resumen remoto no está provisionado ni autorizado en las reglas actuales.
// No abrir listeners a documentos inaccesibles: evita permission-denied y lecturas fallidas.
const SUMMARY_PATH=null;
let summaryUnsubscribe=null;let summaryVerified=false;
function saveMetricCache(){try{sessionStorage.setItem(METRIC_CACHE_KEY,JSON.stringify({total:sampleTotal,...globalMetrics}));}catch(_){}}
// Los indicadores globales solo provienen de agregaciones confirmadas por Firebase.
// El historial paginado NUNCA debe reemplazarlos por cifras parciales.
function resolveMetricsFromCompleteHistory(){
 // Respaldo verificado: solo cuando Firestore entregó la última página del historial.
 // Nunca publicar el tamaño de una ventana parcial como total global.
 if(!historyExhausted || historyError || !recentSnapshotReady)return;
 const all=new Map([...historicalSamples,...pendingSamples,...recentSamples].map(r=>[r.id,r]));
 const rows=[...all.values()];
 // Si existe un conteo remoto, comprobar integridad del historial antes de usarlo.
 // Si el conteo agregado falló, la consulta histórica COMPLETA es una fuente válida.
 // El historial completo es la fuente del total visible cuando difiere de la agregación.
 // Solo se aplica tras confirmar la última página; nunca usar una ventana parcial.
 sampleTotal=rows.length;
 if(globalMetrics.finished===null)globalMetrics.finished=rows.filter(r=>r.status==='FINISHED').length;
 if(globalMetrics.duplicates===null)globalMetrics.duplicates=rows.filter(r=>!!r.parentId).length;
 if(sampleTotal!==null && globalMetrics.finished!==null && globalMetrics.duplicates!==null){
  metricError='';saveMetricCache();
 }
}

function cachedMetrics(){try{return JSON.parse(sessionStorage.getItem(METRIC_CACHE_KEY)||'{}')}catch{return {}}}
const initialMetrics=cachedMetrics();
let globalMetrics={finished:null,duplicates:null};
let historyAutoRunning=false;
let pendingReady={RECEIVED:false,ASSIGNED:false};
let recentSnapshotReady=false;
let historyError="";
let historyAutoStarted=false;
let sampleTotal=null,sampleListenerToken=0;
let remoteSampleCount=null;
let metricsRefreshing=false;
let metricError="";
let recentSamples=[],historicalSamples=[],pendingSamples=[],historicalCursor=null;
let historyLoading=false,historyExhausted=false,unsubPending=null;
let countRefreshTimer=null,countRefreshSeq=0;
function refreshSampleCount(el,user,profile,{immediate=false}={}){
 if(countRefreshTimer)clearTimeout(countRefreshTimer);
 const token=sampleListenerToken,seq=++countRefreshSeq;
 countRefreshTimer=setTimeout(async()=>{
  countRefreshTimer=null;
  const tasks=[
   ['total',collection(db,'microSamples')],
   ['finished',query(collection(db,'microSamples'),where('status','==','FINISHED'))]
  ];
  metricsRefreshing=true;
  const results=await Promise.allSettled(tasks.map(([,ref])=>getCountFromServer(ref)));
  if(token!==sampleListenerToken||seq!==countRefreshSeq)return;
  metricsRefreshing=false;
  const errors=[];
  results.forEach((result,i)=>{
   const name=tasks[i][0];
   if(result.status==='fulfilled'){
    const value=result.value.data().count;
    if(name==='total'){remoteSampleCount=value; if(!historyExhausted || historyError || !recentSnapshotReady)sampleTotal=value;}
    else globalMetrics[name]=value;
   }else{
    console.warn('Indicador global '+name+' no disponible:',result.reason);
    errors.push(name);
   }
  });
  // El conteo de duplicados usa el historial completo ya cargado; evita una consulta
  // por desigualdad sobre parentId que puede requerir índice o excluir documentos.
  resolveMetricsFromCompleteHistory();
  metricError=errors.length && (sampleTotal===null || globalMetrics.finished===null)?'Conteo remoto pendiente: '+errors.join(', ')+'.':'';
  saveMetricCache();
  if(el.isConnected)display(el,user,profile);
 },immediate?0:1200);
}
function subscribeSummary(el,user,profile){
 if(!SUMMARY_PATH)return;
 if(summaryUnsubscribe){summaryUnsubscribe();summaryUnsubscribe=null;}
 summaryVerified=false;
 summaryUnsubscribe=onSnapshot(doc(db,...SUMMARY_PATH),snap=>{
  if(!el.isConnected)return;
  if(snap.exists()){
   const v=snap.data();
   if(Number.isInteger(v.total)&&v.total>=0)sampleTotal=v.total;
   if(Number.isInteger(v.finished)&&v.finished>=0)globalMetrics.finished=v.finished;
   if(Number.isInteger(v.duplicates)&&v.duplicates>=0)globalMetrics.duplicates=v.duplicates;
   summaryVerified=true;saveMetricCache();display(el,user,profile);
  }
 },err=>console.warn('Resumen no disponible; se utiliza historial:',err));
}

function updateLocalSample(id,patch){
 const apply=rows=>rows.map(r=>r.id===id?{...r,...patch}:r);
 recentSamples=apply(recentSamples);historicalSamples=apply(historicalSamples);pendingSamples=apply(pendingSamples);
 mergeSampleWindows();
}
const mergeSampleWindows=()=>{
 const byId=new Map();
 for(const r of [...historicalSamples,...recentSamples,...pendingSamples]){
  const previous=byId.get(r.id);const stamp=x=>x?.updatedAt?.toMillis?.()??0;
  if(!previous||stamp(r)>=stamp(previous))byId.set(r.id,r);
 }
 records=[...byId.values()].sort((a,b)=>{
  const ta=a.createdAt?.seconds??0,tb=b.createdAt?.seconds??0;
  return tb-ta||String(b.id).localeCompare(String(a.id));
 });
};
async function loadSampleHistory(el,user,profile){
 if(historyLoading||historyExhausted||!historicalCursor)return false;
 historyLoading=true;
 try{
  const q=query(collection(db,'microSamples'),orderBy('createdAt','desc'),startAfter(historicalCursor),limit(SAMPLE_HISTORY_BATCH));
  const snap=await getDocs(q);
  historicalCursor=snap.docs.at(-1)||historicalCursor;
  if(snap.size<SAMPLE_HISTORY_BATCH)historyExhausted=true;
  const old=new Map(historicalSamples.map(r=>[r.id,r]));
  for(const d of snap.docs)old.set(d.id,{id:d.id,...d.data()});
  historicalSamples=[...old.values()];mergeSampleWindows();
  historyError='';
  return true;
 }catch(e){historyError='No se pudo completar la consulta histórica: '+e.message;console.warn(historyError);return false;}
 finally{historyLoading=false;}
}
async function ensureAnalyticalHistory(el,user,profile){
 if(historyAutoRunning||historyExhausted||!historicalCursor)return;
 historyAutoRunning=true;const token=sampleListenerToken;
 try{
  while(token===sampleListenerToken&&!historyExhausted&&historicalCursor){
   const ok=await loadSampleHistory(el,user,profile);
   if(!ok)break; // Nunca reintentar indefinidamente si Firebase falla.
  }
 }finally{
  if(token===sampleListenerToken){historyAutoRunning=false;mergeSampleWindows();resolveMetricsFromCompleteHistory();if(el.isConnected)display(el,user,profile);}
 }
}
const dailyKey=(date,parameter)=>date+'__'+({'Coliformes fecales':'fecales','Coliformes totales':'totales','E. coli':'ecoli'}[parameter]||'unknown');
// V1.0.255: valores iniciales desde planificación, editables; la jornada QC nace exclusivamente de la fecha REAL del ensayo finalizado.
// La fecha prevista de asignación nunca constituye evidencia de ejecución.
const controlDate=r=>['ASSIGNED','FINISHED'].includes(r.status)?(r.analysis?.date||r.plannedDate||''):'';
// Jornadas previstas visibles para planificación; solo FINISHED constituye ejecución QC.
const dailyRows=()=>{const map=new Map();const ensure=(date,parameter)=>{const id=dailyKey(date,parameter);if(!map.has(id))map.set(id,{id,date,parameter,codes:new Set(),executedCodes:new Set(),plannedCodes:new Set(),plannedItems:[],confirmedCodes:new Set()});return map.get(id);};for(const r of records){if(!['ASSIGNED','FINISHED'].includes(r.status))continue;const actual=controlDate(r);const active=actual&&actual<=plannerDay();const date=actual||r.plannedDate;if(!/^\d{4}-\d{2}-\d{2}$/.test(date||''))continue;for(const parameter of r.parameters||[]){const row=ensure(date,parameter);row.codes.add(r.code);if(active){row.executedCodes.add(r.code);if(r.analysis?.date)row.confirmedCodes.add(r.code);}else{row.plannedCodes.add(r.code);row.plannedItems.push({id:r.id,code:r.code,time:r.plannedTime||'',analyst:r.analyst||''});}}}return [...map.values()].sort((a,b)=>b.date.localeCompare(a.date)||a.parameter.localeCompare(b.parameter));};
// V1.0.255: Planificador de recursos QC. Lectura puntual, sin listeners adicionales.
let plannerMedia=[],plannerReactions=[],plannerLoaded=false,plannerError='',plannerLoading=false,plannerAutoRequested=false;
let plannerFetchPromise=null;
async function loadPlannerResources(el,user,profile,{force=false}={}){
 if(plannerFetchPromise)return plannerFetchPromise;
 if(plannerLoaded&&!force)return;
 plannerLoading=true;plannerError='';plannerAutoRequested=true;
 plannerFetchPromise=(async()=>{
  try{
   const [m,r]=await Promise.all([getDocs(collection(db,'microMediaPreparations')),getDocs(collection(db,'microStrainReactivations'))]);
   plannerMedia=m.docs.map(d=>({id:d.id,...d.data()}));plannerReactions=r.docs.map(d=>({id:d.id,...d.data()}));plannerLoaded=true;
  }catch(e){plannerError='No fue posible consultar los recursos: '+(e?.message||String(e));plannerLoaded=false;}
  finally{plannerLoading=false;plannerFetchPromise=null;if(el.isConnected&&sampleViewMode==='quality')display(el,user,profile);}
 })();
 return plannerFetchPromise;
}

const plannerDay=()=>new Date().toLocaleDateString('en-CA',{timeZone:'America/Guayaquil'});
const plannerAddDays=(day,n)=>{const d=new Date(day+'T12:00:00Z');d.setUTCDate(d.getUTCDate()+n);return d.toISOString().slice(0,10);};
const plannerNextQ1=day=>{let next=plannerAddDays(day,2);while(![2,3,4].includes(new Date(next+'T12:00:00Z').getUTCDay()))next=plannerAddDays(next,1);return next;};
// V1.0.255: Q2 anclado al primer control documentado, no a la fecha de ejecución más reciente.
// La fecha objetivo permanece en la secuencia original de 15 días.
const q2Schedule=today=>q2Calendar(dailyControls,today);
const qcDayLabel=day=>['domingo','lunes','martes','miércoles','jueves','viernes','sábado'][new Date(day+'T12:00:00Z').getUTCDay()];
const qcDisplayDate=day=>day.split('-').reverse().join('/');
const plannerLast=q=>dailyControls.flatMap(x=>{const c=x.controls?.[q];return c&&['CONFORME','NO_CONFORME'].includes(c.status)&&c.date?[c]:[];}).sort((a,b)=>b.date.localeCompare(a.date))[0];
// V1.0.255: Q1 requiere muestra prevista y día martes/miércoles/jueves.
// La fecha prevista es planificación, nunca evidencia de ejecución.
const q1Allowed=day=>[2,3,4].includes(new Date(day+'T12:00:00Z').getUTCDay());
// Viernes: excepcionalmente habilitado solo con análisis FINISHED en la jornada.
const q1EligibleRow=row=>q1Allowed(row.date);
const q1SuggestedDate=target=>{while(!q1Allowed(target))target=plannerAddDays(target,1);return target;};
// V1.0.255: fecha objetivo inmutable; una jornada REAL dentro de ±2 días puede ejecutar Q1.
// Nunca se convierte una muestra prevista en ejecución ni se mueve el calendario por esta propuesta.
const q1ExecutedCandidate=(target,today,lastDate='')=>dailyRows().filter(r=>
 r.executedCodes.size>0 && r.date<=today && r.date>lastDate &&
 r.date>=target && q1EligibleRow(r) &&
 !['CONFORME','NO_CONFORME'].includes(dailyControls.find(c=>c.id===r.id)?.controls?.Q1?.status)
).sort((a,b)=>a.date.localeCompare(b.date))[0]||null;
const q2Candidate=(schedule,today)=>dailyRows().filter(r=>r.executedCodes.size&&r.date>=schedule.windowStart&&r.date<=today&&r.date>schedule.lastDate&&q2Allowed(r.date)&&!['CONFORME','NO_CONFORME'].includes(dailyControls.find(c=>c.id===r.id)?.controls?.Q2?.status)).sort((a,b)=>a.date.localeCompare(b.date))[0]||null;
const q1Plan=base=>{const rows=dailyRows();const planned=rows.filter(r=>(r.plannedCodes.size>0||r.executedCodes.size>0)&&r.date>=base&&q1EligibleRow(r)).sort((a,b)=>a.date.localeCompare(b.date));return {date:planned[0]?.date||base,hasPlanned:!!planned.length,plannedCount:planned[0]?.plannedCodes.size||0};};
// V1.0.255: la frecuencia es orientativa, no impide adelantar un control.
// Los semáforos de jornadas sin registro no deben insinuar una obligación antes del vencimiento.
const qcDueForDate=(q,date)=>{const prior=dailyControls.flatMap(x=>{const c=x.controls?.[q];return c&&['CONFORME','NO_CONFORME'].includes(c.status)&&c.date&&c.date<date?[c.date]:[];}).sort().at(-1);if(q==='Q2'){const plan=q2Schedule(plannerDay());return q2Allowed(date)&&date>=plan.windowStart&&date>plan.lastDate;}if(q==='Q1'&&!q1Allowed(date))return false;if(!prior)return true;if(q==='Q1')return q1SuggestedDate(plannerAddDays(prior,2))<=date;return true;};
// V1.0.255: Q3 se habilita por jornada asignada vigente o fecha real, sin esperar finalización, no a una frecuencia fija desde el último QC.
// Los registros por parámetro se conservan separados para respetar el modelo microDailyQuality.
const q3Jornadas=()=>dailyRows().filter(r=>r.executedCodes.size>0).map(r=>{
 const control=dailyControls.find(c=>c.id===r.id)?.controls?.Q3;
 return {...r,q3Status:control?.status||'SIN_EVALUACION',q3HasDocument:!!control};
}).sort((a,b)=>a.date.localeCompare(b.date)||a.parameter.localeCompare(b.parameter));
// V1.0.279: identificar medios por parámetros REALMENTE ejecutados en una fecha.
const qcMediaForDate=date=>{
 const parameters=new Set(dailyRows().filter(r=>r.date===date&&r.executedCodes.size).map(r=>r.parameter));
 const a1=parameters.has('Coliformes fecales');
 const lmx=parameters.has('Coliformes totales')||parameters.has('E. coli');
 return {a1,lmx,count:Number(a1)+Number(lmx),label:a1&&lmx?'Ambos medios':a1?'A-1 Medium':lmx?'Fluorocult LMX':'',parameters:[...parameters]};
};
const q3Pendientes=()=>q3Jornadas().filter(r=>r.q3HasDocument && ['PENDIENTE','PENDIENTE_EVALUACION'].includes(r.q3Status));
const q3SinEvaluacion=()=>q3Jornadas().filter(r=>r.q3Status==='SIN_EVALUACION');
const q3Planificadas=()=>dailyRows().filter(r=>r.plannedCodes.size>0&&!r.executedCodes.size).sort((a,b)=>a.date.localeCompare(b.date));
const plannerSection=()=>{
 const today=plannerDay();
 const config=[['Q1','Control positivo / negativo',2,'🧪'],['Q2','Muestra fortificada · NMP',15,'🔬'],['Q3','Esterilidad de medios',1,'🧫']];
 const phaseNow=qcPhase(dailyControls,today,'');
 const change=Array.from({length:15},(_,i)=>plannerAddDays(today,i+1)).find(d=>qcPhase(dailyControls,d,'')!==phaseNow);
 const monday=plannerAddDays(today,-((new Date(today+'T12:00:00Z').getUTCDay()+6)%7));
 const week=Array.from({length:7},(_,i)=>{const d=plannerAddDays(monday,i);const allowed=q1Allowed(d);return `<div class="qc390-day ${d===today?'today':''} ${allowed?'eligible':'excluded'}"><small>${qcDayLabel(d).slice(0,3).toUpperCase()}</small><strong>${d.slice(-2)}</strong><span>${allowed?'Elegible':'Excluido'}</span></div>`;}).join('');
 const calendar=`<section class="qc390-calendar"><div><small>02 · CALENDARIO MAESTRO Q1 / Q2</small><h3>Fase vigente · ${phaseNow}</h3><p>Próximo cambio: ${qcDisplayDate(change)} · ${qcPhase(dailyControls,change,'')}</p><p>Martes a jueves · sujeto a jornada y frecuencia</p></div><div class="qc390-week">${week}</div></section>`;
 const cards=config.map(([q,title,interval,icon])=>{
  const last=plannerLast(q), pending=q==='Q3'?q3Pendientes():[], unreviewed=q==='Q3'?q3SinEvaluacion():[], planned=q==='Q3'?q3Planificadas():[];
  const q2=q==='Q2'?q2Schedule(today):null;
  const base=q==='Q3'?(pending[0]?.date||unreviewed.filter(r=>r.date>=plannerAddDays(today,-30))[0]?.date||planned[0]?.date||today):q2?q2.target:(last?(q==='Q1'?plannerNextQ1(last.date):plannerAddDays(last.date,interval)):today);
  const plan=q==='Q1'?q1Plan(base):null, q1Candidate=q==='Q1'?q1ExecutedCandidate(base,today,last?.date||''):null, next=q==='Q1'?(q1Candidate?.date||q1SuggestedDate(plan.date)):(plan?.date||base);
  // V1.0.255: sugerencia visual Q2 sin desplazar la fecha objetivo ni alterar ciclos.
  const q2Suggested=q2?(q2.weekend?plannerAddDays(q2.target,new Date(q2.target+'T12:00:00Z').getUTCDay()===6?2:1):q2.target):null;
  const q2Row=q2?q2Candidate(q2,today):null; const candidate=q1Candidate||q2Row; const due=!!candidate||(q2?q2.windowStart:next)<=today;
  const phase=q==='Q1'?qcPhase(dailyControls,candidate?.date||next,''):q==='Q2'?q2.phase:'BLANCO';
  const resources=plannerLoaded?(q==='Q3'?qcResources(plannerMedia,[],next,'Ambos medios','POSITIVO'):qcResources(plannerMedia,plannerReactions,candidate?.date||next,'Ambos medios',phase||'POSITIVO')):[];
  const warnings=[];
  for(const r of resources){if(!r.lots.length)warnings.push({text:r.name+': falta lote liberado y vigente',page:'media'});if(q!=='Q3'&&!r.valid.length)warnings.push({text:r.name+': falta reactivación APTA · ATCC '+r.atcc,page:'strains',atcc:r.atcc,medium:r.name});}
  const ready=plannerLoaded&&!warnings.length;
  const matching=dailyRows().filter(r=>!['CONFORME','NO_CONFORME'].includes(dailyControls.find(c=>c.id===r.id)?.controls?.[q]?.status)&&r.date>=(q2?q2.windowStart:base)&&r.date<=today&&(q2?r.date<=q2.windowEnd:true)&&r.executedCodes.size>0&&(q!=='Q1'||q1EligibleRow(r)));
  const hasExecution=q==='Q3'?(pending.length>0||unreviewed.length>0):q==='Q1'?!!q1Candidate:!!q2Row;
  const eligible=q!=='Q1'||hasExecution;
  const status=q==='Q3'?(pending.length?'PENDIENTE DOCUMENTADO':unreviewed.length?'REVISAR JORNADAS':planned.length?'PREVISTO':'AL DÍA'):q==='Q2'&&due&&!hasExecution?'ESPERANDO MUESTRA':q==='Q1'&&!q1Allowed(today)&&!hasExecution?'NO PROGRAMADO':q==='Q1'&&!due?'PROGRAMADO':q==='Q1'&&!eligible?'ESPERANDO MUESTRA':!due?'PROGRAMADO':!hasExecution?'SIN EJECUCIÓN':!plannerLoaded?'VERIFICANDO':ready?(candidate&&candidate.date>(q2?q2.windowEnd:plannerAddDays(base,2))?'RECUPERACIÓN TARDÍA':'LISTO'):'REVISAR RECURSOS';
  const tone=status==='AL DÍA'||status==='LISTO'?'ok':status==='PROGRAMADO'||status==='PREVISTO'?'info':status==='ATRASADO'||status==='SIN EJECUCIÓN'?'late':status==='REVISAR RECURSOS'?'blocked':'warn';
  const label=q==='Q3'?(pending.length?'Pendiente documentado':unreviewed.length?'Primera fecha por revisar':'Próxima jornada prevista'):q==='Q2'?'Fecha objetivo fija':'Próximo control';
  const q3ReviewRows=[...pending,...unreviewed].sort((a,b)=>a.date.localeCompare(b.date)||a.parameter.localeCompare(b.parameter));
  const q3Dates=[...new Set(q3ReviewRows.map(r=>r.date))];
  const q3Table=q3Dates.length?`<div class="qc297-table-wrap"><table class="qc297-table"><thead><tr><th>Fecha real</th><th>Medios identificados</th><th>Estado</th><th></th></tr></thead><tbody>${q3Dates.map(date=>{const rows=q3ReviewRows.filter(r=>r.date===date);const documented=rows.some(r=>r.q3HasDocument);return `<tr><td><strong>${esc(qcDisplayDate(date))}</strong></td><td>${esc(qcMediaForDate(date).label||'Verificar medio')}</td><td><span class="qc297-state">${documented?'Evaluación pendiente':'Sin evaluación documentada'}</span></td><td><button type="button" class="qc297-open" data-qc-q3-date="${esc(date)}" data-qc-q3-id="${esc(rows[0].id)}">Revisar ↗</button></td></tr>`;}).join('')}</tbody></table></div>`:'<p class="qc150-muted">No hay jornadas ejecutadas por revisar en los registros cargados.</p>';
  const details=q==='Q3'?`<div class="qc150-detail qc297-detail"><p class="qc297-note">${q3Dates.length} fecha(s) de ensayo con evaluación por revisar. Se agrupan los medios por fecha sin fusionar expedientes de parámetros distintos.</p>${q3Table}${planned.length?`<p class="qc150-muted">${planned.length} jornada(s) programadas todavía sin ejecución confirmada.</p>`:''}</div>`:q==='Q2'?`<div class="qc150-detail"><strong>Calendario de Q2</strong><p>Objetivo: ${esc(qcDisplayDate(q2.target))} (${esc(qcDayLabel(q2.target))}).</p>${q2.weekend?`<p>Ventana excepcional: ${esc(qcDisplayDate(q2.windowStart))} – ${esc(qcDisplayDate(q2.windowEnd))}. Días permitidos: martes, miércoles y jueves.</p>`:'<p>Sin ajuste por fin de semana.</p>'}<p class="qc150-muted">El ciclo siguiente siempre parte de la fecha objetivo, no de la ejecución.</p></div>`:`<div class="qc150-detail"><strong>Programación Q1</strong><p>Fase: ${esc(phase)}. Frecuencia de 2 días calendario; martes a jueves con análisis. Lunes, viernes y fines de semana no programados. Fase compartida con Q2 cada 15 días.</p>${plan.hasPlanned?`<p>${plan.plannedCount} muestra(s) previstas para ${esc(qcDisplayDate(next))}.</p>`:'<p>No hay muestra prevista en una jornada habilitada.</p>'}${q1Candidate?`<p>🟢 Jornada habilitada propuesta: ${esc(qcDisplayDate(q1Candidate.date))} (${q1Candidate.executedCodes.size} muestra(s)). Fecha objetivo: ${esc(qcDisplayDate(base))}.</p>`:`<p>Desde ${esc(qcDisplayDate(base))}. Sin jornada asignada elegible.</p>`}</div>`;
  const strainNames={'29212':'Enterococcus faecalis','14028':'Salmonella Typhimurium','11775':'Escherichia coli','13883':'Klebsiella pneumoniae'};const warningDetail=warnings.length?`<details class="qc150-disclosure"><summary>⚠ Ver recursos faltantes <b>${warnings.length}</b></summary><div class="qc150-warnings">${warnings.map(w=>`<div class="qc-planner-warning"><span>${esc(w.page==='strains'?w.text.replace('ATCC '+w.atcc,(strainNames[String(w.atcc)]||'Cepa de referencia')+' · ATCC '+w.atcc):w.text)}</span><button type="button" class="secondary" data-qc-go="${w.page}" data-qc-atcc="${esc(w.atcc||'')}" data-qc-medium="${esc(w.medium||'')}" data-qc-kind="${q}">${w.page==='media'?'Ir a medios':'Reactivar cepa →'}</button></div>`).join('')}</div></details>`:plannerLoaded?'<span class="qc150-resource-ok">✓ Recursos verificados</span>':'<span class="qc150-muted">Consultando recursos…</span>';
  const lastDate=last?.date?qcDisplayDate(last.date):'Sin evaluación concluida';
  const nextDate=q==='Q3'?(q3Dates.length?qcDisplayDate(q3Dates[0]):planned.length?qcDisplayDate(planned[0].date):'Sin ensayo pendiente'):qcDisplayDate(next);
  const resourceText=!plannerLoaded?'Verificando disponibilidad':warnings.length?`${warnings.length} requisito(s) por resolver`:'Recursos verificados';
  const actionText=q==='Q3'&&unreviewed.length&&!pending.length?'Evaluar jornadas ejecutadas':status==='RECUPERACIÓN TARDÍA'?'Registrar control tardío y justificar':status==='NO PROGRAMADO'?'Esperar martes, miércoles o jueves':status==='ESPERANDO MUESTRA'?'Esperar asignación elegible':status==='LISTO'?'Registrar evaluación':status==='PROGRAMADO'||status==='PREVISTO'?'Esperar ejecución':'Revisar programación y recursos';
  const historicalAlert='';
  return `<article class="qc-planner-card qc150-card qc150-${tone}" data-qc-kind="${q}"><div class="qc-planner-title"><strong>${icon} ${q} · ${esc(title)}</strong><span class="qc-planner-pill qc150-pill">${esc(status)}</span></div><div class="qc287-timeline"><div><small>Última evaluación concluida</small><strong>${esc(lastDate)}</strong></div><div><small>${label}</small><strong>${esc(nextDate)}</strong></div></div><div class="qc287-resource"><span>Recursos</span><b>${esc(resourceText)}</b></div><div class="qc287-actionhint"><span>Acción requerida</span><strong>${esc(actionText)}</strong></div>${historicalAlert}<div class="qc390-flow" aria-label="Secuencia operativa"><span class="done">1 Plan</span><span class="${ready?'done':''}">2 Recursos</span><span class="${hasExecution&&ready?'active':''}">3 Registro</span><span>4 Evaluación</span><span>5 Cierre</span></div><div class="qc-planner-date qc150-date qc287-legacy-date"><small>${label}</small><strong>${esc(qcDisplayDate(next))}</strong><small>${q==='Q3'?`${pending.length} pendiente(s) explícitos · ${unreviewed.length} sin evaluación · ${planned.length} prevista(s)`:last?'Último control: '+esc(qcDisplayDate(last.date)):'Sin control anterior documentado'}</small></div><div class="qc150-summary">${q==='Q3'?`<span class="qc150-stat"><b>${pending.length}</b> pendientes documentados</span><span class="qc150-stat"><b>${unreviewed.length}</b> sin evaluación</span><span class="qc150-stat"><b>${planned.length}</b> previstas</span>`:q==='Q2'?`<span class="qc150-stat">${q2.weekend?'🟡 Ajuste por fin de semana':'📅 Fecha ordinaria'}</span>${`<span class="qc150-stat">${q2Row?'🟢 Jornada habilitada: '+esc(qcDisplayDate(q2Row.date)):'Esperando jornada elegible'} · ${esc(phase||'Fase inicial por definir')}</span>`+(q2.weekend?`<span class="qc150-stat">${esc(qcDisplayDate(q2.windowStart))} – ${esc(qcDisplayDate(q2.windowEnd))}</span>`:'')}`:`<span class="qc150-stat">${esc(phase)}</span><span class="qc150-stat">${q1Candidate?'🟢 Ejecución sugerida: '+qcDisplayDate(q1Candidate.date):plan.hasPlanned?plan.plannedCount+' muestra(s) previstas':'Sin jornada asignada elegible'}</span>`}</div><details class="qc150-disclosure ${q==='Q3'?'qc297-disclosure':''}"><summary>Ver ${q==='Q3'?'fechas y evaluaciones':'programación'} <span aria-hidden="true">⌄</span></summary>${details}</details><div class="qc150-bottom">${warningDetail}<button type="button" class="secondary qc150-action" data-qc-evaluate="${q}" data-qc-base="${base}" data-qc-candidate="${candidate?.id||''}" ${!ready||!hasExecution||!eligible?'disabled':''}>${!hasExecution?(status==='NO PROGRAMADO'?'No programado':status==='PROGRAMADO'?'Programado':'Esperando jornada'):!ready?'Recursos por verificar':q==='Q3'?'Evaluar Q3':status==='RECUPERACIÓN TARDÍA'?'Registrar '+q+' diferido':'Registrar '+q}</button></div></article>`;
 });
 return `<section class="card sample-section qc-planner qc150-planner" aria-label="Planificador inteligente de controles"><div class="qc-planner-head"><div><small class="qc390-kicker">ELISA SMART QC CENTER</small><h2>Planificación y acciones</h2><p>Consulta la fase vigente, prepara recursos y registra el control correspondiente.</p></div><button type="button" class="secondary" id="qc-planner-refresh">↻ Actualizar recursos</button></div>${plannerError?`<p class="qc-planner-error">${esc(plannerError)}</p>`:''}${calendar}<div class="qc390-kicker qc390-section-label">03 · CONTROLES OPERATIVOS</div><div class="qc-planner-grid">${cards.join('')}</div><details class="qc150-help"><summary>ⓘ Criterios de programación QC</summary><p>Q1: cada 2 días calendario; solo martes, miércoles y jueves; lunes, viernes y fines de semana no programados. Alternancia compartida con Q2 cada 15 días. Q2: ciclo fijo de 15 días; solo martes, miércoles y jueves; ventana excepcional cuando el objetivo cae en fin de semana. Q3: una evaluación por jornada real y parámetro con ensayos ejecutados. La asignación habilita el registro al llegar su fecha, sin acreditar ejecución ni conformidad. Si no hay jornada en la ventana, se propone la siguiente jornada permitida como recuperación tardía, sin cambiar el objetivo.</p></details></section>`;
};
const dailySection=editable=>`<section class="card sample-section micro-modern-section elisa-qc-journals"><div class="micro-section-header"><div><span class="micro-section-eyebrow">CONTROL DE CALIDAD · Q1 / Q2 / Q3</span><h2>Jornadas analíticas</h2><p>Seguimiento de controles asociados a fechas reales de ejecución.</p></div><span class="micro-section-chip">Trazabilidad QC</span></div><p>Se muestran las jornadas programadas según la fecha prevista y las ejecutadas según la fecha real del ensayo. La fecha real guardada habilita Q1/Q2/Q3 sin esperar resultados; la fecha asignada habilita el registro QC al llegar el día, sin acreditar ejecución del ensayo. Una jornada iniciada no equivale a un ensayo finalizado. Los criterios de frecuencia y de medios se validan en el planificador QC.</p><div class="sample-table-wrap"><table class="sample-table"><thead><tr><th>Fecha</th><th>Parámetro</th><th>Muestras</th><th>Actividad</th><th>Q1</th><th>Q2</th><th>Q3</th><th>Registro</th></tr></thead><tbody>${dailyRows().map(row=>{const c=dailyControls.find(x=>x.id===row.id);const done=row.executedCodes.size>0;const badge=q=>!done?(row.date<plannerDay()?'🟠 PROGRAMACIÓN ATRASADA':'🔵 PROGRAMADO'):c?.controls?.[q]?.status==='CONFORME'?'🟢 CONFORME':c?.controls?.[q]?.status==='NO_CONFORME'?'🔴 NO CONFORME':c?.controls?.[q]?.status==='NO_APLICA'?'🔵 NO APLICA':q==='Q1'&&!q1EligibleRow(row)?'🔵 NO PROGRAMABLE':!qcDueForDate(q,row.date)?'🔵 NO PROGRAMADO':'🟡 SIN EVALUAR';return `<tr><td>${esc(qcDisplayDate(row.date))}</td><td>${esc(row.parameter)}</td><td>${esc([...row.executedCodes].join(', '))}${row.plannedItems.length?`<div class="qc-planned-links">${row.plannedItems.map(item=>`<button type="button" class="secondary qc-open-planned" data-qc-open-sample="${esc(item.id)}" title="${esc(item.time+' · '+item.analyst)}">${esc(item.code)}</button>`).join('')}</div>`:''}</td><td>${done?`<strong>${row.executedCodes.size} habilitada(s) para QC · ${row.confirmedCodes.size} con fecha real confirmada</strong>${row.plannedCodes.size?`<br><small>${row.plannedCodes.size} programada(s)</small>`:''}`:`<span class="sample-status">${row.date<plannerDay()?'🟠 PROGRAMACIÓN ATRASADA':'🔵 PROGRAMADA'} · ${row.plannedCodes.size} muestra(s)</span>`}</td>${['Q1','Q2','Q3'].map(q=>{const raw=badge(q),label=raw.replace(/^[^ ]+ /,'');const tone=label==='CONFORME'?'ok':label==='NO CONFORME'?'danger':label==='SIN EVALUAR'||label==='PROGRAMACIÓN ATRASADA'?'pending':'na';return `<td data-qc-status="${q}" data-qc-label="${esc(label)}"><span class="eq-badge eq-${tone}">${esc(label.charAt(0)+label.slice(1).toLowerCase())}</span></td>`;}).join('')}<td>${editable&&done?`<button type="button" class="secondary" data-daily="${esc(row.id)}">${c?'Ver / actualizar':'Evaluar jornada'}</button>`:done?'Solo lectura':'Pendiente de ejecución'}</td></tr>`;}).join('')||'<tr><td colspan="8">No hay jornadas de análisis registradas.</td></tr>'}</tbody></table></div><p class="qc-date-guidance">La fecha real del ensayo determina la jornada; recepción y programación permanecen en el expediente. Los controles compartidos entre métodos requieren autorización documental. Un registro histórico no genera consumos actuales.</p><div id="micro-daily-editor"></div></section>`;
const esc=v=>String(v??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]));
// Tabla 9221 B, transcripción verificada de las imágenes suministradas.
// Las combinaciones no presentes NO se interpolan ni se estiman.
// Standard Methods 9221:IV, 5 tubos por dilución (10, 1 y 0,1 mL).
// La tabla normativa contiene 95 combinaciones frecuentes, no las 216 posibles.
// Las combinaciones atípicas se estiman mediante máxima verosimilitud (no se atribuyen a la tabla).
const NMP_555 = new Map(`0 0 0 <1.8 - 6.8
0 0 1 1.8 .090 6.8
0 1 0 1.8 .090 6.9
0 1 1 3.6 .70 10
0 2 0 3.7 .70 10
0 2 1 5.5 1.8 15
0 3 0 5.6 1.8 15
1 0 0 2.0 .10 10
1 0 1 4.0 .70 10
1 0 2 6.0 1.8 15
1 1 0 4.0 .71 12
1 1 1 6.1 1.8 15
1 1 2 8.1 3.4 22
1 2 0 6.1 1.8 15
1 2 1 8.2 3.4 22
1 3 0 8.3 3.4 22
1 3 1 10 3.5 22
1 4 0 10 3.5 22
2 0 0 4.5 .79 15
2 0 1 6.8 1.8 15
2 0 2 9.1 3.4 22
2 1 0 6.8 1.8 17
2 1 1 9.2 3.4 22
2 1 2 12 4.1 26
2 2 0 9.3 3.4 22
2 2 1 12 4.1 26
2 2 2 14 5.9 36
2 3 0 12 4.1 26
2 3 1 14 5.9 36
2 4 0 15 5.9 36
3 0 0 7.8 2.1 22
3 0 1 11 3.5 23
3 0 2 13 5.6 35
3 1 0 11 3.5 26
3 1 1 14 5.6 36
3 1 2 17 6.0 36
3 2 0 14 5.7 36
3 2 1 17 6.8 40
3 2 2 20 6.8 40
3 3 0 17 6.8 40
3 3 1 21 6.8 40
3 3 2 24 9.8 70
3 4 0 21 6.8 40
3 4 1 24 9.8 70
3 5 0 25 9.8 70
4 0 0 13 4.1 35
4 0 1 17 5.9 36
4 0 2 21 6.8 40
4 0 3 25 9.8 70
4 1 0 17 6.0 40
4 1 1 21 6.8 42
4 1 2 26 9.8 70
4 1 3 31 10 70
4 2 0 22 6.8 50
4 2 1 26 9.8 70
4 2 2 32 10 70
4 2 3 38 14 100
4 3 0 27 9.9 70
4 3 1 33 10 70
4 3 2 39 14 100
4 4 0 34 14 100
4 4 1 40 14 100
4 4 2 47 15 120
4 5 0 41 14 100
4 5 1 48 15 120
5 0 0 23 6.8 70
5 0 1 31 10 70
5 0 2 43 14 100
5 0 3 58 22 150
5 1 0 33 10 100
5 1 1 46 14 120
5 1 2 63 22 150
5 1 3 84 34 220
5 2 0 49 15 150
5 2 1 70 22 170
5 2 2 94 34 230
5 2 3 120 36 250
5 2 4 150 58 400
5 3 0 79 22 220
5 3 1 110 34 250
5 3 2 140 52 400
5 3 3 170 70 400
5 3 4 210 70 400
5 4 0 130 36 400
5 4 1 170 58 400
5 4 2 220 70 440
5 4 3 280 100 710
5 4 4 350 100 710
5 4 5 430 150 1100
5 5 0 240 70 710
5 5 1 350 100 1100
5 5 2 540 150 1700
5 5 3 920 220 2600
5 5 4 1600 400 4600
5 5 5 >1600 700 -`.trim().split('\n').map(line=>{const [a,b,c,value,low,high]=line.split(' ');return [`${a}-${b}-${c}`,{value,low,high,source:'TABLE'}];}));
// Estimación de máxima verosimilitud para patrones no incluidos en la tabla.
// P(positivo) = 1-exp(-lambda * volumen), lambda en organismos/mL.
function nmpEstimate555(tubes){
 const volumes=[10,1,0.1];
 const score=lambda=>tubes.reduce((sum,k,i)=>{const x=lambda*volumes[i];return sum+volumes[i]*(k/Math.expm1(x)-(5-k));},0);
 let lo=1e-12,hi=1;
 while(score(hi)>0&&hi<1e12)hi*=2;
 for(let i=0;i<110;i++){const mid=(lo+hi)/2;if(score(mid)>0)lo=mid;else hi=mid;}
 const estimate=(lo+hi)*50;
 return {value:String(Number(estimate.toPrecision(2))),low:'-',high:'-',source:'ESTIMATED'};
}
const NMP_10 = [
 ['<1.1','-','3.4'],['1.1','0.051','5.9'],['2.2','0.37','8.2'],['3.6','0.91','9.7'],
 ['5.1','1.6','13'],['6.9','2.5','15'],['9.2','3.3','19'],['12','4.8','24'],
 ['16','5.8','34'],['23','8.1','53'],['>23','13','-']
].map(([value,low,high])=>({value,low,high}));
function nmpLookup(type,tubes){
 const potable=['Agua potable','Agua de consumo'].includes(type);
 if(potable){const n=tubes[0];return Number.isInteger(n)&&n>=0&&n<=10&&tubes.slice(1).every(x=>x===null)?NMP_10[n]:null;}
 return tubes.every(x=>Number.isInteger(x)&&x>=0&&x<=5)?NMP_555.get(tubes.join('-'))||nmpEstimate555(tubes):null;
}
function scaledNmp(value,factor){if(!value||!(factor>0))return '—';const match=String(value).match(/^([<>]?)([\d.]+)$/);if(!match)return '—';return match[1]+(Number(match[2])*factor).toLocaleString('es-EC',{maximumFractionDigits:5});}

const parameters=['Coliformes fecales','Coliformes totales','E. coli'];
let unsub=null,records=[],selected='',message='',editingCode=null,editingOfficial=null,catalog={companies:[],branches:[],descriptions:[]};
const field=(name,label,type='text',extra='')=>`<label>${label}<input name="${name}" type="${type}" ${extra}></label>`;
// V1.0.255: reloj 24 horas accesible; mantiene los campos Firestore sampleTime/receivedTime.
const easyTime=(name,label)=>`<label class="sample-easy-time">${label}<span class="sample-time-controls"><select data-time-hour="${name}" aria-label="Hora ${label}" required><option value="">Hora</option>${Array.from({length:24},(_,i)=>`<option value="${String(i).padStart(2,'0')}">${String(i).padStart(2,'0')}</option>`).join('')}</select><span class="sample-time-separator">:</span><select data-time-minute="${name}" aria-label="Minutos ${label}" required>${Array.from({length:12},(_,i)=>`<option value="${String(i*5).padStart(2,'0')}" ${i===0?'selected':''}>${String(i*5).padStart(2,'0')}</option>`).join('')}</select></span><input type="hidden" name="${name}" value=""></label>`;
const bindEasyTime=form=>{
 const sync=name=>{const hour=form.querySelector(`[data-time-hour="${name}"]`),minute=form.querySelector(`[data-time-minute="${name}"]`),hidden=form.elements[name];if(!hour||!minute||!hidden)return;hidden.value=hour.value!==''&&minute.value!==''?`${hour.value}:${minute.value}`:'';};
 for(const name of ['sampleTime','receivedTime']){for(const part of ['hour','minute'])form.querySelector(`[data-time-${part}="${name}"]`)?.addEventListener('change',()=>sync(name));}
};
const setEasyTime=(form,name,value)=>{const match=/^(\d{2}):(\d{2})/.exec(value||'');const h=form.querySelector(`[data-time-hour="${name}"]`),m=form.querySelector(`[data-time-minute="${name}"]`);if(h)h.value=match?.[1]||'';if(m){const minute=match?.[2]||'00';if(match && !Array.from(m.options).some(o=>o.value===minute)){const option=document.createElement('option');option.value=minute;option.textContent=minute+' (histórico)';m.appendChild(option);}m.value=minute;}if(form.elements[name])form.elements[name].value=match?`${match[1]}:${match[2]}`:'';};
const select=(name,label,options)=>`<label>${label}<select name="${name}">${options.map(([v,t])=>`<option value="${esc(v)}">${esc(t)}</option>`).join('')}</select></label>`;
const opts=values=>[['','Seleccione'],...values.map(v=>[v,v])];
const now=()=>new Date().toISOString().slice(0,10);
function allowed(profile){return ['ADMIN','JEFE'].includes(profile.role)||profile.permissions?.samples==='WRITE';}
function numericNmp(v){
 // Los resultados NMP históricos usan formato es-EC: 1.600 = 1600,
 // mientras que 1,8 / 1.8 representan un decimal. No confundir miles con decimales.
 const raw=String(v??'').trim().replace(/\s/g,'');
 if(!raw || /^[<>≤≥]/.test(raw))return null;
 let normalized=raw;
 if(/^\d{1,3}(?:\.\d{3})+(?:,\d+)?$/.test(raw)){
  normalized=raw.replace(/\./g,'').replace(',','.');
 }else if(/^\d{1,3}(?:,\d{3})+(?:\.\d+)?$/.test(raw)){
  normalized=raw.replace(/,/g,'');
 }else if(/^\d+(?:,\d+)?$/.test(raw)){
  normalized=raw.replace(',','.');
 }
 return /^\d+(?:\.\d+)?$/.test(normalized)?Number(normalized):null;
}
// Diferencia logarítmica decimal entre NMP cuantificables positivos.
// Resultados censurados (<, >) no admiten un cálculo puntual verificable.
function duplicateEvaluations(items){
 return items.filter(r=>r.parentId).flatMap(r=>{
  const parent=items.find(x=>x.id===r.parentId);
  return (r.parameters||[]).map(parameter=>{
   const first=parent?.analysis?.nmpResults?.[parameter]?.result;
   const second=r.analysis?.nmpResults?.[parameter]?.result;
   const parse=v=>{const t=String(v??'').trim().replace(',','.');if(/^<\s*1\.8$/.test(t))return {value:1.8,substituted:true};return {value:numericNmp(v),substituted:false};};
   const x=parse(first),y=parse(second),ready=parent?.status==='FINISHED'&&r.status==='FINISHED';
   const unsupported=[first,second].some(v=>/^[<>≤≥]/.test(String(v??'').trim())&&!/^<\s*1[,.]8$/.test(String(v??'').trim()));
   const pki=ready&&!unsupported&&x.value>0&&y.value>0?Math.abs(Math.log10(x.value)-Math.log10(y.value)):null;
   const estimated=x.substituted||y.substituted;
   const category=pki===null?'':pki<=0.10?'EXCELENTE':pki<=0.20?'ACEPTABLE':pki<=0.30?'EN SEGUIMIENTO':'NO CONFORME';
   const verdict=!ready?'PENDIENTE':pki===null?'NO EVALUABLE':estimated?`ESTIMADO (<1,8→1,8)`:category;
   return {parent,r,parameter,first,second,pki,estimated,verdict,category};
  });
 });
}
// Exportaciones generadas desde la misma instantánea local que alimenta el panel.
const exportHeaders=['Código','Origen','Tipo de muestra','Parámetro','Empresa','Sucursal','Descripción','Fecha recepción','Hora recepción','Fecha análisis','Analista','Tabla NMP','Tubos positivos','Factor dilución','NMP/100 mL','IC 95% inferior','IC 95% superior','Estado'];
function exportRows(items,parameter='',query=''){
 return items.filter(r=>r.status==='FINISHED').flatMap(r=>(r.parameters||[]).filter(p=>(!parameter||p===parameter)&&(!query||[r.code,r.parentId?'DUPLICADO':'ORIGINAL',r.type,p,r.company,r.branch,r.analyst,r.receivedDate,r.analysis?.date,r.analysis?.nmpResults?.[p]?.result].some(v=>String(v??'').toLocaleLowerCase('es').includes(query)))).map(p=>{const n=r.analysis?.nmpResults?.[p]||{};return [r.code,r.parentId?'DUPLICADO':'ORIGINAL',r.type,p,r.company||'',r.branch||'',r.description||'',r.receivedDate||'',r.receivedTime||'',r.analysis?.date||'',r.analyst||'',n.table||'',(r.analysis?.tubes?.[p]||[]).filter(x=>x!==null).join(' / '),n.dilution??'',n.result||'',n.lower||'',n.upper||'',r.status];}));
}
function exportSelection(el){
 const month=el.querySelector('#micro-month')?.value||'',year=el.querySelector('#micro-year')?.value||'',type=el.querySelector('#micro-type')?.value||'',company=el.querySelector('#micro-company')?.value||'';
 const parameter=el.querySelector('#micro-export-parameter')?.value||'';
 const query=(el.querySelector('#micro-results-search')?.value||'').trim().toLocaleLowerCase('es');
 const items=records.filter(r=>{
  const date=String(r.analysis?.date||r.receivedDate||'');
  const matched=(!month||date.slice(5,7)===month)&&(!year||date.slice(0,4)===year)&&(!type||r.type===type)&&(!company||r.company===company);
  if(!matched)return false;
  const parameters=(r.parameters||[]).filter(p=>!parameter||p===parameter);
  if(!parameters.length)return false;
  return !query||parameters.some(p=>[r.code,r.parentId?'DUPLICADO':'ORIGINAL',r.type,p,r.company,r.branch,r.analyst,r.receivedDate,r.analysis?.date,r.analysis?.nmpResults?.[p]?.result].some(v=>String(v??'').toLocaleLowerCase('es').includes(query)));
 });
 return {parameter,items,query};
}
function exportName(parameter,ext){return 'LAB_PSI_MICROBIOLOGIA_'+(parameter?parameter.normalize('NFD').replace(/[\u0300-\u036f]/g,'').replace(/[^a-zA-Z0-9]+/g,'_').toUpperCase():'TODOS_LOS_PARAMETROS')+'_'+new Date().toISOString().slice(0,10)+'.'+ext;}
async function downloadMicroExcel(el){
 const {parameter,items,query}=exportSelection(el),rows=exportRows(items,parameter,query);if(!rows.length){feedback(el,'No hay resultados finalizados para exportar con estos filtros.');return;}
 const evaluations=duplicateEvaluations(items).filter(e=>!parameter||e.parameter===parameter);
 const table=(head,data)=>`<table border="1"><thead><tr>${head.map(v=>`<th style="background:#d8eee7;font-weight:bold">${esc(v)}</th>`).join('')}</tr></thead><tbody>${data.map(row=>`<tr>${row.map(v=>`<td>${esc(v===null||v===undefined?'':v)}</td>`).join('')}</tr>`).join('')}</tbody></table>`;
 const html=`<html xmlns:o="urn:schemas-microsoft-com:office:office" xmlns:x="urn:schemas-microsoft-com:office:excel"><head><meta charset="UTF-8"><style>body{font-family:Arial}h2{color:#146d57}td,th{padding:5px}</style></head><body><h2>LAB-PSI | RESULTADOS MICROBIOLÓGICOS</h2><p>Parámetro: ${esc(parameter||'Todos')} · Emisión: ${esc(new Date().toLocaleString('es-EC'))}</p><h3>Resultados por muestra</h3>${table(exportHeaders,rows)}<h3>Control de duplicados · Δlog10</h3>${table(['Original','Duplicado','Parámetro','NMP original','NMP duplicado','PKI','Evaluación'],evaluations.map(e=>[e.parent?.code||'',e.r.code,e.parameter,e.first||'',e.second||'',e.pki===null?'':(e.estimated?'≈':'')+e.pki.toFixed(4),e.verdict]))}<p>Índice Δlog10 = |log10(NMP original) − log10(NMP duplicado)|. Los valores <1,8 se sustituyen por 1,8 solo para evaluación orientativa y se marcan ESTIMADO. Los límites requieren validación documental.</p></body></html>`;
 const blob=new Blob(['\ufeff',html],{type:'application/vnd.ms-excel;charset=utf-8'}),url=URL.createObjectURL(blob),link=document.createElement('a');link.href=url;link.download=exportName(parameter,'xls');document.body.appendChild(link);link.click();link.remove();setTimeout(()=>URL.revokeObjectURL(url),15000);
}
function downloadMicroPdf(el){
 const {parameter,items,query}=exportSelection(el),rows=exportRows(items,parameter,query);if(!rows.length){feedback(el,'No hay resultados finalizados para exportar con estos filtros.');return;}
 const evaluations=duplicateEvaluations(items).filter(e=>!parameter||e.parameter===parameter),fmtCell=v=>esc(v===null||v===undefined?'—':v);
 const html=`<!doctype html><html lang="es"><head><meta charset="utf-8"><title>LAB-PSI · Informe microbiológico</title><style>@page{size:A4 landscape;margin:13mm}body{font-family:Arial,sans-serif;color:#203633;font-size:10px}header{border-bottom:3px solid #147660;padding-bottom:12px;margin-bottom:16px}h1{font-size:22px;margin:0;color:#135c4d}h2{font-size:15px;margin-top:22px;color:#135c4d}small{color:#526762}.summary{display:flex;gap:12px;margin:15px 0}.tile{border:1px solid #cbded9;padding:12px;border-radius:8px;min-width:120px}.tile b{display:block;font-size:18px;color:#12654f}table{width:100%;border-collapse:collapse;font-size:8px;table-layout:auto}th{background:#e9f3f0;text-align:left}td,th{border-bottom:1px solid #dce6e3;padding:6px 4px;vertical-align:top}tr{break-inside:avoid}footer{margin-top:20px;border-top:1px solid #ddd;padding-top:9px;color:#64736f}.note{padding:10px;background:#f4f8f7;border-left:3px solid #147660}@media print{button{display:none}}</style></head><body><header><h1>LAB-PSI | Consolidado microbiológico</h1><small>Parámetro: ${fmtCell(parameter||'Todos')} · Emisión: ${fmtCell(new Date().toLocaleString('es-EC'))} · Datos sincronizados disponibles en la sesión</small></header><div class="summary"><div class="tile">Resultados<b>${rows.length}</b></div><div class="tile">Muestras finalizadas<b>${items.filter(r=>r.status==='FINISHED').length}</b></div><div class="tile">Duplicados<b>${items.filter(r=>r.parentId).length}</b></div><div class="tile">PKI calculados<b>${evaluations.filter(e=>e.pki!==null).length}</b></div></div><h2>Resultados por muestra y parámetro</h2><table><thead><tr>${exportHeaders.map(h=>`<th>${fmtCell(h)}</th>`).join('')}</tr></thead><tbody>${rows.map(row=>`<tr>${row.map(v=>`<td>${fmtCell(v)}</td>`).join('')}</tr>`).join('')}</tbody></table><h2>Control de duplicados</h2><table><thead><tr><th>Original</th><th>Duplicado</th><th>Parámetro</th><th>NMP original</th><th>NMP duplicado</th><th>PKI</th><th>Evaluación</th></tr></thead><tbody>${evaluations.map(e=>`<tr>${[e.parent?.code,e.r.code,e.parameter,e.first,e.second,e.pki===null?'—':(e.estimated?'≈':'')+e.pki.toFixed(3),e.verdict].map(v=>`<td>${fmtCell(v)}</td>`).join('')}</tr>`).join('')||'<tr><td colspan="7">Sin duplicados para este filtro.</td></tr>'}</tbody></table><p class="note">Índice Δlog10 = |log10(NMP original) − log10(NMP duplicado)|. Los resultados <1,8 se sustituyen por 1,8 exclusivamente para evaluación orientativa, marcada ESTIMADO; no son valores cuantificados. Los límites internos requieren validación documental.</p><footer>LAB-PSI · Informe operativo generado desde el ERP. No sustituye un informe de ensayo autorizado.</footer><script>window.addEventListener('load',()=>setTimeout(()=>window.print(),400));<\/script></body></html>`;
 const blob=new Blob([html],{type:'text/html;charset=utf-8'}),url=URL.createObjectURL(blob),win=window.open(url,'_blank');if(!win){URL.revokeObjectURL(url);feedback(el,'Permita ventanas emergentes para imprimir o guardar el PDF.');return;}setTimeout(()=>URL.revokeObjectURL(url),60000);
}
function consolidatedSection(items){
 const finished=items.filter(r=>r.status==='FINISHED');
 const results=finished.flatMap(r=>(r.parameters||[]).map(p=>({r,p,n:r.analysis?.nmpResults?.[p]})));
 const duplicates=items.filter(r=>r.parentId),evaluations=duplicateEvaluations(items);
 const evaluated=evaluations.filter(e=>e.pki!==null&&!e.estimated);
 const compliant=evaluated.filter(e=>e.pki<=0.30);
 const fmt=v=>v===undefined||v===null||v===''?'—':esc(v);
 const pct=(n,total)=>total?Math.round(n/total*100):0;
 const statuses=[['Resultados listos',finished.length],['Pendientes',items.filter(r=>r.status==='ASSIGNED').length],['Sin ingreso oficial',items.filter(r=>r.status==='RECEIVED').length]];
 const performance=[['Excelente',evaluations.filter(e=>e.category==='EXCELENTE').length],['Aceptable',evaluations.filter(e=>e.category==='ACEPTABLE').length],['En seguimiento',evaluations.filter(e=>e.category==='EN SEGUIMIENTO').length],['No conforme',evaluations.filter(e=>e.category==='NO CONFORME').length],['No evaluable',evaluations.filter(e=>e.pki===null).length]];
 const bar=(label,n,total)=>`<div class="micro-bar-row"><span>${esc(label)}</span><div class="micro-bar-track"><div class="micro-bar-fill ${label==='En seguimiento'?'micro-bar-warning':label==='No conforme'?'micro-bar-danger':label==='No evaluable'?'micro-bar-muted':''}" style="width:${pct(n,total)}%"></div></div><strong>${n}</strong></div>`;
 const options=(values)=>values.map(v=>`<option value="${esc(v)}">${esc(v)}</option>`).join('');
 const years=[...new Set(items.map(r=>String(r.analysis?.date||r.receivedDate||'').slice(0,4)).filter(Boolean))].sort().reverse();
 const companies=[...new Set(items.map(r=>r.company).filter(Boolean))].sort();
 const types=[...new Set(items.map(r=>r.type).filter(Boolean))].sort();
 return `<section class="card sample-section micro-modern-section elisa-results"><div class="micro-section-header"><div><span class="micro-section-eyebrow">INFORMES · INDICADORES</span><h2>Resultados y NMP</h2><p>Consulte resultados confirmados, filtre el histórico y exporte informes sin alterar los expedientes.</p></div><span class="micro-section-chip">Consolidado analítico</span></div><div class="micro-export-tools"><label>Parámetro de consulta e informe <select id="micro-export-parameter"><option value="">Todos los parámetros</option>${parameters.map(p=>`<option value="${esc(p)}">${esc(p)}</option>`).join('')}</select></label><button type="button" id="micro-export-excel">⬇ Excel detallado</button><button type="button" class="secondary" id="micro-export-pdf">🖨 PDF detallado</button></div><p>Consulta de resultados finalizados · filtros y exportaciones sobre datos cargados.</p>
 <div class="micro-quicksearch"><label>⌕ Buscar en resultados cargados <input id="micro-results-search" type="search" autocomplete="off" placeholder="Código, empresa, sucursal, parámetro o analista…"></label><span id="micro-results-count" role="status"></span></div><div class="micro-filters"><label>Mes<select id="micro-month"><option value="">Todos</option>${Array.from({length:12},(_,i)=>`<option value="${String(i+1).padStart(2,'0')}">${new Intl.DateTimeFormat('es',{month:'long'}).format(new Date(2026,i,1))}</option>`).join('')}</select></label><label>Año<select id="micro-year"><option value="">Todos</option>${options(years)}</select></label><label>Tipo de muestra<select id="micro-type"><option value="">Todos</option>${options(types)}</select></label><label>Empresa<select id="micro-company"><option value="">Todas</option>${options(companies)}</select></label><button type="button" class="secondary" id="micro-clear-filters">Limpiar filtros</button></div>
 <div id="micro-filtered-summary"><div class="sample-kpis"><div class="card"><small>Originales finalizadas</small><h2 data-metric="originals">${items.filter(r=>!r.parentId).length}</h2></div><div class="card"><small>Analizadas</small><h2 data-metric="finished">${finished.length}</h2></div><div class="card"><small>Pendientes de análisis</small><h2 data-metric="pending">${items.filter(r=>r.status!=='FINISHED').length}</h2></div><div class="card"><small>Duplicados finalizados</small><h2 data-metric="duplicates">${duplicates.length}</h2></div><div class="card"><small>Duplicados evaluados</small><h2 data-metric="evaluated">${evaluated.length}</h2></div></div>
 <div class="sample-kpis"><div class="card"><small>Duplicados dentro de Δlog ≤0,30 (orientativo)</small><h2 data-metric="compliance">${evaluated.length?pct(compliant.length,evaluated.length)+'%':'—'}</h2></div><div class="card"><small>Resultados NMP &lt;1,8</small><h2 data-metric="low">${results.filter(x=>String(x.n?.result||'').startsWith('<')).length}</h2></div><div class="card"><small>NMP cuantificado &gt;200</small><h2 data-metric="high">${results.filter(x=>numericNmp(x.n?.result)>200).length}</h2></div><div class="card"><small>Promedio NMP cuantificable</small><h2 data-metric="average">—</h2></div><div class="card"><small>Máximo NMP cuantificable</small><h2 data-metric="maximum">—</h2></div></div>
 <div class="micro-charts"><div class="micro-chart"><h3>Estado analítico</h3><div id="micro-status-bars">${statuses.map(([name,n])=>bar(name,n,items.length)).join('')}</div></div><div class="micro-chart"><h3>Desempeño de duplicados</h3><div id="micro-performance-bars">${performance.map(([name,n])=>bar(name,n,evaluations.length)).join('')}</div><small>Semáforo orientativo interno: ≤0,10 excelente; ≤0,20 aceptable; ≤0,30 seguimiento; >0,30 no conforme. Requiere validación documental.</small></div></div></div>
 <div class="result-table-heading"><h3>Detalle de resultados</h3><span>Una fila por muestra y parámetro · NMP/100 mL</span></div><div class="sample-table-wrap"><table class="sample-table result-table"><thead><tr><th>Código / origen</th><th>Empresa / sucursal</th><th>Parámetro / tipo</th><th>Recepción</th><th>Análisis / analista</th><th>Tubos / factor</th><th>NMP/100 mL</th></tr></thead><tbody id="micro-results-body">${results.map(({r,p,n})=>`<tr data-result-id="${esc(r.id)}" data-result-parameter="${esc(p)}"><td><b class="er-code">${esc(r.code)}</b><small>${r.parentId?'Duplicado':'Original'}</small></td><td><b>${fmt(r.company)}</b><small>${fmt(r.branch)}</small></td><td><span class="result-param" title="${esc(p)}">${esc(p)}</span><small>${fmt(r.type)}</small></td><td>${r.receivedDate?esc(qcDisplayDate(r.receivedDate)):'—'}<small>${fmt(r.receivedTime)}</small></td><td>${r.analysis?.date?esc(qcDisplayDate(r.analysis.date)):'—'}<small>${fmt(r.analyst)}</small></td><td>${fmt((r.analysis?.tubes?.[p]||[]).join(' / '))}<small>Factor: ${fmt(n?.dilution)}</small></td><td><b class="result-nmp">${fmt(n?.result)}</b></td></tr>`).join('')||'<tr><td colspan="7">No hay resultados finalizados.</td></tr>'}</tbody></table></div></section>
 ${duplicatePanel(evaluations)}`;
}
const dupFmt=v=>v===undefined||v===null||v===''?'—':esc(v);
const dupState={mode:'all',search:'',parameter:'',month:'',size:10,page:0};
const dupKind=e=>e.pki===null?e.verdict:e.estimated?'ESTIMADO':e.category;
function duplicatePanel(ev){
 const modes=[['all','Comparaciones'],['quant','Cuantificadas'],['ESTIMADO','Estimadas'],['PENDIENTE','Pendientes'],['NO EVALUABLE','No evaluables'],['EN SEGUIMIENTO','Seguimiento'],['NO CONFORME','Fuera de criterio']];
 const match=(e,m)=>m==='all'||(m==='quant'?e.pki!==null&&!e.estimated:dupKind(e)===m);
 return `<section class="card sample-section micro-modern-section elisa-duplicates"><div class="micro-section-header"><div><span class="micro-section-eyebrow">ASEGURAMIENTO DE CALIDAD · ELISA</span><h2>Control de duplicados · Δlog₁₀</h2><p>Comparación por parámetro · indicadores según búsqueda, parámetro y mes</p></div><span class="micro-section-chip">Evaluación orientativa</span></div><div class="ed-kpis">${modes.map(([m,l])=>`<button type="button" data-ed-mode="${m}"><small>${l}</small><strong>${ev.filter(e=>match(e,m)).length}</strong></button>`).join('')}</div><div class="ed-filters"><label>Buscar expediente<input type="search" data-ed-field="search" placeholder="Original, duplicado o empresa"></label><label>Parámetro<select data-ed-field="parameter"><option value="">Todos</option>${[...new Set(ev.map(e=>e.parameter))].map(p=>`<option>${esc(p)}</option>`).join('')}</select></label><label>Mes de análisis del duplicado<select data-ed-field="month"><option value="">Todos los meses</option>${[...new Set(ev.map(e=>String(e.r.analysis?.date||'').slice(0,7)).filter(v=>/^\d{4}-\d{2}$/.test(v)))].sort().reverse().map(v=>`<option value="${esc(v)}">${esc(v.slice(5)+'/'+v.slice(0,4))}</option>`).join('')}</select></label><button type="button" class="secondary" data-ed-reset>Limpiar filtros</button></div><div class="ed-performance" data-ed-performance></div><div class="sample-table-wrap" data-paged="1"><table class="sample-table"><thead><tr><th>Original / duplicado</th><th>Parámetro</th><th>NMP original</th><th>NMP duplicado</th><th>Δlog₁₀</th><th>Evaluación</th><th>Detalle</th></tr></thead><tbody data-ed-body></tbody></table></div><div class="er-footer"><span data-ed-count role="status"></span><label>Mostrar <select data-ed-size><option>10</option><option>25</option><option>50</option></select></label><button type="button" class="secondary" data-ed-prev>‹</button><span data-ed-page></span><button type="button" class="secondary" data-ed-next>›</button></div><details class="ed-note"><summary>Criterios de evaluación y limitaciones</summary><p>Δlog₁₀ = |log₁₀(NMP original) − log₁₀(NMP duplicado)|. ≤0,10 excelente; ≤0,20 aceptable; ≤0,30 seguimiento; &gt;0,30 fuera de criterio. Límites orientativos pendientes de validación documental. &lt;1,8 se sustituye por 1,8 únicamente para estimación, excluida del cumplimiento cuantitativo.</p></details></section>`;
}
function bindDuplicates(el){
 const root=el.querySelector('.elisa-duplicates');if(!root)return;
 const ev=duplicateEvaluations(records),q=s=>root.querySelector(s),fields=[...root.querySelectorAll('[data-ed-field]')];
 const norm=v=>String(v??'').normalize('NFD').replace(/[\u0300-\u036f]/g,'').toLowerCase();
 fields.forEach(f=>{f.value=dupState[f.dataset.edField];});q('[data-ed-size]').value=dupState.size;
 const paint=()=>{
 const base=ev.filter(e=>(!dupState.parameter||e.parameter===dupState.parameter)&&(!dupState.month||String(e.r.analysis?.date||'').startsWith(dupState.month))&&norm([e.parent?.code,e.r.code,e.r.company,e.parameter].join(' ')).includes(norm(dupState.search.trim())));
 const matches=(e,m)=>m==='all'||(m==='quant'?e.pki!==null&&!e.estimated:dupKind(e)===m);
 root.querySelectorAll('[data-ed-mode]').forEach(b=>{b.querySelector('strong').textContent=base.filter(e=>matches(e,b.dataset.edMode)).length;});
 const rows=base.filter(e=>matches(e,dupState.mode));
 const pages=Math.max(1,Math.ceil(rows.length/dupState.size));dupState.page=Math.max(0,Math.min(dupState.page,pages-1));
 q('[data-ed-performance]').innerHTML=[...new Set(base.map(e=>e.parameter))].map(p=>{const all=base.filter(e=>e.parameter===p),quant=all.filter(e=>e.pki!==null&&!e.estimated),ok=quant.filter(e=>e.pki<=.30).length;return `<article><b>${esc(p)}</b><strong>${quant.length?(100*ok/quant.length).toLocaleString('es-EC',{maximumFractionDigits:1})+' %':'—'}</strong><small>${quant.length} cuantificadas · ${all.filter(e=>dupKind(e)==='ESTIMADO').length} estimadas · ${all.filter(e=>e.pki===null).length} sin cálculo</small><small>Dentro de Δlog ≤0,30 · orientativo</small></article>`;}).join('');
 const visible=rows.slice(dupState.page*dupState.size,(dupState.page+1)*dupState.size);
 q('[data-ed-body]').innerHTML=visible.map((e,i)=>{const k=dupKind(e),color=k==='ESTIMADO'?'ed-est':k==='NO CONFORME'?'sample-danger':k==='EN SEGUIMIENTO'?'sample-warning':['EXCELENTE','ACEPTABLE'].includes(k)?'sample-ok':'';return `<tr><td><b>${dupFmt(e.parent?.code)}</b><small>${dupFmt(e.r.code)}</small></td><td>${dupFmt(e.parameter)}</td><td>${dupFmt(e.first)}</td><td>${dupFmt(e.second)}</td><td><b>${e.pki===null?'—':(e.estimated?'≈':'')+e.pki.toFixed(3).replace('.',',')}</b></td><td><span class="sample-status ${color}">${esc(k==='NO CONFORME'?'FUERA DE CRITERIO':k)}</span></td><td><button type="button" class="secondary" data-ed-detail="${i}">Consultar</button></td></tr>`;}).join('')||'<tr><td colspan="7">Sin comparaciones para los filtros actuales. Seleccione Comparaciones o limpie los filtros.</td></tr>';
 root.querySelectorAll('[data-ed-detail]').forEach(b=>b.onclick=()=>{const e=visible[Number(b.dataset.edDetail)],d=document.createElement('dialog');d.className='ed-dialog';d.innerHTML=`<header><h2>Comparación · ${dupFmt(e.parameter)}</h2><button type="button" data-close>Cerrar</button></header><div class="ed-pair">${[e.parent,e.r].map((r,i)=>`<article><small>${i?'Duplicado':'Original'}</small><h2>${dupFmt(r?.code)}</h2><p>NMP: <b>${dupFmt(i?e.second:e.first)}</b></p><p>Fecha: ${dupFmt(r?.analysis?.date)} · ${dupFmt(r?.analyst)}</p><p>Factor: ${dupFmt(r?.analysis?.nmpResults?.[e.parameter]?.dilution)}</p></article>`).join('')}</div><p>Δlog₁₀: ${e.pki===null?'—':(e.estimated?'≈':'')+e.pki.toFixed(3)} · ${esc(dupKind(e))}</p><small>Evaluación orientativa; no constituye aprobación formal.</small>`;document.body.append(d);d.querySelector('[data-close]').onclick=()=>d.close();d.addEventListener('close',()=>{d.remove();b.focus();});d.showModal();});
 root.querySelectorAll('[data-ed-mode]').forEach(b=>b.setAttribute('aria-pressed',String(b.dataset.edMode===dupState.mode)));q('[data-ed-count]').textContent=`${rows.length} coincidencias · ${ev.length} comparaciones cargadas`;q('[data-ed-page]').textContent=`${dupState.page+1} / ${pages}`;q('[data-ed-prev]').disabled=dupState.page===0;q('[data-ed-next]').disabled=dupState.page>=pages-1;
 };
 fields.forEach(f=>f.oninput=()=>{dupState[f.dataset.edField]=f.value;dupState.page=0;paint();});root.querySelectorAll('[data-ed-mode]').forEach(b=>b.onclick=()=>{dupState.mode=dupState.mode===b.dataset.edMode?'all':b.dataset.edMode;dupState.page=0;paint();});q('[data-ed-reset]').onclick=()=>{Object.assign(dupState,{mode:'all',search:'',parameter:'',month:'',page:0});fields.forEach(f=>f.value='');paint();};q('[data-ed-size]').onchange=e=>{dupState.size=Number(e.target.value);dupState.page=0;paint();};q('[data-ed-prev]').onclick=()=>{dupState.page--;paint();};q('[data-ed-next]').onclick=()=>{dupState.page++;paint();};paint();
}
function attachTablePagination(root){
 root.querySelectorAll('.sample-section .sample-table-wrap').forEach(wrap=>{
  const table=wrap.querySelector('table'),body=table?.tBodies?.[0];
  // La tabla de jornadas QC ya tiene un único paginador inteligente (qc-history-235).
  // No agregar un segundo paginador que oculte filas de forma contradictoria.
  if(wrap.closest('.sample-section')?.querySelector('#micro-daily-editor'))return;
  if(!body||wrap.dataset.paged)return;
  const rows=[...body.rows];if(rows.length<=5)return;
  wrap.dataset.paged='1';
  let size=10,page=1;
  const nav=document.createElement('div');nav.className='micro-table-pager';
  nav.innerHTML='<label>Mostrar <select aria-label="Filas por página"><option value="10" selected>10</option><option value="25">25</option><option value="50">50</option></select> registros</label><span class="micro-page-summary"></span><button type="button" class="secondary micro-prev">◀ Anterior</button><button type="button" class="secondary micro-next">Siguiente ▶</button>';
  wrap.after(nav);
  const select=nav.querySelector('select'),prev=nav.querySelector('.micro-prev'),next=nav.querySelector('.micro-next'),summary=nav.querySelector('.micro-page-summary');
  function update(){
   const visible=rows.filter(r=>!r.dataset.filteredOut);
   const pages=size===Infinity?1:Math.max(1,Math.ceil(visible.length/size));page=Math.min(page,pages);
   const start=size===Infinity?0:(page-1)*size,end=size===Infinity?visible.length:start+size;
   rows.forEach(r=>{r.hidden=true;});visible.slice(start,end).forEach(r=>{r.hidden=false;});
   summary.textContent=visible.length?`${start+1}–${Math.min(end,visible.length)} de ${visible.length}`:'Sin registros';
   prev.disabled=page<=1;next.disabled=page>=pages;
  }
  select.onchange=()=>{size=select.value==='all'?Infinity:Number(select.value);page=1;update();};
  prev.onclick=()=>{page--;update();};next.onclick=()=>{page++;update();};
  wrap.microPaginationRefresh=()=>{page=1;update();};update();
 });
}
function bindConsolidated(el){
 const ids=['month','year','type','company'];
 const quick=el.querySelector('#micro-results-search');
 const inputs=ids.map(k=>el.querySelector('#micro-'+k));
 const parameterInput=el.querySelector('#micro-export-parameter');
 const filtered=()=>records.filter(r=>{
  const date=String(r.analysis?.date||r.receivedDate||'');
  return (!inputs[0].value||date.slice(5,7)===inputs[0].value)&&(!inputs[1].value||date.slice(0,4)===inputs[1].value)&&(!inputs[2].value||r.type===inputs[2].value)&&(!inputs[3].value||r.company===inputs[3].value);
 });
 function refresh(){
  const {items:data,parameter}=exportSelection(el),ids=new Set(data.map(r=>r.id));
  const query=(quick?.value||'').trim().toLocaleLowerCase('es');
  let matchingRows=0;
  const selectedRows=exportRows(data,parameter,query);
  const matchingCodes=new Set(selectedRows.map(row=>String(row[0])));
  const fin=data.filter(r=>r.status==='FINISHED'&&matchingCodes.has(String(r.code)));
  const matched=data.filter(r=>matchingCodes.has(String(r.code)));
  const ev=duplicateEvaluations(matched).filter(e=>!parameter||e.parameter===parameter);
  const ok=ev.filter(e=>e.pki!==null&&!e.estimated);
  const nums=selectedRows.map(row=>numericNmp(row[14])).filter(n=>n!==null);
  const set=(key,value)=>{const node=el.querySelector(`[data-metric="${key}"]`);if(node)node.textContent=value;};
  set('originals',matched.filter(r=>!r.parentId).length);set('finished',fin.length);
  set('pending',data.filter(r=>r.status==='ASSIGNED').length);set('duplicates',matched.filter(r=>r.parentId).length);set('evaluated',ok.length);
  set('compliance',ok.length?(100*ok.filter(e=>e.pki<=0.30).length/ok.length).toLocaleString('es-EC',{maximumFractionDigits:2})+' %':'—');set('low',selectedRows.filter(row=>/^<1[,.]8$/.test(String(row[14]||'').replace(/\s/g,''))).length);
  set('high',nums.filter(n=>n>200).length);
  set('average',nums.length?(nums.reduce((a,b)=>a+b,0)/nums.length).toLocaleString('es-EC',{maximumFractionDigits:2}):'—');
  set('maximum',nums.length?Math.max(...nums).toLocaleString('es-EC'):'—');
  const bars=(arr,total)=>arr.map(([name,n])=>`<div class="micro-bar-row"><span>${esc(name)}</span><div class="micro-bar-track"><div class="micro-bar-fill ${name==='Aceptable'?'micro-bar-warning':name==='Rechazado'?'micro-bar-danger':name==='No evaluable'?'micro-bar-muted':''}" style="width:${total?Math.round(n/total*100):0}%"></div></div><strong>${n}</strong></div>`).join('');
  el.querySelector('#micro-status-bars').innerHTML=bars([['Resultados listos',fin.length],['Pendientes',data.filter(r=>r.status==='ASSIGNED').length],['Sin ingreso oficial',data.filter(r=>r.status==='RECEIVED').length]],data.length);
  el.querySelector('#micro-performance-bars').innerHTML=bars([['Δlog cuantificado',ok.length],['Estimado',ev.filter(e=>e.pki!==null&&e.estimated).length],['No evaluable',ev.filter(e=>e.pki===null).length]],ev.length);
  const keys=new Set(data.filter(r=>r.status==='FINISHED').flatMap(r=>exportRows([r],parameter,query).map(result=>JSON.stringify([r.id,result[3]]))));
  el.querySelectorAll('#micro-results-body tr[data-result-id]').forEach(row=>{const match=keys.has(JSON.stringify([row.dataset.resultId,row.dataset.resultParameter]));row.dataset.filteredOut=match?'':'1';row.hidden=!match;if(match)matchingRows++;});
  let empty=el.querySelector('.result-empty');if(!empty){empty=document.createElement('p');empty.className='result-empty';empty.setAttribute('role','status');el.querySelector('#micro-results-body').closest('.sample-table-wrap').after(empty);}empty.hidden=matchingRows>0;empty.textContent='No hay resultados finalizados con estos filtros.';
  const count=el.querySelector('#micro-results-count');if(count)count.textContent=`${matchingRows} resultados coincidentes · exportación con los mismos filtros · datos cargados`;
  el.querySelector('#micro-results-body')?.closest('.sample-table-wrap')?.microPaginationRefresh?.();
 }
 el.querySelector('#micro-export-excel').onclick=()=>downloadMicroExcel(el).catch(err=>feedback(el,'Error al exportar Excel: '+err.message));el.querySelector('#micro-export-pdf').onclick=()=>downloadMicroPdf(el);inputs.forEach(input=>input.addEventListener('change',refresh));parameterInput?.addEventListener('change',refresh);quick?.addEventListener('input',refresh);el.querySelector('#micro-clear-filters').onclick=()=>{inputs.forEach(input=>input.value='');if(parameterInput)parameterInput.value='';if(quick)quick.value='';refresh();};refresh();
}

let sampleViewMode="samples";
let activeSampleTab="reception";
const erState={search:"",mode:"all",parameter:"",type:"",date:"",size:"10",page:0};
const erStatus=r=>r.status==='RECEIVED'?'received':r.status==='FINISHED'?'finished':r.status==='ASSIGNED'?(r.analysis?.date?'running':'assigned'):'other';
const sampleTabIcons={reception:"📥",official:"📋",analysis:"🧪",consolidated:"📁",results:"📊",duplicates:"🔬",qc:"🛡️"};
// V1.0.255: lectura exclusivamente local del historial ya cargado; sin consultas adicionales.
function showSampleTrace(r){
 const existing=document.getElementById('psi-trace-dialog');if(existing)existing.remove();
 const history=Array.isArray(r.history)?r.history:[];
 const stages=[['RECEIVED','Recepción'],['ASSIGNED','Ingreso oficial'],['FINISHED','Análisis finalizado']];
 const current=stages.findIndex(([state])=>state===r.status);
 const stageHtml=stages.map(([state,label],i)=>`<div class="psi-trace-step ${i<=current?'is-done':''} ${i===current?'is-current':''}"><span class="psi-trace-dot">${i<current?'✓':i===current?'●':i+1}</span><span>${label}</span></div>`).join('');
 const rows=history.map(h=>`<li><strong>${esc(h.action||'Evento')}</strong><span>${esc(h.at||'Fecha no registrada')}</span><small>${esc(h.uid||'Usuario no registrado')}</small>${h.parametersReviewed?`<small>Parámetros originales: ${esc((h.parametersBefore||[]).join(', '))} · Confirmados: ${esc((h.parametersAfter||[]).join(', '))}${h.parameterReason?' · Motivo: '+esc(h.parameterReason):''}</small>`:''}</li>`).join('');
 const dialog=document.createElement('dialog');dialog.id='psi-trace-dialog';dialog.className='psi-trace-dialog';
 dialog.innerHTML=`<div class="psi-trace-header"><div><small>EXPEDIENTE · TRAZABILIDAD</small><h2>Muestra ${esc(r.code||'')}</h2><p>${esc(r.type||'')} · ${r.parentId?'Duplicado':'Original'}</p></div><button type="button" class="secondary psi-trace-close" aria-label="Cerrar trazabilidad">✕</button></div><div class="psi-trace-body"><h3>Seguimiento del proceso</h3><div class="psi-trace-steps">${stageHtml}</div><h3>Historial de movimientos</h3>${rows?`<ol class="psi-trace-history">${rows}</ol>`:'<p>No hay movimientos históricos disponibles en este expediente.</p>'}<p class="psi-trace-note">Información del expediente cargado. No modifica datos ni genera consultas a Firebase.</p></div><div class="psi-trace-footer"><button type="button" class="secondary psi-trace-close">Cerrar</button></div>`;
 document.body.appendChild(dialog);dialog.querySelectorAll('.psi-trace-close').forEach(btn=>btn.addEventListener('click',()=>dialog.close()));dialog.addEventListener('close',()=>dialog.remove());dialog.addEventListener('click',e=>{if(e.target===dialog)dialog.close()});dialog.showModal();
}
const sampleTabNames={reception:"Recepción",official:"Ingreso oficial",analysis:"Análisis",consolidated:"Registro general",results:"Resultados y NMP",duplicates:"Control de duplicados",qc:"Control de calidad Q1/Q2/Q3"};
let analysisFilters={mode:'all',date:'',analyst:'',parameter:'',search:''};
const analysisToday=()=>new Intl.DateTimeFormat('en-CA',{timeZone:'America/Guayaquil',year:'numeric',month:'2-digit',day:'2-digit'}).format(new Date());
const analysisState=(r,today)=>r.analysis?.date?'running':!r.plannedDate?'undated':r.plannedDate<today?'late':r.plannedDate===today?'today':'future';
function analysisWorklist(rows,editable){
 const today=analysisToday(), modes=[['all','Asignados'],['today','Por iniciar hoy'],['late','Atrasados'],['future','Próximos'],['running','En ejecución'],['undated','Sin fecha']];
 const labels=Object.fromEntries(modes);const sorted=[...rows].sort((a,b)=>({late:0,running:1,today:2,undated:3,future:4}[analysisState(a,today)]-({late:0,running:1,today:2,undated:3,future:4}[analysisState(b,today)]))||String(a.plannedDate||'').localeCompare(String(b.plannedDate||''))||String(a.plannedTime||'').localeCompare(String(b.plannedTime||'')));
 const options=(values)=>[...new Set(values.filter(Boolean))].sort().map(v=>`<option value="${esc(v)}">${esc(v)}</option>`).join('');
 return `<section class="card sample-section micro-pending-section elisa-analysis"><div class="workflow-heading"><div><span class="workflow-kicker">ETAPA 03 · PROCESAMIENTO ANALÍTICO</span><h2>Centro operativo de análisis</h2><p>Gestione las asignaciones y continúe los expedientes iniciados.</p></div><span class="workflow-badge">${pendingReady.ASSIGNED?rows.length+' asignados':'Sincronizando…'}</span></div><div class="ea-kpis">${modes.map(([key,label])=>`<button type="button" data-ea-mode="${key}" aria-pressed="false"><small>${label}</small><strong>${pendingReady.ASSIGNED?(key==='all'?rows.length:rows.filter(r=>analysisState(r,today)===key).length):'…'}</strong></button>`).join('')}</div><div class="ea-filters"><label>Buscar muestra<input type="search" data-ea-filter="search" placeholder="Código, empresa o sucursal"></label><label>Fecha prevista<select data-ea-filter="date"><option value="">Todas</option>${options(rows.map(r=>r.plannedDate))}</select></label><label>Analista<select data-ea-filter="analyst"><option value="">Todos</option>${options(rows.map(r=>r.analyst))}</select></label><label>Parámetro<select data-ea-filter="parameter"><option value="">Todos</option>${options(rows.flatMap(r=>r.parameters||[]))}</select></label><button type="button" class="secondary" data-ea-reset>Limpiar filtros</button></div><p data-ea-count role="status"></p><div class="sample-table-wrap" data-ea-table><table class="sample-table"><thead><tr><th>Muestra</th><th>Parámetros</th><th>Programación</th><th>Analista</th><th>Estado</th><th>Acción</th></tr></thead><tbody>${sorted.map(r=>{const state=analysisState(r,today);return `<tr data-ea-row="${esc(r.id)}"><td><strong>${esc(r.code)}</strong><br><small>${esc(r.company||'')}${r.parentId?' · Duplicado':''}</small></td><td>${esc((r.parameters||[]).join(' · '))}</td><td>${esc(r.plannedDate?qcDisplayDate(r.plannedDate):'Sin fecha')}<br><small>${esc(r.plannedTime||'')}</small></td><td>${esc(r.analyst||'Sin asignar')}</td><td><span class="ea-state ea-${state}">${labels[state]}</span>${r.analysis?.date?`<br><small>Fecha real: ${esc(qcDisplayDate(r.analysis.date))}</small>`:''}</td><td><button type="button" class="secondary" data-action="analyze" data-id="${esc(r.id)}">${!editable||state==='future'?'Consultar':state==='running'?'Continuar':'Abrir análisis'}</button></td></tr>`}).join('')}</tbody></table></div><div class="ea-empty" data-ea-empty hidden></div><div id="analysis-panel"></div></section>`;
}
function bindAnalysisWorklist(el,rows){const root=el.querySelector('.elisa-analysis');if(!root)return;const today=analysisToday();const byId=new Map(rows.map(r=>[String(r.id),r]));const controls=[...root.querySelectorAll('[data-ea-filter]')];for(const c of controls){c.value=analysisFilters[c.dataset.eaFilter]||'';analysisFilters[c.dataset.eaFilter]=c.value;c.addEventListener('input',()=>{analysisFilters[c.dataset.eaFilter]=c.value;paint()});}function paint(){let n=0;const f=analysisFilters;root.querySelectorAll('[data-ea-mode]').forEach(b=>b.setAttribute('aria-pressed',String(b.dataset.eaMode===f.mode)));root.querySelectorAll('[data-ea-row]').forEach(tr=>{const r=byId.get(tr.dataset.eaRow);const match=(f.mode==='all'||analysisState(r,today)===f.mode)&&(!f.date||r.plannedDate===f.date)&&(!f.analyst||r.analyst===f.analyst)&&(!f.parameter||(r.parameters||[]).includes(f.parameter))&&[r.code,r.company,r.branch].join(' ').toLowerCase().includes(f.search.trim().toLowerCase());tr.hidden=!match;tr.style.display=match?'':'none';if(match)n++;});root.querySelector('[data-ea-count]').textContent=`${n} de ${rows.length} asignaciones cargadas`;root.querySelector('[data-ea-table]').hidden=!n;const empty=root.querySelector('[data-ea-empty]');empty.hidden=!!n;empty.textContent=!pendingReady.ASSIGNED?'Verificando asignaciones…':rows.length?'No hay coincidencias con los filtros actuales.':'Jornada al día · No hay análisis asignados pendientes.';}root.querySelectorAll('[data-ea-mode]').forEach(b=>b.onclick=()=>{analysisFilters.mode=b.dataset.eaMode;paint()});root.querySelector('[data-ea-reset]').onclick=()=>{analysisFilters={mode:'all',date:'',analyst:'',parameter:'',search:''};controls.forEach(c=>c.value='');paint()};paint();}
function display(el,user,profile){
 // Mantener el formulario analítico montado durante actualizaciones Firebase:
 // recrearlo mientras está abierto destruye sus eventos y los datos escritos.
 if(document.querySelector('#psi-analysis-workspace[open],#psi-sample-edit-workspace[open]'))return;
 const oldReception=el.querySelector('#sample-reception');
 if(oldReception?.dataset.saving==='1')return;
 const oldAssignment=el.querySelector('#sample-assignment');
 if(oldAssignment?.dataset.saving==='1'||(oldAssignment?.dataset.dirty==='1'&&oldAssignment.getClientRects().length>0))return;
 const receptionDraft=oldReception?new FormData(oldReception):null;
 const editable=allowed(profile);
 const pending=records.filter(r=>r.status==='RECEIVED'&&!r.parentId);
 const assigned=records.filter(r=>r.status==='ASSIGNED');
 el.innerHTML=`<div class="eyebrow">GESTIÓN ANALÍTICA</div><h1>Registro de muestras y duplicados</h1><p class="intro">Recepción → ingreso oficial → análisis. Original y duplicado conservan expedientes independientes.</p><div class="sample-kpis"><div class="card"><small>Muestras totales</small><h2>${sampleTotal??'…'}</h2></div><div class="card"><small>Pendientes de ingreso</small><h2>${pendingReady.RECEIVED?pending.length:"…"}</h2></div><div class="card"><small>Pendientes de análisis</small><h2>${pendingReady.ASSIGNED?assigned.length:"…"}</h2></div><div class="card"><small>Duplicados</small><h2>${globalMetrics.duplicates??"…"}</h2></div></div><div class="sample-info">Total de muestras verificadas: ${sampleTotal??"verificando…"} · Filas del historial consultado: ${records.length}. ${metricError?metricError+" ":""}${historyError?historyError:historyAutoRunning?"Consulta histórica activa; indicadores globales independientes.":historyExhausted?"Historial disponible; cambios recientes sincronizados.":"Indicadores globales independientes de los registros visibles."}</div><div class="sample-info">El responsable de recepción registra los datos primarios una sola vez. El ingreso oficial asigna la muestra. El duplicado hereda los datos de origen, pero su análisis y cierre son independientes.</div><div id="sample-feedback" role="status" class="sample-feedback">${esc(message)}</div>
 <section class="card sample-section"><div class="reception-heading"><div><span class="reception-kicker">ETAPA 01 · GESTIÓN DE MUESTRAS</span><h2>Recepción de muestras</h2><p>Complete todos los campos para registrar la recepción. El código debe ser único.</p></div><span class="reception-required">Campos obligatorios excepto observaciones</span></div><form id="sample-reception" class="sample-grid reception-form"><div class="elisa-reception-progress" aria-label="Avance de recepción">${["Identificación","Parámetros","Recepción","Condiciones"].map((x,i)=>`<span data-reception-step="${i}"><b>${i+1}</b> ${x}</span>`).join("")}</div><div class="reception-group-title">01 · Identificación</div>${field('code','Código de muestra','text','required maxlength="35" placeholder="Ej. 2130"')}${select('type','Tipo de muestra',opts(['Agua residual','Agua potable','Agua de consumo','Agua natural','Cliente','Agua superficial','Agua de piscina','Alimento','Otra']))}<div class="reception-group-title">02 · Alcance analítico</div><fieldset class="sample-parameters reception-parameters"><legend>Parámetros solicitados <span class="required-star">*</span></legend>${parameters.map((p,i)=>`<label class="sample-check"><input type="checkbox" name="parameter" value="${esc(p)}" ${i===0?'checked':''}> ${esc(p)}</label>`).join('')}</fieldset><div class="reception-group-title">03 · Muestreo y recepción</div>${field('receivedDate','Fecha de ingreso','date',`required value="${now()}"`)}${easyTime('sampleTime','Hora de toma')}${select('sampledBy','Iniciales de toma de muestra',opts(['Cliente','AC','VV','JN','JJF','JF','LP','RR','FT','RM']))}${easyTime('receivedTime','Hora de recepción')}<div class="reception-group-title">04 · Condiciones y observaciones</div>${select('receivedBy','Recibido por',opts(['ME','NS','LP','JF','JJF']))}${select('storage','Temperatura de almacenamiento',opts(['<10 °C','2–8 °C','Ambiente','Otra']))}<label class="elisa-notes">Observaciones (opcional)<textarea name="notes" maxlength="400" rows="2" placeholder="Agregue una observación si corresponde"></textarea></label><div class="sample-actions"><div class="elisa-reception-status"><strong data-reception-status role="status"></strong><small data-reception-warning></small></div><button type="submit" ${!editable?'disabled':''}>Guardar recepción</button></div></form></section>
 <section class="card sample-section elisa-records"><div class="workflow-heading"><div><span class="workflow-kicker">CONSULTA · TRAZABILIDAD</span><h2>Registro general de muestras</h2><p>Gestione expedientes y consulte su estado actual.</p></div><span class="workflow-badge">${sampleTotal===null?'Verificando total…':sampleTotal+' registros en total'}</span></div><div class="sample-table-wrap"><table class="sample-table"><thead><tr><th>Código / tipo</th><th>Empresa / sucursal</th><th>Parámetros</th><th>Recepción</th><th>Estado</th><th>Acciones</th></tr></thead><tbody>${records.map(r=>{const st=erStatus(r),id=esc(r.id),hasDup=records.some(x=>x.parentId===r.id);const btn=(action,label,disabled=false)=>`<button type="button" class="secondary" data-action="${action}" data-id="${id}" ${disabled?'disabled':''}>${label}</button>`;const labels={received:'Pendiente de ingreso',assigned:'Pendiente de análisis',running:'En ejecución',finished:'Finalizado',other:'Estado no identificado'};return `<tr data-er-id="${id}"><td><strong class="er-code">${esc(r.code)}</strong><small>${esc(r.type||'—')}${r.parentId?' · Duplicado':hasDup?' · Con duplicado':''}</small></td><td><strong>${esc(r.company||'Sin asignar')}</strong><small>${esc(r.branch||'')}</small></td><td><div class="er-params">${(r.parameters||[]).map(p=>`<span title="${esc(p)}" aria-label="${esc(p)}">${esc({'Coliformes fecales':'CF','Coliformes totales':'CT','E. coli':'EC'}[p]||p)}</span>`).join('')}</div></td><td>${esc(r.receivedDate?qcDisplayDate(r.receivedDate):'—')}<small>${esc(r.receivedTime||'')}</small></td><td><span class="er-status er-${st}">${labels[st]}</span></td><td><div class="er-actions">${st==='received'&&editable?btn('official','Ingresar'):st!=='received'&&st!=='other'?btn('analyze',st==='finished'?'Consultar':st==='running'?'Continuar':'Abrir análisis'):btn('trace','Consultar')}<details class="er-menu"><summary aria-label="Más acciones para ${esc(r.code)}">⋯</summary><div>${st==='received'&&editable?btn('edit','Editar recepción'):''}${r.status==='ASSIGNED'&&editable?btn('edit-official','Editar ingreso'):''}${btn('trace','Trazabilidad')}${!r.parentId&&r.status!=='RECEIVED'&&editable?btn('duplicate',hasDup?'Duplicado existente':'Generar -R',hasDup):''}</div></details></div></td></tr>`}).join('')}</tbody></table></div><div class="er-empty" hidden role="status"></div></section>
 <section class="card sample-section"><div class="workflow-heading"><div><span class="workflow-kicker">ETAPA 02 · ASIGNACIÓN</span><h2>Ingreso oficial de muestras</h2><p>Seleccione una muestra recibida y programe su ensayo. Los datos de recepción se conservan sin duplicarlos.</p></div><span class="workflow-badge">${pending.length} pendientes</span></div><form id="sample-assignment" class="sample-grid elisa-assignment"><div class="assignment-progress">${['Muestra','Parámetros','Identificación','Asignación'].map((x,i)=>`<span data-assignment-step="${i}"><b>${i+1}</b> ${x}</span>`).join('')}</div><div class="assignment-title">01 · Selección de muestra</div>${select('id','Muestra pendiente',opts(pending.map(r=>r.code)))}<div class="assignment-preview" data-official-preview>Seleccione una muestra para consultar su recepción.</div><div class="assignment-title">02 · Verificación del alcance analítico</div><div class="assignment-scope"><div data-official-parameters></div><div class="assignment-buttons"><span data-scope-summary role="status"></span><button type="button" class="secondary" data-official-cancel-scope hidden>Cancelar</button><button type="button" class="secondary" data-official-correct>Corregir parámetros</button><button type="button" data-official-confirm>Confirmar parámetros</button></div><label data-official-reason hidden>Motivo de corrección<textarea name="parameterReason" maxlength="400" rows="2"></textarea></label></div><div class="assignment-title">03 · Identificación comercial</div>${field('company','Empresa','text','required maxlength="100" list="micro-companies" autocomplete="off"')}${field('branch','Sucursal','text','maxlength="100" list="micro-branches" autocomplete="off"')}${field('description','Descripción de la muestra','text','maxlength="300" list="micro-descriptions" autocomplete="off"')}<div class="assignment-title">04 · Programación del ensayo</div>${field('plannedDate','Fecha prevista de ensayo','date','required')}${field('plannedTime','Hora prevista de ensayo','time','required')}${select('analyst','Analista previsto',[['','Seleccione'],['LP','LP — Lizbeth Prieto'],['NS','NS — Nidia Sánchez']])}<div class="sample-actions"><span data-official-status role="status"></span><button type="submit" id="official-submit" disabled>Confirmar ingreso y asignar</button><button type="button" class="secondary" id="official-cancel">Limpiar formulario</button></div></form><datalist id="micro-companies">${catalog.companies.map(v=>`<option value="${esc(v)}">`).join('')}</datalist><datalist id="micro-branches">${catalog.branches.map(v=>`<option value="${esc(v)}">`).join('')}</datalist><datalist id="micro-descriptions">${catalog.descriptions.map(v=>`<option value="${esc(v)}">`).join('')}</datalist><p class="sample-catalog-note">Sugerencias compartidas: los valores se incorporan al confirmar el ingreso oficial. Puede escribir nuevos valores.</p></section>
 ${analysisWorklist(assigned,editable)}
 ${sampleViewMode==='quality'?plannerSection():''}
 ${dailySection(editable)}
 ${consolidatedSection(records)}`;

 if(sampleViewMode!=="quality"){
   const sections=[...el.querySelectorAll('section.sample-section')];
   // Se mantienen montados todos los formularios: los cambios de pestaña no crean suscripciones.
   const tabFor=(section,i)=>['reception','consolidated','official','analysis','qc','results','duplicates'][i]||null;
   sections.forEach((section,i)=>{const tab=tabFor(section,i);if(tab)section.dataset.sampleTab=tab;else section.hidden=true;});
   const tabs=document.createElement('nav');tabs.className='micro-workflow-tabs';tabs.setAttribute('aria-label','Etapas de gestión de muestras');
   tabs.innerHTML=Object.entries(sampleTabNames).map(([key,label],i)=>`<button type="button" class="micro-workflow-tab" data-tab="${key}" aria-pressed="false"><span class="micro-tab-icon" aria-hidden="true">${sampleTabIcons[key]}</span><span class="micro-tab-label">${label}</span><strong>${key==='official'?(pendingReady.RECEIVED?pending.length:'…'):key==='analysis'?(pendingReady.ASSIGNED?assigned.length:'…'):key==='consolidated'?(sampleTotal??'…'):key==='results'?(globalMetrics.finished??'…'):key==='duplicates'?(globalMetrics.duplicates??'…'):key==='qc'?dailyRows().length:(sampleTotal??'…')}</strong></button>`).join('');
   const info=el.querySelector('.sample-info');info?.after(tabs);el.classList.add("elisa-compact-navigation");
   const toolbar=document.createElement('div');toolbar.className='micro-nav-toolbar';toolbar.innerHTML='<div class="micro-nav-heading"><strong>Centro de gestión analítica</strong><small>Seleccione un módulo para trabajar</small></div><label class="micro-nav-search">⌕ <input type="search" placeholder="Buscar módulo…" aria-label="Buscar módulo" autocomplete="off"></label>';
   tabs.before(toolbar);
   const navSearch=toolbar.querySelector('input');navSearch.addEventListener('input',()=>{const q=navSearch.value.trim().toLocaleLowerCase('es');tabs.querySelectorAll('[data-tab]').forEach(b=>{b.hidden=!!q&&!b.textContent.toLocaleLowerCase('es').includes(q);});});
   // V1.0.255: filtro y paginación exclusivamente sobre filas ya cargadas.
   // No modifica la búsqueda histórica ni añade consultas Firestore.
   const generalSection=sections.find(section=>section.dataset.sampleTab==='consolidated');
   const generalTable=generalSection?.querySelector('.sample-table');
   if(generalTable){
     const body=generalTable.tBodies[0], rows=[...body.querySelectorAll('[data-er-id]')], byId=new Map(records.map(r=>[r.id,r]));
     const modes=[['all','Registros cargados'],['received','Pendientes de ingreso'],['assigned','Por iniciar'],['running','En ejecución'],['finished','Finalizados'],['duplicate','Duplicados']];
     const matchMode=(r,m)=>m==='all'||(m==='duplicate'?!!r.parentId:erStatus(r)===m);
     const options=values=>[...new Set(values.filter(Boolean))].sort().map(v=>`<option value="${esc(v)}">${esc(v)}</option>`).join('');
     const controls=document.createElement('div');controls.className='er-controls';
     controls.innerHTML=`<div class="er-kpis">${modes.map(([m,l])=>`<button type="button" data-er-mode="${m}" aria-pressed="false"><small>${l}</small><strong>${records.filter(r=>matchMode(r,m)).length}</strong></button>`).join('')}</div><div class="er-filters"><label>Buscar expediente<input data-er-filter="search" type="search" placeholder="Código, empresa, sucursal…"></label><label>Parámetro<select data-er-filter="parameter"><option value="">Todos</option>${options(records.flatMap(r=>r.parameters||[]))}</select></label><label>Tipo<select data-er-filter="type"><option value="">Todos</option>${options(records.map(r=>r.type))}</select></label><label>Fecha de recepción<input type="date" data-er-filter="date"></label><button type="button" class="secondary" data-er-reset>Limpiar filtros</button></div><div class="er-legend">CF · Coliformes fecales &nbsp; | &nbsp; CT · Coliformes totales &nbsp; | &nbsp; EC · E. coli</div>`;
     generalTable.closest('.sample-table-wrap').before(controls);
     const footer=document.createElement('div');footer.className='er-footer';footer.innerHTML='<span role="status" data-er-count></span><label>Mostrar <select data-er-size><option>10</option><option>25</option><option>50</option></select></label><button type="button" class="secondary" data-er-prev aria-label="Página anterior">‹</button><span data-er-page></span><button type="button" class="secondary" data-er-next aria-label="Página siguiente">›</button>';generalSection.append(footer);
     const fields=[...controls.querySelectorAll('[data-er-filter]')];fields.forEach(f=>{f.value=erState[f.dataset.erFilter];if(f.value!==erState[f.dataset.erFilter])erState[f.dataset.erFilter]=f.value;});footer.querySelector('[data-er-size]').value=erState.size;
     const norm=v=>String(v??'').normalize('NFD').replace(/[\u0300-\u036f]/g,'').toLowerCase();
     const paint=()=>{const q=norm(erState.search.trim());const matches=rows.filter(row=>{const r=byId.get(row.dataset.erId);return r&&matchMode(r,erState.mode)&&(!erState.parameter||(r.parameters||[]).includes(erState.parameter))&&(!erState.type||r.type===erState.type)&&(!erState.date||r.receivedDate===erState.date)&&(!q||norm([r.code,r.company,r.branch,r.type,...(r.parameters||[]),row.textContent].join(' ')).includes(q));});const n=Number(erState.size),pages=Math.max(1,Math.ceil(matches.length/n));erState.page=Math.max(0,Math.min(erState.page,pages-1));const visible=new Set(matches.slice(erState.page*n,(erState.page+1)*n));rows.forEach(row=>{row.hidden=!visible.has(row);row.style.display=row.hidden?'none':'';row.querySelector('details')?.removeAttribute('open');});controls.querySelectorAll('[data-er-mode]').forEach(b=>b.setAttribute('aria-pressed',String(b.dataset.erMode===erState.mode)));footer.querySelector('[data-er-count]').textContent=`${matches.length?erState.page*n+1:0}–${Math.min((erState.page+1)*n,matches.length)} de ${matches.length} coincidencias · ${rows.length} cargados`;footer.querySelector('[data-er-page]').textContent=`${erState.page+1} / ${pages}`;footer.querySelector('[data-er-prev]').disabled=erState.page===0;footer.querySelector('[data-er-next]').disabled=erState.page>=pages-1;const empty=generalSection.querySelector('.er-empty');empty.hidden=matches.length>0;empty.textContent=rows.length?'No hay coincidencias con los filtros actuales.':'No hay expedientes cargados.';};
     fields.forEach(f=>f.addEventListener(f.tagName==='SELECT'?'change':'input',()=>{erState[f.dataset.erFilter]=f.value;erState.page=0;paint();}));controls.querySelectorAll('[data-er-mode]').forEach(b=>b.onclick=()=>{erState.mode=b.dataset.erMode;erState.page=0;paint();});controls.querySelector('[data-er-reset]').onclick=()=>{Object.assign(erState,{search:'',mode:'all',parameter:'',type:'',date:'',page:0});fields.forEach(f=>f.value='');paint();};footer.querySelector('[data-er-size]').onchange=e=>{erState.size=e.target.value;erState.page=0;paint();};footer.querySelector('[data-er-prev]').onclick=()=>{erState.page--;paint();};footer.querySelector('[data-er-next]').onclick=()=>{erState.page++;paint();};generalSection.addEventListener('click',e=>{const menu=e.target.closest('.er-menu');generalSection.querySelectorAll('.er-menu[open]').forEach(d=>{if(d!==menu||e.target.closest('button'))d.open=false;}); });generalSection.querySelectorAll('.er-menu').forEach(menu=>{const trigger=menu.querySelector('summary'),panel=menu.querySelector('div');menu.addEventListener('toggle',()=>{if(!menu.open)return;const r=trigger.getBoundingClientRect();panel.style.left=Math.max(8,Math.min(r.right-panel.offsetWidth,window.innerWidth-panel.offsetWidth-8))+'px';panel.style.top=Math.max(8,r.bottom+panel.offsetHeight+8>window.innerHeight?r.top-panel.offsetHeight-6:r.bottom+6)+'px';});menu.addEventListener('keydown',e=>{if(e.key==='Escape'){menu.open=false;trigger.focus();}});});generalSection.querySelector('.sample-table-wrap').addEventListener('scroll',()=>generalSection.querySelectorAll('.er-menu[open]').forEach(d=>d.open=false));paint();
   }
   const qcSection=sections.find(section=>section.dataset.sampleTab==='qc');
   if(qcSection){
     const table=qcSection.querySelector('.sample-table'), rows=[...table.tBodies[0].rows].filter(r=>r.cells.length===8);
     const panel=document.createElement('div');panel.className='eq-controls';
     const modes=[['all','Jornadas'],['SIN EVALUAR','Sin evaluar'],['NO CONFORME','No conformes'],['CONFORME','Conformes'],['PROGRAMACIÓN ATRASADA','Programación atrasada']];
     const state={mode:'all',q:'',search:'',page:0,size:10};
     const match=(r,m)=>m==='all'||[...r.querySelectorAll('[data-qc-status]')].some(c=>(!state.q||c.dataset.qcStatus===state.q)&&c.dataset.qcLabel===m);
     panel.innerHTML=`<div class="eq-kpis">${modes.map(([m,l])=>`<button type="button" data-eq-mode="${m}" aria-pressed="false"><small>${l}</small><strong>0</strong></button>`).join('')}</div><div class="eq-filters"><label>Buscar jornada<input type="search" placeholder="Fecha, parámetro o muestra…"></label><label>Control<select><option value="">Todos</option><option>Q1</option><option>Q2</option><option>Q3</option></select></label><button type="button" class="secondary" data-eq-reset>Limpiar filtros</button></div>`;
     table.closest('.sample-table-wrap').before(panel);
     const footer=document.createElement('div');footer.className='eq-footer';footer.innerHTML='<span role="status"></span><label>Mostrar <select><option>10</option><option>25</option><option>50</option></select></label><button type="button" class="secondary" data-prev aria-label="Página anterior">‹</button><b></b><button type="button" class="secondary" data-next aria-label="Página siguiente">›</button>';table.closest('.sample-table-wrap').after(footer);
     const empty=document.createElement('tr');empty.innerHTML='<td colspan="8">No hay jornadas para los filtros seleccionados.</td>';table.tBodies[0].append(empty);
     const input=panel.querySelector('input'),select=panel.querySelector('select');
     const paint=()=>{const base=rows.filter(r=>r.textContent.toLowerCase().includes(state.search.toLowerCase()));panel.querySelectorAll('[data-eq-mode]').forEach(b=>{b.querySelector('strong').textContent=base.filter(r=>match(r,b.dataset.eqMode)).length;b.setAttribute('aria-pressed',String(state.mode===b.dataset.eqMode));});const list=base.filter(r=>match(r,state.mode));const pages=Math.max(1,Math.ceil(list.length/state.size));state.page=Math.max(0,Math.min(state.page,pages-1));const visible=new Set(list.slice(state.page*state.size,(state.page+1)*state.size));rows.forEach(r=>r.style.display=visible.has(r)?'':'none');empty.style.display=list.length?'none':'';footer.querySelector('span').textContent=`${list.length} coincidencias · ${rows.length} jornadas cargadas`;footer.querySelector('b').textContent=`${state.page+1} / ${pages}`;footer.querySelector('[data-prev]').disabled=!state.page;footer.querySelector('[data-next]').disabled=state.page>=pages-1;};
     panel.querySelectorAll('[data-eq-mode]').forEach(b=>b.onclick=()=>{state.mode=state.mode===b.dataset.eqMode?'all':b.dataset.eqMode;state.page=0;paint();});input.oninput=()=>{state.search=input.value.trim();state.page=0;paint();};select.onchange=()=>{state.q=select.value;state.page=0;paint();};panel.querySelector('[data-eq-reset]').onclick=()=>{input.value=select.value='';Object.assign(state,{mode:'all',q:'',search:'',page:0});paint();};footer.querySelector('select').onchange=e=>{state.size=Number(e.target.value);state.page=0;paint();};footer.querySelector('[data-prev]').onclick=()=>{state.page--;paint();};footer.querySelector('[data-next]').onclick=()=>{state.page++;paint();};paint();
   }

   const selectTab=(tab,scroll=false)=>{
     activeSampleTab=sampleTabNames[tab]?tab:'reception';
     if(['results','duplicates','consolidated'].includes(activeSampleTab))queueMicrotask(()=>ensureAnalyticalHistory(el,user,profile));
     sections.forEach(section=>{if(section.dataset.sampleTab)section.hidden=section.dataset.sampleTab!==activeSampleTab;});
     tabs.querySelectorAll('[data-tab]').forEach(button=>{const active=button.dataset.tab===activeSampleTab;button.setAttribute('aria-pressed',String(active));button.classList.toggle('is-active',active);});
     if(scroll)tabs.scrollIntoView({behavior:window.matchMedia('(prefers-reduced-motion: reduce)').matches?'auto':'smooth',block:'start'});
   };
   tabs.querySelectorAll('[data-tab]').forEach(button=>button.addEventListener('click',()=>selectTab(button.dataset.tab)));
   el._selectSampleTab=selectTab;
   selectTab(activeSampleTab);
   el.querySelectorAll('.sample-kpis>.card').forEach((card,i)=>{const tab=['consolidated','official','analysis','duplicates'][i];card.setAttribute('role','button');card.setAttribute('tabindex','0');card.setAttribute('aria-label','Abrir '+sampleTabNames[tab]);const open=()=>selectTab(tab,true);card.addEventListener('click',open);card.addEventListener('keydown',e=>{if(e.key==='Enter'||e.key===' '){e.preventDefault();open();}});});
 }
 el.classList.toggle('qc390-center',sampleViewMode==='quality');el.classList.toggle('elisa-compact-navigation',sampleViewMode!=='quality');
 if(sampleViewMode==='quality'){
   const sections=[...el.querySelectorAll('section.sample-section')];
   sections.forEach(section=>{if(!section.classList.contains('qc-planner')&&!section.querySelector('#micro-daily-editor'))section.hidden=true;});
   const heading=el.querySelector('h1');if(heading)heading.textContent='Centro de control de calidad';
   const eyebrow=el.querySelector('.eyebrow');if(eyebrow)eyebrow.textContent='CONTROL DE CALIDAD · Q1 + Q2 + Q3';
   const intro=el.querySelector('.intro');if(intro)intro.textContent='Planificación, ejecución y trazabilidad de Q1, Q2 y Q3 en un solo espacio.';
   [...el.children].forEach(child=>{if(child.classList?.contains('sample-kpis')||child.classList?.contains('sample-info'))child.hidden=true;});
 }
 if(sampleViewMode==='quality'){
  enhanceQcPlanner(el);
  showQcLoadedIndicators(el,dailyControls);
  enhanceQcHistory(el);
  enhanceQcAnalytics(el);
  enhanceQcExpediente(el);
  enhanceQcExpediente237(el);
  const refresh=el.querySelector('#qc-planner-refresh');if(refresh){refresh.disabled=plannerLoading;refresh.textContent=plannerLoading?'Consultando…':'Actualizar recursos';refresh.onclick=()=>{void loadPlannerResources(el,user,profile,{force:true});};}
  if(!plannerAutoRequested&&!plannerLoaded&&!plannerLoading){plannerAutoRequested=true;void loadPlannerResources(el,user,profile);}
  el.querySelectorAll('[data-qc-go]').forEach(b=>b.addEventListener('click',()=>{if(b.dataset.qcGo==='strains'&&b.dataset.qcAtcc){sessionStorage.setItem('micro_reactivation_context',JSON.stringify({atcc:b.dataset.qcAtcc,medium:'Control de calidad',test:'Q1',origin:'qc-planner'}));}window.dispatchEvent(new CustomEvent('micro:navigate',{detail:{page:b.dataset.qcGo,atcc:b.dataset.qcAtcc||''}}));}));
  el.querySelectorAll('[data-qc-q3-id]').forEach(b=>b.addEventListener('click',()=>{
   const id=b.dataset.qcQ3Id;
   const open=el.querySelector(`[data-daily="${CSS.escape(id)}"]`);
   if(open){open.dataset.qcPreferred='Q3';open.click();delete open.dataset.qcPreferred;}
  }));
  el.querySelectorAll('[data-qc-evaluate]').forEach(b=>b.addEventListener('click',()=>{const base=b.dataset.qcBase||'';const q=b.dataset.qcEvaluate;if(q==='Q3'){const first=b.closest('.qc150-card')?.querySelector('[data-qc-q3-id]');if(first){first.click();}else{plannerError='No se encontró una jornada Q3 ejecutada pendiente de revisión.';display(el,user,profile);}return;}const row=q==='Q1'?q1ExecutedCandidate(base,plannerDay(),plannerLast('Q1')?.date||''):q2Candidate(q2Schedule(plannerDay()),plannerDay());if(row){const open=el.querySelector(`[data-daily="${CSS.escape(row.id)}"]`);if(open){open.dataset.qcPreferred=q;open.click();delete open.dataset.qcPreferred;}}else{plannerError='No hay una jornada ejecutada hoy. Registre primero el análisis real de las muestras.';display(el,user,profile);}}));
 }
 el.querySelectorAll('[data-qc-open-sample]').forEach(button=>button.addEventListener('click',()=>{const r=records.find(x=>x.id===button.dataset.qcOpenSample);if(!r||r.status!=='ASSIGNED')return;analysis(el,r,user,profile,editable);openAnalysisWorkspace(el,r,user,profile);}));
 el.querySelectorAll('[data-daily]').forEach(button=>button.addEventListener('click',()=>{const row=dailyRows().find(x=>x.id===button.dataset.daily);if(!row||!row.executedCodes.size)return;const old=dailyControls.find(x=>x.id===row.id);const preferredQc=button.dataset.qcPreferred||'Q1';const mediaHint=qcMediaForDate(row.date);const panel=el.querySelector('#micro-daily-editor');const controlFields=['Q1','Q2','Q3'].map(q=>`<fieldset class="qc-detail"><legend>${q} · ${q==='Q1'?'Control positivo / negativo':q==='Q2'?'Muestra fortificada':'Esterilidad de medios'}</legend><p class="qc-help">${q==='Q1'?'Registre la fase y los resultados observados para cada medio realmente ensayado.':q==='Q2'?'Registre la matriz, el NMP y los resultados observados. La conformidad requiere verificar los límites del método.':'El blanco debe permanecer sin crecimiento observable. Verifique lote vigente y condiciones reales antes de aprobar.'}</p><label>Aplicabilidad<select name="${q}_status"><option value="PENDIENTE">Pendiente de evaluación</option><option value="CONFORME">Ejecutado · conforme</option><option value="NO_CONFORME">Ejecutado · no conforme</option><option value="NO_APLICA">No aplica (justificar)</option></select></label><label>Fecha real de ejecución<input type="date" name="${q}_date" value="${esc(old?.controls?.[q]?.date||row.date)}"></label><label>Medio(s) efectivamente controlados<select name="${q}_medium"><option value="">Seleccione</option><option>A-1 Medium</option><option>Fluorocult LMX</option><option>Ambos medios</option></select></label>${q==='Q3'?'':`<label>Fase<select name="${q}_phase"><option value="">Seleccione</option><option value="POSITIVO">Positivo</option><option value="NEGATIVO">Negativo</option></select></label>`}${q==='Q2'?'<label>Matriz fortificada<input name="Q2_matrix" placeholder="Ej. Agua destilada"></label><label>NMP observado / 100 mL<input name="Q2_nmp" type="number" min="0" step="any" placeholder="Resultado NMP"></label>':''}<label>Hora inicio 35 °C<input type="datetime-local" name="${q}_start35"></label><label>Hora fin 35 °C<input type="datetime-local" name="${q}_end35"></label><label>Temperatura real 35 °C<input type="number" name="${q}_temp35" min="0" max="60" step="0.1" placeholder="35.0"></label><label>Hora inicio 44,5 °C (si aplica)<input type="datetime-local" name="${q}_start44"></label><label>Hora fin 44,5 °C (si aplica)<input type="datetime-local" name="${q}_end44"></label><label>Temperatura real 44,5 °C (si aplica)<input type="number" name="${q}_temp44" min="0" max="60" step="0.1" placeholder="44.5"></label><label>${q==='Q3'?'Crecimiento observado': 'Formación de gas'}<select name="${q}_gas"><option value="">Sin registrar</option><option value="SI">Sí</option><option value="NO">No</option></select></label>${q==='Q3'?'':`<label>Crecimiento / turbidez<select name="${q}_growth"><option value="">Sin registrar</option><option value="SI">Sí</option><option value="NO">No</option></select></label><label>Color azul-verde LMX (si aplica)<select name="${q}_color"><option value="">No evaluado</option><option value="SI">Sí</option><option value="NO">No</option></select></label><label>Fluorescencia LMX (si aplica)<select name="${q}_fluorescence"><option value="">No evaluado</option><option value="SI">Sí</option><option value="NO">No</option></select></label>`}<label>Observaciones y justificación<input name="${q}_notes" maxlength="500" placeholder="Desviaciones y observaciones"></label><output class="qc-conclusion" data-conclusion="${q}">Conclusión: pendiente de datos</output></fieldset>`).join('');panel.innerHTML=`<form id="daily-form" class="sample-grid"><div><strong>Jornada analítica habilitada: ${esc(row.parameter)} · ${esc(row.date)}</strong><p>Muestras asignadas o con fecha real registrada: ${esc([...row.executedCodes].join(', '))}</p><p>Registrar una evaluación no equivale a comprobar automáticamente los criterios microbiológicos. Verifique las observaciones y los recursos en el planificador Q1/Q2/Q3.</p></div>${controlFields}<div class="sample-actions"><button type="submit">Guardar evaluación de jornada</button><button type="button" class="secondary" id="daily-cancel">Cancelar</button></div><p id="daily-message" role="status"></p></form>`;const form=panel.querySelector('form');
// V1.0.255: observaciones dentro del formulario original; sin panel duplicado.
// Los campos principales representan A-1 cuando se seleccionan ambos medios.
// Para LMX se muestran los mismos campos inmediatamente debajo de los originales.
for(const q of ['Q1','Q2','Q3']){
 const medium=form.elements[q+'_medium'];
 const keys=q==='Q3'?['gas']:['gas','growth','color','fluorescence'];
 const oldResults=old?.controls?.[q]?.mediumResults||{};
 const lmxFields={};
 for(const key of keys){
   const original=form.elements[q+'_'+key];if(!original)continue;
   const label=original.closest('label');
   const extra=label.cloneNode(true);
   const field=extra.querySelector('select');
   field.name=q+'_LMX_'+key;
   field.value=oldResults.LMX?.[key]??'';
   extra.dataset.lmxInline=q;
   extra.firstChild.textContent=(key==='gas'?(q==='Q3'?'Crecimiento observado':'Formación de gas'):key==='growth'?'Crecimiento / turbidez':key==='color'?'Color azul-verde': 'Fluorescencia')+' · Fluorocult LMX';
   label.after(extra);lmxFields[key]=field;
 }
 const refresh=()=>{
   const selection=medium.value;
   const both=selection==='Ambos medios';
   for(const label of form.querySelectorAll('[data-lmx-inline="'+q+'"]')){
     const field=label.querySelector('select');const key=field?.name?.split('_').pop();
     label.hidden=true;
   }
   for(const key of keys){const label=form.elements[q+'_'+key]?.closest('label');if(!label)continue;
     label.hidden=q!=='Q3'&&((key==='gas'||key==='growth')?selection==='Fluorocult LMX':(key==='color'||key==='fluorescence')?selection==='A-1 Medium':false);
     label.firstChild.textContent=(key==='gas'?(q==='Q3'?'Crecimiento observado':'Formación de gas'):key==='growth'?'Crecimiento / turbidez':key==='color'?'Color azul-verde LMX':'Fluorescencia LMX');
   }

 };
 medium.addEventListener('change',refresh);refresh();
 // Restaurar datos anteriores del panel retirado sin perder las evaluaciones individuales.
 if(oldResults.A1&&(!old?.controls?.[q]?.gas))for(const key of keys){const input=form.elements[q+'_'+key];if(input)input.value=oldResults.A1[key]??'';}
 if(oldResults.LMX&&old?.controls?.[q]?.medium==='Fluorocult LMX')for(const key of keys){const input=form.elements[q+'_'+key];if(input)input.value=oldResults.LMX[key]??input.value;}
}

const q2History=dailyControls.filter(x=>x.id!==row.id&&x.controls?.Q2?.date&&['CONFORME','NO_CONFORME'].includes(x.controls.Q2.status)&&x.controls.Q2.date<row.date).sort((a,b)=>b.controls.Q2.date.localeCompare(a.controls.Q2.date));
const q2Last=q2History[0]?.controls?.Q2;
// Alternancia por último control Q2 documentado; sin histórico no se inventa la fase.
const q2AutoPhase=old?.controls?.Q2?.cycleTarget?old.controls.Q2.phase: ['CONFORME','NO_CONFORME'].includes(old?.controls?.Q2?.status)?old.controls.Q2.phase:q2Schedule(plannerDay()).phase;
const phase=(['CONFORME','NO_CONFORME'].includes(old?.controls?.Q1?.status)?old.controls.Q1.phase:'')||qcPhase(dailyControls,row.date,row.id);
const phaseSelect=form.elements['Q1_phase'];phaseSelect.value=phase;phaseSelect.disabled=true;
const q2PhaseField=form.elements.Q2_phase;
if(q2AutoPhase){q2PhaseField.value=q2AutoPhase;q2PhaseField.disabled=true;}
const q2PhaseNote=document.createElement('p');q2PhaseNote.className='qc-help';
q2PhaseNote.textContent=q2AutoPhase?'Fase del ciclo quincenal: '+q2AutoPhase+'. Anclada al primer Q2 documentado; la ejecución no reinicia la alternancia.':'No existe un Q2 anterior válido para determinar alternancia. Seleccione la fase inicial conforme al programa aprobado.';
q2PhaseField.closest('label')?.append(q2PhaseNote);
const q2Tubes=document.createElement('div');q2Tubes.className='qc-tubes';
q2Tubes.innerHTML='<strong>Combinación de tubos · NMP automático</strong><p class="qc-help">Método fijo: 5 tubos de 10 mL, 5 tubos de 1 mL y 5 tubos de 0,1 mL. Ingrese únicamente los tubos positivos (0–5). La consulta usa la tabla NMP 5-5-5 incluida en el ERP; las combinaciones sin entrada verificada quedan pendientes.</p><div class="qc-tube-grid">'+[1,2,3].map((i)=>'<label>Serie '+i+' · '+['10','1','0,1'][i-1]+' mL · positivos de 5<input type="number" min="0" max="5" step="1" name="Q2_positive'+i+'" placeholder="0–5"></label>').join('')+'</div><output id="q2-tube-combination" role="status">Ingrese la combinación.</output>';
form.elements.Q2_nmp.closest('label')?.before(q2Tubes);
const nmpField=form.elements.Q2_nmp;nmpField.type='text';nmpField.readOnly=true;nmpField.placeholder='Se calcula automáticamente';
for(let i=1;i<=3;i++)form.elements['Q2_positive'+i].value=old?.controls?.Q2?.['positive'+i]??'';
function updateQ2Tubes(){
 const raw=[1,2,3].map(i=>form.elements['Q2_positive'+i].value);
 const valid=raw.every(x=>x!==''&&Number.isInteger(Number(x))&&Number(x)>=0&&Number(x)<=5);
 const out=form.querySelector('#q2-tube-combination');
 const entry=valid?NMP_555.get(raw.map(Number).join('-')):null;
 if(entry){nmpField.value=entry.value;out.textContent='Combinación '+raw.join('-')+' · NMP/100 mL: '+entry.value+' · Tabla 5-5-5 del ERP.';}
 else {nmpField.value='';out.textContent=valid?'Combinación '+raw.join('-')+' no disponible en la tabla incorporada. Requiere validación documental; no se estima el NMP.':'Complete los tres conteos de tubos positivos (0–5).';}
 out.dataset.valid=String(Boolean(entry));return Boolean(entry);
}
q2Tubes.addEventListener('input',()=>{updateQ2Tubes();form.dispatchEvent(new Event('change',{bubbles:true}));});updateQ2Tubes();
const statusSelect=form.elements['Q1_status'];statusSelect.disabled=true;
// V1.0.255: estado de Q1 informativo, nunca seleccionable manualmente.
const statusLabel=statusSelect.closest('label');
const statusBadge=document.createElement('output');statusBadge.className='qc-auto-state';statusBadge.setAttribute('role','status');
statusLabel?.append(statusBadge);statusSelect.hidden=true;
if(statusLabel)statusLabel.firstChild.textContent='Evaluación automática · Q1';

const resourceBox=document.createElement('div');resourceBox.className='qc-resource-check';resourceBox.setAttribute('role','status');
form.querySelector('fieldset.qc-detail').prepend(resourceBox);
let resourceMedia=[],resourceReactions=[],resourceLoaded=false,resourceError='';
const qcSections=[...form.querySelectorAll('fieldset.qc-detail')];
// V1.0.296: el selector único pertenece a la ventana modal (qc-operations-234).
// Las validaciones internas activan ese mismo selector; no se crea una segunda barra.
function activateQc(q){
 const modalTab=panel.querySelector(`[data-qc234="${q}"]`);
 if(modalTab){modalTab.click();return;}
 qcSections.forEach((section,i)=>{section.hidden=['Q1','Q2','Q3'][i]!==q;});
}
activateQc(preferredQc);
for(const q of ['Q1','Q2','Q3']){const c=old?.controls?.[q]||{};form.elements[q+'_status'].value=c.status||'PENDIENTE';if(form.elements[q+'_reference'])form.elements[q+'_reference'].value=c.reference||'';form.elements[q+'_notes'].value=c.notes||'';for(const k of ['medium','phase','matrix','nmp','start35','end35','temp35','start44','end44','temp44','gas','growth','color','fluorescence']){const f=form.elements[q+'_'+k];if(f&&!(q==='Q1'&&k==='phase')&&!(q==='Q2'&&k==='nmp'))f.value=c[k]??'';}}
// V1.0.255: restaurar la fase calculada DESPUÉS de hidratar el formulario.
// La hidratación anterior asignaba '' a Q2_phase y borraba la fase automática.
// Mostrar automáticamente los medios pertinentes sin alterar evaluaciones ya guardadas.
for(const q of ['Q1','Q2','Q3']){
 const field=form.elements[q+'_medium'];
 if(field&&!old?.controls?.[q]?.medium&&mediaHint.label){field.value=mediaHint.label;field.dispatchEvent(new Event('change',{bubbles:true}));}
 const section=field?.closest('fieldset');
 if(section){const badge=document.createElement('div');badge.className='qc279-media-hint';badge.textContent=`Medios identificados en ${row.date}: ${mediaHint.count} de 2 · ${mediaHint.label||'Sin medio identificable'} · ${mediaHint.parameters.join(' + ')||'Sin parámetros'}`;section.querySelector('.qc-help')?.after(badge);}
}
const q2EffectivePhase=old?.controls?.Q2?.phase||q2AutoPhase||'';
if(q2EffectivePhase){q2PhaseField.value=q2EffectivePhase;q2PhaseField.disabled=true;}
else {q2PhaseField.disabled=false;}
const q2Section=q2PhaseField.closest('fieldset');
const q2Legend=q2Section?.querySelector('legend');
const q2PhaseBanner=document.createElement('div');
q2PhaseBanner.className='qc-resource-check';
q2PhaseBanner.setAttribute('role','status');
function renderQ2Phase(){
 const current=q2PhaseField.value;
 const phaseLabel=current==='POSITIVO'?'POSITIVA':current==='NEGATIVO'?'NEGATIVA':'SIN DEFINIR';
 if(q2Legend)q2Legend.textContent='Q2 · Muestra fortificada — FASE '+phaseLabel;
 q2PhaseBanner.innerHTML='<strong>Q2 · Fase '+phaseLabel+'</strong><p>'+(current?'Fase del ciclo programado; no representa el resultado analítico ni la conformidad.':'Sin referencia histórica válida: seleccione la fase inicial según el programa aprobado.')+'</p>';
 q2PhaseBanner.style.borderLeftColor=current==='NEGATIVO'?'#2563eb':'#168568';
}
q2Section?.prepend(q2PhaseBanner);
q2PhaseField.addEventListener('change',renderQ2Phase);
renderQ2Phase();
updateQ2Tubes();// V1.0.255: planificación de incubación Q1; no sustituye el registro de tiempos reales.
// V1.0.255: temperaturas sugeridas; editables para registrar mediciones reales.
for(const q of ['Q1','Q2','Q3']){for(const [key,defaultValue] of [['temp35','35'],['temp44','44.5']]){const input=form.elements[q+'_'+key];if(input && (input.value===''||input.value==null))input.value=defaultValue;}}
// V1.0.255: Q2/Q3 reciben la misma planificación horaria inicial que Q1.
// Son horarios previstos, no evidencia de incubación efectivamente realizada.
for(const q of ['Q2','Q3']){
 const start=form.elements[q+'_start35'];
 const dateInput=form.elements[q+'_date'];
 const end35=form.elements[q+'_end35'];
 const start44=form.elements[q+'_start44'];
 const end44=form.elements[q+'_end44'];
 const z=n=>String(n).padStart(2,'0');
 const stamp=d=>`${d.getFullYear()}-${z(d.getMonth()+1)}-${z(d.getDate())}T${z(d.getHours())}:${z(d.getMinutes())}`;
 const plus=(value,h)=>{const d=new Date(value);return Number.isNaN(d.getTime())?'':stamp(new Date(d.getTime()+h*3600000));};
 const refresh=()=>{end35.value=plus(start.value,3);start44.value=end35.value;end44.value=plus(start.value,24);};
 const syncDate=()=>{if(!dateInput.value)return;const time=start.value.slice(11)||stamp(new Date()).slice(11);start.value=dateInput.value+'T'+time;refresh();};
 start.addEventListener('change',refresh);
 dateInput.addEventListener('change',syncDate);
 if(!start.value)syncDate();else refresh();
 for(const field of [end35,start44,end44]){field.readOnly=true;field.title='Horario previsto automático; confirmar tiempos reales según procedimiento.';}
 const note=document.createElement('p');note.className='qc-help';note.textContent='Horario previsto: 3 h a 35 °C + 21 h a 44,5 °C (24 h). Aplicar solo las etapas exigidas por el procedimiento del medio; registrar y verificar los tiempos reales.';
 start.closest('label')?.before(note);
 const medium=form.elements[q+'_medium'];
 const visibility=()=>{const lmx=medium.value==='Fluorocult LMX';for(const field of [start44,end44,form.elements[q+'_temp44']]){const label=field.closest('label');if(label)label.hidden=lmx;} };
 medium.addEventListener('change',visibility);visibility();
}
const q1TimeKeys=['start35','end35','start44','end44'];
const q1Fields=Object.fromEntries(q1TimeKeys.map(k=>[k,form.elements['Q1_'+k]]));
const localStamp=d=>{const z=n=>String(n).padStart(2,'0');return `${d.getFullYear()}-${z(d.getMonth()+1)}-${z(d.getDate())}T${z(d.getHours())}:${z(d.getMinutes())}`;};
const addHours=(value,h)=>{const d=new Date(value);return Number.isNaN(d.getTime())?'':localStamp(new Date(d.getTime()+h*3600000));};
let q1StartEdited=Boolean(old?.controls?.Q1?.start35);
function updateQ1Schedule(){
 const start=q1Fields.start35.value;
 q1Fields.end35.value=start?addHours(start,3):'';
 q1Fields.start44.value=q1Fields.end35.value;
 q1Fields.end44.value=start?addHours(start,24):'';
 for(const k of ['end35','start44','end44']){q1Fields[k].readOnly=true;q1Fields[k].title='Horario previsto calculado automáticamente; no acredita la incubación real.';}
}
function syncQ1StartDate(){
 const day=form.elements.Q1_date.value;
 if(!day)return;
 const prior=q1Fields.start35.value;
 const time=prior?.slice(11)||localStamp(new Date()).slice(11);
 if(!q1StartEdited||!prior||prior.slice(0,10)!==day){q1Fields.start35.value=day+'T'+time;updateQ1Schedule();}
}
q1Fields.start35.addEventListener('input',()=>{q1StartEdited=true;updateQ1Schedule();});
form.elements.Q1_date.addEventListener('change',syncQ1StartDate);
if(!q1Fields.start35.value)syncQ1StartDate();
else updateQ1Schedule();
const q1ScheduleInfo=document.createElement('p');q1ScheduleInfo.className='qc-help';
q1ScheduleInfo.textContent='Horarios previstos: 3 h a 35 °C + 21 h a 44,5 °C (24 h totales). El inicio puede modificarse; las horas calculadas no acreditan los tiempos reales. Verificar el procedimiento aprobado.';
q1Fields.start35.closest('label')?.before(q1ScheduleInfo);
const updateMediumVisibility=()=>{
 const medium=form.elements.Q1_medium.value;
 for(const key of ['gas','growth','color','fluorescence']){
  const label=form.elements['Q1_'+key]?.closest('label');if(label)label.hidden=(key==='gas'||key==='growth')?medium==='Fluorocult LMX':medium==='A-1 Medium';
 }
 for(const key of ['color','fluorescence']){const label=form.elements['Q1_LMX_'+key]?.closest('label');if(label)label.hidden=true;}
 for(const key of ['start44','end44','temp44']){const label=form.elements['Q1_'+key]?.closest('label');if(label)label.hidden=medium==='Fluorocult LMX';}
};
const updateResources=()=>{updateMediumVisibility();
 const date=form.elements.Q1_date.value,medium=form.elements.Q1_medium.value;
 const resources=resourceLoaded?qcResources(resourceMedia,resourceReactions,date,medium,phase):[];
 const result=resourceLoaded?qcVerdict(form,resources):{status:'PENDIENTE',reason:resourceError||'Consultando recursos en Firebase…'};
 statusSelect.value=result.status;statusBadge.textContent=result.status+' · '+result.reason;statusBadge.dataset.state=result.status;
 resourceBox.innerHTML=`<strong>Q1 · Fase automática: ${esc(phase)}</strong><p>${esc(result.status)} · ${esc(result.reason)}</p>${resources.map(r=>`<p>${esc(r.name)} · ATCC ${esc(r.atcc)} · Lotes aptos: ${r.lots.length} · Reactivaciones APTAS: ${r.valid.length}${r.lots.length?` · ${esc(r.lots.map(p=>p.code||p.id).join(', '))}`:''}${r.valid.length?` · ${esc(r.valid.map(x=>x.code||x.id).join(', '))}`:''}</p>`).join('')}`;
 return result;
};
Promise.all([getDocs(collection(db,'microMediaPreparations')),getDocs(collection(db,'microStrainReactivations'))]).then(([m,r])=>{resourceMedia=m.docs.map(d=>({id:d.id,...d.data()}));resourceReactions=r.docs.map(d=>({id:d.id,...d.data()}));resourceLoaded=true;updateConclusions();}).catch(e=>{resourceError='No se pudo verificar Firebase: '+e.message;updateConclusions();});
// V1.0.255: Q2/Q3 comparten presentación y evaluación conservadora con Q1.
const autoPanels={};
for(const q of ['Q2','Q3']){
 const state=form.elements[q+'_status'];state.disabled=true;
 const label=state.closest('label');if(label){label.firstChild.textContent='Evaluación automática · '+q;state.hidden=true;const badge=document.createElement('output');badge.className='qc-auto-state';badge.setAttribute('role','status');label.append(badge);autoPanels[q]=badge;}
 if(q==='Q3'){
  const confirmation=document.createElement('label');confirmation.className='qc-incubation-confirm';confirmation.innerHTML='<span>Incubación real completada y verificada</span><select name="Q3_incubationConfirmed"><option value="">Pendiente de confirmación</option><option value="SI">Sí · completada conforme a los tiempos reales</option><option value="NO">No · incubación no completada o desviada</option></select><small>Los horarios automáticos son previstos; confirme solo después de completar la incubación.</small>';
  qcSections[2]?.append(confirmation);
  confirmation.querySelector('select').value=old?.controls?.Q3?.incubationConfirmed||'';
 }
 if(q==='Q2'){const confirmation=document.createElement('label');confirmation.className='qc-incubation-confirm';confirmation.innerHTML='<span>Incubación Q2 realizada</span><select name="Q2_incubationConfirmed"><option value="">Sin confirmar · guardar en proceso</option><option value="SI">Sí · tiempos reales comprobados</option><option value="NO">No · existe desviación</option></select><small>Puede guardar aunque esté pendiente. Los horarios calculados son previstos y no acreditan por sí solos la incubación.</small>';qcSections[1]?.append(confirmation);confirmation.querySelector('select').value=old?.controls?.Q2?.incubationConfirmed||'';const result=document.createElement('section');result.className='qc-q2-summary';result.dataset.q2Analytical='';result.setAttribute('role','status');qcSections[1]?.prepend(result);}
 const info=document.createElement('div');info.className='qc-resource-check';info.setAttribute('role','status');info.dataset.autoResources=q;
 qcSections[['Q1','Q2','Q3'].indexOf(q)]?.prepend(info);
}
// V1.0.255: Q3 registra cada blanco por separado, sin crear módulos nuevos.
const q3Shared=form.elements.Q3_gas?.closest('label');
const q3Choices=document.createElement('div');
q3Choices.className='qc-q3-individual';
q3Choices.innerHTML=['A1','LMX'].map((key)=>`<label data-q3-medium="${key}">${key==='A1'?'A-1 Medium':'Fluorocult LMX'} · Crecimiento observado<select name="Q3_growth_${key}"><option value="">Sin registrar</option><option value="NO">No · blanco estéril</option><option value="SI">Sí · crecimiento detectado</option></select></label>`).join('');
q3Shared?.after(q3Choices);
for(const key of ['A1','LMX']){const prior=old?.controls?.Q3?.mediumResults?.[key];form.elements['Q3_growth_'+key].value=prior?.gas||'';}
function syncQ3Fields(){
 const medium=form.elements.Q3_medium.value;
 const both=medium==='Ambos medios';
 if(q3Shared)q3Shared.hidden=both;
 for(const key of ['A1','LMX']){
  const label=q3Choices.querySelector(`[data-q3-medium="${key}"]`);
  label.hidden=!both;
 }
}
syncQ3Fields();
function evaluateSecondary(q){
 const v=k=>form.elements[q+'_'+k]?.value||'';
 const medium=v('medium'),day=v('date');
 let status='PENDIENTE',reason='Complete los datos del control.';
 const resources=resourceLoaded&&day&&medium?qcResources(resourceMedia,resourceReactions,day,medium,'POSITIVO'):[];
 const mediaOk=resources.length>0&&resources.every(r=>r.lots.length>0);
 const strainsOk=q==='Q3'||(resources.length>0&&resources.every(r=>r.valid.length>0));
 const selected=Boolean(medium&&day);
 const t35=Number(v('temp35'));
 const isA1=medium==='A-1 Medium'||medium==='Ambos medios';
 const t44=Number(v('temp44'));
 const timeOk=Boolean(v('start35')&&v('end35')&&new Date(v('end35'))>new Date(v('start35'))&&(!isA1||(v('start44')&&v('end44')&&new Date(v('end44'))>new Date(v('start44')))));
 const tempOk=Number.isFinite(t35)&&t35>=34.5&&t35<=35.5&&(!isA1||(Number.isFinite(t44)&&t44>=44&&t44<=45));
 if(v('status')==='NO_APLICA'){status=v('notes')?'NO_APLICA':'PENDIENTE';reason=status==='NO_APLICA'?'No aplica, con justificación.':'Justifique la no aplicabilidad.';}
 else if(!selected)reason='Seleccione fecha y medio.';
 else if(!resourceLoaded)reason=resourceError||'Verificando lotes en Firebase…';
 else if(!mediaOk)reason='No existe lote liberado y vigente para el medio y la fecha seleccionados.';
 else if(!strainsOk)reason='No existe reactivación APTA vigente de la cepa positiva.';
 else if(!timeOk)reason='Faltan horarios de incubación válidos; los horarios previstos no acreditan ejecución.';
 else if(!tempOk){status='NO_CONFORME';reason='Temperatura fuera del intervalo configurado.';}
 else if(q==='Q3'){
  if((medium==='Ambos medios' ? ['A1','LMX'].some(k=>v('growth_'+k)==='SI') : v('gas')==='SI')){status='NO_CONFORME';reason='Se observó crecimiento en al menos un blanco de esterilidad.';}
  else if((medium==='Ambos medios' ? ['A1','LMX'].every(k=>v('growth_'+k)==='NO') : v('gas')==='NO')){if(v('incubationConfirmed')==='SI'){status='CONFORME';reason='Sin crecimiento, lote vigente e incubación real confirmada.';}else if(v('incubationConfirmed')==='NO'){status='NO_CONFORME';reason='Incubación real no completada o desviada.';}else {status='PENDIENTE';reason='Sin crecimiento observado. Falta confirmar la incubación real.';}}
  else reason='Registre si se observó crecimiento.';
 }else{
  if(!v('matrix')||!updateQ2Tubes())reason='Registre matriz y combinación de tubos presente en la tabla NMP 5-5-5.';
  else if(!v('phase')||!v('gas')||!v('growth'))reason='Registre fase y observaciones.';
  else if(v('gas')!==(v('phase')==='POSITIVO'?'SI':'NO')||v('growth')!==(v('phase')==='POSITIVO'?'SI':'NO')){status='NO_CONFORME';reason='Observaciones incompatibles con la fase seleccionada.';}
  else {const rawNmp=v('nmp');const censored=rawNmp.startsWith('<')||rawNmp.startsWith('>');const n=Number(rawNmp.replace(/^[<>]/,''));const positive=v('phase')==='POSITIVO';if(!Number.isFinite(n)||n<0)reason='NMP inválido.';else if((positive&&!censored&&n>=1.8&&n<=20)||(!positive&&rawNmp.startsWith('<')&&n<=1.8)){const finalTime=new Date(isA1?v('end44'):v('end35'));if(v('incubationConfirmed')==='NO'){status='NO_CONFORME';reason='Incubación con desviación declarada.';}else if(finalTime.getTime()<=Date.now()&&v('incubationConfirmed')==='SI'){status='CONFORME';reason='NMP dentro del criterio configurado, combinación respaldada por tabla 5-5-5, recursos vigentes y horarios registrados finalizados.';}else{status='PENDIENTE';reason='NMP dentro del criterio y recursos aptos. Puede guardar ahora como pendiente; para liberar confirme la incubación real completada.';}}else {status='NO_CONFORME';reason='NMP fuera del límite interno '+(positive?'1,8–20':'<1,8')+' NMP/100 mL.';}}
 }
 form.elements[q+'_status'].value=status;
 // V1.0.255: indicadores independientes; no se altera la lógica de liberación.
 if(q==='Q2'){
  const raw=v('nmp').trim(),phase=v('phase');
  const match=/^([<>])?\s*(\d+(?:[.,]\d+)?)$/.exec(raw);
  const n=match?Number(match[2].replace(',','.')):NaN;
  const tubesValid=Boolean(v('matrix')&&v('positive1')!==''&&v('positive2')!==''&&v('positive3')!==''&&match);
  let analytical='PENDIENTE',analyticalText='Ingrese la matriz, fase y una combinación válida de tubos.';
  if(tubesValid&&phase&&Number.isFinite(n)&&n>=0){
   const pass=phase==='POSITIVO'?(!match[1]&&n>=1.8&&n<=20):(match[1]==='<'&&n<=1.8);
   analytical=pass?'CONFORME':'NO_CONFORME';
   analyticalText='Combinación '+[1,2,3].map(i=>v('positive'+i)).join('-')+' · '+raw+' NMP/100 mL · criterio '+(phase==='POSITIVO'?'1,8–20':'<1,8')+' NMP/100 mL.';
  }
  const resourceStatus=!resourceLoaded?'PENDIENTE':mediaOk&&strainsOk?'APTOS':'PENDIENTE';
  const resourceText=!resourceLoaded?(resourceError||'Consultando recursos…'):'Medio vigente: '+(mediaOk?'Sí':'No')+' · Reactivación vigente: '+(strainsOk?'Sí':'No');
  const target=panel.querySelector('[data-q2-analytical]');
  if(target){
   const tile=(title,value,description,state)=>'<div class="qc-q2-tile" data-state="'+esc(state)+'"><strong>'+esc(title)+'</strong><b>'+esc(value.replaceAll('_',' '))+'</b><small>'+esc(description)+'</small></div>';
   target.innerHTML=tile('1 · RESULTADO NMP',analytical,analyticalText,analytical)+tile('2 · RECURSOS',resourceStatus,resourceText,resourceStatus)+tile('3 · ESTADO DEL CONTROL',status,reason,status);
  }
 }
 if(autoPanels[q]){autoPanels[q].textContent=q==='Q2'?status.replaceAll('_',' '):status+' · '+reason;autoPanels[q].dataset.state=status;}
 const box=panel.querySelector('[data-auto-resources="'+q+'"]');if(box&&q!=='Q2')box.innerHTML='<strong>'+q+' · Evaluación automática: '+esc(status)+'</strong><p>'+esc(reason)+'</p><p>'+esc(medium||'Sin medio')+' · Lotes vigentes: '+(mediaOk?'SÍ':'NO')+(q==='Q2'?' · Reactivación positiva vigente: '+(strainsOk?'SÍ':'NO'):' · Blanco sin cepa')+'</p>';
 return {status,reason};
}
const updateConclusions=()=>{syncQ3Fields();updateResources();for(const q of ['Q2','Q3'])evaluateSecondary(q);for(const q of ['Q1','Q2','Q3']){const f=k=>form.elements[q+'_'+k]?.value||'',out=panel.querySelector(`[data-conclusion="${q}"]`);let verdict='PENDIENTE';if(f('status')==='NO_APLICA')verdict=f('notes')?'NO APLICA · justificado':'PENDIENTE · justificar';else if(f('medium')&&f('gas')&&(q==='Q3'||f('growth'))){if(q==='Q3')verdict=f('gas')==='NO'?'SIN CRECIMIENTO · verificar lote y tiempos':'CRECIMIENTO DETECTADO · NO CONFORME';else if(f('phase')){const positive=f('phase')==='POSITIVO';verdict=(f('gas')===(positive?'SI':'NO')&&f('growth')===(positive?'SI':'NO'))?'OBSERVACIONES COMPATIBLES':'REVISAR · resultados discordantes';}}out.textContent=q==='Q1'?'Evaluación preliminar: '+verdict+' · verificar método, incubación y lotes antes de liberar.':q==='Q2'?'':(autoPanels[q]?.textContent||'Evaluación pendiente');if(q==='Q2')out.hidden=true;}};form.addEventListener('change',updateConclusions);form.addEventListener('input',updateConclusions);updateConclusions();panel.querySelector('#daily-cancel').onclick=()=>panel.innerHTML='';form.onsubmit=async event=>{event.preventDefault();const msg=panel.querySelector('#daily-message');const controls={};for(const q of ['Q1','Q2','Q3']){const status=(q==='Q1'?updateResources().status:evaluateSecondary(q).status),reference=form.elements[q+'_reference']?.value.trim()||'',notes=form.elements[q+'_notes'].value.trim(),date=form.elements[q+'_date'].value;if(!date||(status==='NO_APLICA'&&!notes)){activateQc(q);msg.textContent=q+': complete fecha y, cuando corresponda, la justificación o referencia.';return;}const extra={};for(const k of ['medium','phase','matrix','nmp','start35','end35','temp35','start44','end44','temp44','gas','growth','color','fluorescence']){const input=form.elements[q+'_'+k];if(input)extra[k]=input.value;}if(q==='Q2'){extra.incubationConfirmed=form.elements.Q2_incubationConfirmed?.value||'';for(let i=1;i<=3;i++){extra['volume'+i]=[10,1,0.1][i-1];extra['total'+i]=5;extra['positive'+i]=form.elements['Q2_positive'+i].value;}extra.nmpTable='NMP_555';}if(q==='Q3')extra.incubationConfirmed=form.elements.Q3_incubationConfirmed?.value||'';if(['CONFORME','NO_CONFORME'].includes(status)&&!extra.medium){activateQc(q);msg.textContent=q+': seleccione el medio realmente controlado.';return;}if(status==='CONFORME'&&q==='Q3'&&(extra.medium==='Ambos medios'?['A1','LMX'].some(k=>form.elements['Q3_growth_'+k].value!=='NO'):extra.gas!=='NO')){activateQc('Q3');msg.textContent='Q3: no puede declararse conforme si existe crecimiento o falta la observación.';return;}if(status==='CONFORME'&&q!=='Q3'&&(!extra.phase||(extra.medium!=='Fluorocult LMX'&&(!extra.gas||!extra.growth))||(extra.medium==='Fluorocult LMX'&&(!extra.color||!extra.fluorescence)))){activateQc(q);msg.textContent=q+': registre fase, gas y crecimiento antes de declarar conformidad.';return;}if(q==='Q1'){extra.phase=phase;extra.resourceVerification=resourceLoaded?'VERIFICADO':'NO_VERIFICADO';if(!resourceLoaded&&status!=='PENDIENTE'){activateQc(q);msg.textContent='Q1: no se puede cerrar sin verificar recursos en Firebase.';return;}}const mediumResults={};
const selected=extra.medium;
const applicable=selected==='Ambos medios'?['A1','LMX']:selected==='A-1 Medium'?['A1']:selected==='Fluorocult LMX'?['LMX']:[];
for(const key of applicable){
 const result={status,gas:'',growth:'',color:'',fluorescence:'',notes};
 for(const field of ['gas','growth','color','fluorescence']){
  result[field]=form.elements[q+'_'+field]?.value||'';
 }
 const positive=extra.phase==='POSITIVO';
 if(q==='Q3'){result.gas=selected==='Ambos medios'?form.elements['Q3_growth_'+key].value:extra.gas;result.status=result.gas===''?'PENDIENTE':result.gas==='NO'?'CONFORME':'NO_CONFORME';}
 else {const required=key==='A1'?['gas','growth']:['color','fluorescence'];result.status=required.some(f=>!result[f])?'PENDIENTE':required.every(f=>result[f]===(positive?'SI':'NO'))?'CONFORME':'NO_CONFORME';}
 mediumResults[key]=result;
}
if(selected==='Ambos medios'&&status==='CONFORME'&&Object.values(mediumResults).some(v=>v.status!=='CONFORME')){
 activateQc(q);msg.textContent=q+': complete y verifique las observaciones de ambos medios en los campos originales.';return;
}
if(q==='Q1'){
 const previous=old?.controls?.Q1;
 if(['CONFORME','NO_CONFORME'].includes(previous?.status)){controls[q]=previous;continue;}
 if(extra.medium||['CONFORME','NO_CONFORME'].includes(status)){const last=plannerLast('Q1');const target=last?plannerNextQ1(last.date):row.date;const candidate=q1ExecutedCandidate(target,plannerDay(),last?.date||'');if(!q1Allowed(date)||date!==row.date||candidate?.id!==row.id){if(preferredQc!=='Q1'){controls[q]=previous||{status:'PENDIENTE',date:row.date,notes:'',mediumResults:{}};continue;}activateQc(q);msg.textContent='Q1: seleccione la siguiente jornada elegible, martes a jueves, respetando 48 horas.';return;}}
}
if(q==='Q2'){
 const previous=old?.controls?.Q2;const plan=q2Schedule(plannerDay());
 if(['CONFORME','NO_CONFORME'].includes(previous?.status)){controls[q]=previous;continue;}
 const active=!!(extra.medium||extra.matrix||extra.start35||extra.positive1||extra.positive2||extra.positive3||['CONFORME','NO_CONFORME'].includes(status));
 if(active){const candidate=q2Candidate(plan,plannerDay());if(!q2Allowed(date)||date!==row.date||candidate?.id!==row.id){if(preferredQc!=='Q2'){controls[q]=previous||{status:'PENDIENTE',date:row.date,notes:'',mediumResults:{}};continue;}activateQc(q);msg.textContent='Q2: solo se permite la jornada elegible del ciclo (martes a jueves).';return;}if(date>plan.windowEnd&&!notes){activateQc(q);msg.textContent='Q2: justifique la ejecución diferida.';return;}extra.cycleTarget=plan.target;}
 }
 controls[q]={status,date,reference,notes,...extra,mediumResults};}
// V1.0.255: Q1 compartido cuando se documentan ambos medios; Q2 requiere
// NMP propio por ensayo y no debe heredarse de otra jornada.
const sharedControls=['Q1','Q3'].filter(q=>controls[q].medium==='Ambos medios'&&
 ['CONFORME','NO_CONFORME'].includes(controls[q].status)&&
 ['A1','LMX'].every(k=>['CONFORME','NO_CONFORME'].includes(controls[q].mediumResults?.[k]?.status)));
const sharedRows=sharedControls.length?dailyRows().filter(r=>r.id!==row.id&&r.date===row.date&&r.executedCodes.size>0&&
 ((r.parameter==='Coliformes fecales'&&row.parameter==='Coliformes totales')||
  (r.parameter==='Coliformes totales'&&row.parameter==='Coliformes fecales'))):[];
try{await runTransaction(db,async tx=>{
 const targets=[row,...sharedRows];
 // Firestore exige que todas las lecturas de una transacción precedan a las escrituras.
 const snapshots=[];
 for(const target of targets){const ref=doc(db,'microDailyQuality',target.id);snapshots.push({target,ref,snap:await tx.get(ref)});}
 for(const {target,ref,snap} of snapshots){
  const previous=snap.exists()?snap.data():null;
  const targetControls=target.id===row.id?controls:Object.fromEntries(['Q1','Q2','Q3'].map(q=>{
   const old=previous?.controls?.[q]||{status:'PENDIENTE',date:target.date,notes:'',mediumResults:{}};
   const canShare=sharedControls.includes(q)&&!['CONFORME','NO_CONFORME'].includes(old.status);
   return [q,canShare?{...controls[q],sharedFrom:row.id}:old];
  }));
  if(target.id!==row.id&&!sharedControls.some(q=>!['CONFORME','NO_CONFORME'].includes(previous?.controls?.[q]?.status)))continue;
  const payload={date:target.date,parameter:target.parameter,controls:targetControls,
   sampleCodes:[...new Set([...(previous?.sampleCodes||[]),...target.executedCodes])],
   status:Object.values(targetControls).some(x=>x.status==='NO_CONFORME')?'NO_CONFORME':Object.values(targetControls).every(x=>['CONFORME','NO_APLICA'].includes(x.status))?'CONFORME':'PENDIENTE',
   updatedBy:user.uid,updatedAt:serverTimestamp(),createdBy:previous?.createdBy||user.uid,
   createdAt:previous?.createdAt||serverTimestamp(),
   history:[...(previous?.history||[]).slice(-49),{controls:targetControls,uid:user.uid,at:new Date().toISOString()}]};
  tx.set(ref,payload,{merge:true});
 }
});msg.textContent='✓ Registro guardado en Firebase. Q3: '+controls.Q3.status.replaceAll('_',' ')+
 (sharedRows.length?' · Q1/Q3 compartidos con '+sharedRows.map(r=>r.parameter).join(', ')+'.':'')+
 ' Los controles pendientes pueden completarse después.';setTimeout(()=>{if(panel.isConnected)panel.querySelector('#daily-cancel')?.click();},650);}catch(err){msg.textContent='No se pudo guardar: '+err.message;}};openQcOperation(panel,form,row,preferredQc);}));
 const assignment=el.querySelector('#sample-assignment');
 let officialRecord=null, scopeConfirmed=false, scopeEditing=false;
 const scopeBox=assignment.querySelector('[data-official-parameters]'), reason=assignment.elements.parameterReason;
 const confirm=assignment.querySelector('[data-official-confirm]'), correct=assignment.querySelector('[data-official-correct]');
 const cancelScope=assignment.querySelector('[data-official-cancel-scope]');let scopeSnapshot=null;
 const chosen=()=>[...scopeBox.querySelectorAll('input:checked')].map(x=>x.value);
 const sameScope=(a,b)=>JSON.stringify([...a].sort())===JSON.stringify([...b].sort());
 const changed=()=>!!officialRecord&&!sameScope(chosen(),officialRecord.parameters||[]);
 const updateOfficial=()=>{
  const f=assignment.elements, validScope=!!officialRecord&&chosen().length>0&&scopeConfirmed&&(!changed()||!!reason.value.trim());
  const dateOk=!!f.plannedDate.value&&(!officialRecord?.receivedDate||f.plannedDate.value>=officialRecord.receivedDate);
  const steps=[!!officialRecord,validScope,!!f.company.value.trim(),dateOk&&!!f.plannedTime.value&&['LP','NS'].includes(f.analyst.value)];
  assignment.querySelectorAll('[data-assignment-step]').forEach((n,i)=>n.classList.toggle('is-complete',steps[i]));
  confirm.disabled=!editable||!officialRecord||!chosen().length||(changed()&&!reason.value.trim());
  correct.disabled=!editable||!officialRecord||!!editingOfficial;
  assignment.querySelector('#official-submit').disabled=!editable||!steps.every(Boolean)||assignment.dataset.saving==='1';
  assignment.querySelector('[data-official-status]').textContent=!officialRecord?'Seleccione una muestra':!validScope?'Revise y confirme los parámetros':!dateOk?'La fecha prevista no puede preceder a la recepción':steps.every(Boolean)?'Listo para confirmar':'Complete los datos de asignación';
  confirm.hidden=scopeConfirmed||!officialRecord;
  confirm.textContent=scopeEditing?'Confirmar corrección':'✓ Confirmar parámetros';
  correct.hidden=scopeEditing||!officialRecord||!!editingOfficial;
  correct.textContent=scopeConfirmed?'Modificar':'Corregir parámetros';
  cancelScope.hidden=!scopeEditing;
  scopeBox.hidden=scopeConfirmed||!officialRecord;
  assignment.querySelector('[data-official-reason]').hidden=!scopeEditing||!changed();
  assignment.querySelector('[data-scope-summary]').textContent=!officialRecord?'Seleccione una muestra para revisar su alcance':scopeConfirmed?'✓ Alcance verificado · '+chosen().join(' · '):scopeEditing?'Seleccione los parámetros definitivos':chosen().length+' de '+parameters.length+' solicitados · Pendiente de verificación';
  scopeBox.querySelectorAll('label').forEach(n=>{const input=n.querySelector('input');n.querySelector('small').textContent=input.checked?'Solicitado':'No solicitado';});
 };
 const loadOfficial=(r)=>{officialRecord=r||null;scopeConfirmed=!!editingOfficial;scopeEditing=false;reason.value='';assignment.querySelector('[data-official-reason]').hidden=true;
  assignment.querySelector('[data-official-preview]').innerHTML=r?`<strong>Muestra ${esc(r.code)}</strong><span>${esc(r.type||'—')} · Recepción ${esc(r.receivedDate?qcDisplayDate(r.receivedDate):'—')} ${esc(r.receivedTime||'')}</span><span>Toma ${esc(r.sampleTime||'—')} · ${esc(r.sampledBy||'—')} · Recibido por ${esc(r.receivedBy||'—')} · ${esc(r.storage||'—')}</span>`:'Seleccione una muestra para consultar su recepción.';
  scopeBox.innerHTML=parameters.map(p=>`<label class="assignment-param"><input type="checkbox" value="${esc(p)}" disabled ${(r?.parameters||[]).includes(p)?'checked':''}><span><strong>${esc(p)}</strong><small></small></span></label>`).join('');scopeSnapshot=null;updateOfficial();};
 const applyPlannedDate=()=>{const r=pending.find(x=>x.code===assignment.elements.id.value);assignment.elements.plannedDate.value=r?.receivedDate||'';assignment.elements.plannedTime.value=r?.receivedTime||'';loadOfficial(r);};
 assignment.elements.id.addEventListener('change',applyPlannedDate);
 assignment.addEventListener('input',()=>{assignment.dataset.dirty='1';updateOfficial();});
 scopeBox.addEventListener('change',()=>{scopeConfirmed=false;updateOfficial();});
 reason.addEventListener('input',()=>{scopeConfirmed=false;updateOfficial();});
 correct.onclick=()=>{scopeSnapshot={values:chosen(),confirmed:scopeConfirmed,reason:reason.value};scopeEditing=true;scopeConfirmed=false;assignment.dataset.dirty='1';scopeBox.querySelectorAll('input').forEach(x=>x.disabled=false);assignment.querySelector('[data-official-reason]').hidden=false;updateOfficial();};
 cancelScope.onclick=()=>{if(!scopeSnapshot)return;scopeBox.querySelectorAll('input').forEach(x=>{x.checked=scopeSnapshot.values.includes(x.value);x.disabled=true;});reason.value=scopeSnapshot.reason;scopeConfirmed=scopeSnapshot.confirmed;scopeEditing=false;scopeSnapshot=null;updateOfficial();};
 confirm.onclick=()=>{if(confirm.disabled)return;scopeConfirmed=true;scopeEditing=false;scopeBox.querySelectorAll('input').forEach(x=>x.disabled=true);assignment.dataset.dirty='1';updateOfficial();};
 applyPlannedDate();
 assignment.querySelector('#official-cancel').onclick=()=>{editingOfficial=null;assignment.reset();assignment.dataset.dirty='0';assignment.elements.id.disabled=false;assignment.querySelector('#official-submit').textContent='Confirmar ingreso y asignar';assignment.querySelector('#official-cancel').hidden=false;applyPlannedDate();};
 // Filtrado local sin consultas por pulsación; el catálogo solo se carga al abrir el módulo.
 const norm=v=>String(v||'').trim().replace(/\s+/g,' ');
 const suggestions=(key,term)=>[...new Set([...(catalog[key]||[]),...records.map(r=>r[key==='companies'?'company':key==='branches'?'branch':'description']).filter(Boolean)])].filter(v=>!term||v.toLocaleLowerCase().includes(term.toLocaleLowerCase())).slice(0,80);
 for(const [name,key,listId] of [['company','companies','micro-companies'],['branch','branches','micro-branches'],['description','descriptions','micro-descriptions']]){
   const input=assignment.elements[name],list=el.querySelector('#'+listId);
   input.addEventListener('input',()=>{list.innerHTML=suggestions(key,input.value).map(v=>`<option value="${esc(v)}"></option>`).join('');});
   list.innerHTML=suggestions(key,'').map(v=>`<option value="${esc(v)}"></option>`).join('');
 }
 bindDuplicates(el);
 attachTablePagination(el);
 bindConsolidated(el);
 bindEasyTime(el.querySelector('#sample-reception'));
 const receptionForm=el.querySelector('#sample-reception');
 if(receptionForm){
  for(const key of ['type','sampledBy','receivedBy','storage']){const control=receptionForm.elements[key];if(control)control.required=true;}
  const parameterInputs=[...receptionForm.querySelectorAll('[name="parameter"]')];
  const validateParameters=()=>{const valid=parameterInputs.some(input=>input.checked);parameterInputs[0]?.setCustomValidity(valid?'':'Seleccione al menos un parámetro.');return valid;};
  parameterInputs.forEach(input=>input.addEventListener('change',validateParameters));
  validateParameters();
  const update=()=>{
   const f=new FormData(receptionForm), code=String(f.get('code')||'').trim().toUpperCase();
   const duplicate=!!code&&!editingCode&&records.some(r=>String(r.code||r.id).toUpperCase()===code);
   const invalidCode=!!code&&code.endsWith('-R');
   receptionForm.elements.code.setCustomValidity(duplicate?'Código ya registrado.':invalidCode?'Código reservado para duplicados.':'');
   const groups=[!!code&&!duplicate&&!invalidCode&&!!f.get('type'),validateParameters(),['receivedDate','sampleTime','sampledBy','receivedTime','receivedBy'].every(k=>!!f.get(k)),!!f.get('storage')];
   receptionForm.querySelectorAll('[data-reception-step]').forEach((n,i)=>n.classList.toggle('is-complete',groups[i]));
   const complete=groups.filter(Boolean).length;
   receptionForm.querySelector('[data-reception-status]').textContent=!editable?'Solo lectura':complete===4?'Formulario completo · listo para guardar':`${complete} de 4 etapas completas`;
   receptionForm.querySelector('[data-reception-warning]').textContent=duplicate?'Código existente en el historial cargado.':invalidCode?'Código reservado para duplicados.':f.get('sampleTime')&&f.get('receivedTime')&&f.get('receivedTime')<f.get('sampleTime')?'Revise las horas: la recepción es anterior a la toma; puede corresponder a otro día.':'La unicidad se confirma al guardar en Firebase.';
   receptionForm.querySelector('[type=submit]').disabled=!editable||complete!==4||receptionForm.dataset.saving==='1';
  };
  receptionForm.addEventListener('input',update);receptionForm.addEventListener('change',update);receptionForm.addEventListener('reset',()=>queueMicrotask(update));receptionForm.elisaUpdate=update;
  if(receptionDraft){for(const key of ['code','type','receivedDate','sampledBy','receivedBy','storage','notes'])if(receptionForm.elements[key])receptionForm.elements[key].value=receptionDraft.get(key)||'';for(const key of ['sampleTime','receivedTime'])setEasyTime(receptionForm,key,receptionDraft.get(key));parameterInputs.forEach(n=>n.checked=receptionDraft.getAll('parameter').includes(n.value));}update();
 }
 el.querySelector('#sample-reception').onsubmit=async e=>{e.preventDefault();if(!editable||e.target.dataset.saving==='1')return;const f=new FormData(e.target),code=String(f.get('code')).trim().toUpperCase();const pars=f.getAll('parameter');if(!e.target.reportValidity())return;for(const key of ['code','type','receivedDate','sampleTime','sampledBy','receivedTime','receivedBy','storage']){if(!String(f.get(key)||'').trim())return feedback(el,'Complete el campo obligatorio: '+key);}if(!f.get('sampleTime')||!f.get('receivedTime'))return feedback(el,'Seleccione hora y minutos de toma y recepción.');if(!pars.length)return feedback(el,'Seleccione al menos un parámetro.');if(!code||code.endsWith('-R'))return feedback(el,'Código inválido o reservado para duplicados.');if(editingCode&&code!==editingCode)return feedback(el,'No se puede cambiar el código de una muestra existente.');const wasEditing=!!editingCode;e.target.dataset.saving="1";e.target.elisaUpdate?.();const saved=await action(el,async()=>{await runTransaction(db,async tx=>{const ref=doc(db,'microSamples',code),snap=await tx.get(ref);if(snap.exists()&&!editingCode)throw Error('El código ya existe.');if(editingCode&&(!snap.exists()||snap.data().status!=='RECEIVED'))throw Error('Solo puede editarse la recepción pendiente.');const payload={code,type:f.get('type'),parameters:pars,receivedDate:f.get('receivedDate'),sampleTime:f.get('sampleTime'),sampledBy:f.get('sampledBy'),receivedTime:f.get('receivedTime'),receivedBy:f.get('receivedBy'),storage:f.get('storage'),notes:f.get('notes'),status:'RECEIVED',parentId:null,createdBy:user.uid,createdAt:serverTimestamp(),updatedAt:serverTimestamp(),history:[{action:'RECEIVED',uid:user.uid,at:new Date().toISOString()}]};if(editingCode){delete payload.createdAt;delete payload.createdBy;payload.history=[...(snap.data().history||[]),{action:'RECEPTION_EDITED',uid:user.uid,at:new Date().toISOString()}];tx.update(ref,payload);}else tx.set(ref,payload);});editingCode=null;},'Recepción confirmada en Firebase.');delete e.target.dataset.saving;if(saved&&!wasEditing)e.target.reset();e.target.elisaUpdate?.();if(saved){document.querySelector('#psi-sample-edit-workspace')?.close();if(!wasEditing)refreshSampleCount(el,user,profile,{immediate:true});}};
 el.querySelector('#sample-assignment').onsubmit=async e=>{e.preventDefault();if(assignment.dataset.saving==='1'||!editable)return;updateOfficial();if(assignment.querySelector('#official-submit').disabled)return;const finalScope=chosen(), originalScope=[...(officialRecord.parameters||[])], correctionReason=reason.value.trim();const f=new FormData(e.target),code=f.get('id');if(!code&&!editingOfficial)return feedback(el,'Seleccione una muestra pendiente.');if(!['LP','NS'].includes(f.get('analyst')))return feedback(el,'Seleccione LP o NS.');const company=norm(f.get('company')),branch=norm(f.get('branch')),description=norm(f.get('description'));if(!company)return feedback(el,'Ingrese la empresa.');assignment.dataset.saving='1';updateOfficial();let confirmedPatch=null;const targetId=editingOfficial||code;const officialSaved=await action(el,async()=>{
   await runTransaction(db,async tx=>{const ref=doc(db,'microSamples',editingOfficial||code),s=await tx.get(ref);if(!s.exists()||(editingOfficial?s.data().status!=='ASSIGNED':s.data().status!=='RECEIVED'))throw Error('La muestra no está disponible para esta operación.');const current=s.data();if(!sameScope(current.parameters||[],originalScope))throw Error('Los parámetros cambiaron en otro equipo. Cancele y vuelva a seleccionar la muestra.');const event={action:editingOfficial?'OFFICIAL_ENTRY_EDITED':'ASSIGNED',uid:user.uid,at:new Date().toISOString()};if(!editingOfficial){event.parametersBefore=originalScope;event.parametersAfter=finalScope;event.parameterReason=correctionReason;event.parametersReviewed=true;}const payload={status:'ASSIGNED',plannedDate:f.get('plannedDate'),plannedTime:f.get('plannedTime'),analyst:f.get('analyst'),company,branch,description,updatedAt:serverTimestamp(),history:[...(current.history||[]),event]};if(!editingOfficial){payload.assignedBy=user.uid;payload.parameters=finalScope;}tx.update(ref,payload);confirmedPatch={...payload,updatedAt:current.updatedAt};});
   if(confirmedPatch)updateLocalSample(targetId,confirmedPatch);
   // El registro principal ya está confirmado: el catálogo auxiliar no bloquea el ingreso.
   try{const values={companies:arrayUnion(),branches:arrayUnion(),descriptions:arrayUnion()};if(company)values.companies=arrayUnion(company);if(branch)values.branches=arrayUnion(branch);if(description)values.descriptions=arrayUnion(description);await setDoc(doc(db,'microCatalogs','officialEntry'),values,{merge:true});for(const [key,value] of [['companies',company],['branches',branch],['descriptions',description]])if(value&&!catalog[key].some(v=>v.toLowerCase()===value.toLowerCase()))catalog[key].push(value);}catch(error){console.warn('Catálogo auxiliar no actualizado (ingreso oficial ya confirmado):',error);}
 },'Ingreso oficial confirmado en Firebase.');assignment.dataset.saving='0';if(officialSaved){assignment.dataset.dirty='0';document.querySelector('#psi-sample-edit-workspace')?.close();assignment.querySelector('#official-cancel').click();if(el.isConnected)display(el,user,profile);}else updateOfficial();};
 bindAnalysisWorklist(el,assigned);
 el.querySelectorAll('[data-action]').forEach(b=>b.onclick=async()=>{const r=records.find(x=>x.id===b.dataset.id);if(!r)return;if(b.dataset.action==='edit-official'){if(!editable||r.status!=='ASSIGNED')return;editingOfficial=r.id;const form=el.querySelector('#sample-assignment');for(const k of ['plannedDate','plannedTime','analyst','company','branch','description'])form.elements[k].value=r[k]||'';form.elements.id.disabled=true;loadOfficial(r);form.querySelector('#official-submit').textContent='Guardar cambios del ingreso';form.querySelector('#official-cancel').hidden=false;openSampleEditWorkspace(el,r,'official');return;}if(b.dataset.action==='official'){const form=el.querySelector('#sample-assignment');form.elements.id.value=r.code;applyPlannedDate();openSampleEditWorkspace(el,r,'official');return;}if(b.dataset.action==='edit'){if(r.status!=='RECEIVED'||!editable)return;editingCode=r.code;const form=el.querySelector('#sample-reception');for(const key of ['code','type','receivedDate','sampleTime','sampledBy','receivedTime','receivedBy','storage','notes'])if(form.elements[key])form.elements[key].value=r[key]||'';form.querySelectorAll('[name=parameter]').forEach(c=>c.checked=(r.parameters||[]).includes(c.value));setEasyTime(form,'sampleTime',r.sampleTime);setEasyTime(form,'receivedTime',r.receivedTime);form.elements.code.readOnly=true;form.querySelector('button[type=submit],button:not([type])').textContent='Guardar corrección de recepción';form.elisaUpdate?.();openSampleEditWorkspace(el,r,'reception');return;}if(b.dataset.action==='trace')return showSampleTrace(r);if(b.dataset.action==='analyze'){analysis(el,r,user,profile,editable);openAnalysisWorkspace(el,r,user,profile);return;}if(b.dataset.action==='duplicate')await action(el,async()=>runTransaction(db,async tx=>{const orig=doc(db,'microSamples',r.id),dup=doc(db,'microSamples',r.code+'-R');const [s,d]=await Promise.all([tx.get(orig),tx.get(dup)]);if(!s.exists()||d.exists()||s.data().status==='RECEIVED')throw Error('Duplicado existente o muestra sin ingreso oficial.');const source=s.data();tx.set(dup,{...source,code:r.code+'-R',parentId:r.id,status:'ASSIGNED',analysis:null,createdBy:user.uid,createdAt:serverTimestamp(),updatedAt:serverTimestamp(),history:[{action:'DUPLICATE_CREATED',uid:user.uid,at:new Date().toISOString()}]});}),'Duplicado creado con expediente independiente.');});
}
function feedback(el,text){message=text;const node=el.querySelector('#sample-feedback');if(node)node.textContent=text;const modal=document.querySelector('#psi-sample-edit-workspace .psi-modal-status');if(modal)modal.textContent=text;}
async function action(el,fn,ok){try{await fn();feedback(el,ok);return true;}catch(err){feedback(el,`No se guardó: ${err.message||err.code}`);return false;}}
// Programación propuesta: fecales 3 h a 35 °C + 21 h a 44,5 °C;
// totales y E. coli 24 h a 35 °C. Los horarios reales siguen siendo editables.
const pad=n=>String(n).padStart(2,'0');
function addHours(date,time,h){if(!date||!time)return {date:'',time:''};const d=new Date(`${date}T${time}:00`);if(Number.isNaN(d.getTime()))return {date:'',time:''};d.setHours(d.getHours()+h);return {date:`${d.getFullYear()}-${pad(d.getMonth()+1)}-${pad(d.getDate())}`,time:`${pad(d.getHours())}:${pad(d.getMinutes())}`};}
// Vista de expediente: el formulario original se traslada temporalmente al diálogo.
// Se preservan sus listeners y su lógica de guardado, sin duplicar operaciones Firebase.
// Diálogo de edición: mueve el formulario real, conservando sus eventos y validaciones.
function openSampleEditWorkspace(el,record,kind){
 const form=el.querySelector(kind==='official'?'#sample-assignment':'#sample-reception');
 if(!form)return;
 document.querySelector('#psi-sample-edit-workspace')?.close();
 const parent=form.parentNode,anchor=document.createComment('PSI: ubicación original del formulario');
 parent.insertBefore(anchor,form);
 const dialog=document.createElement('dialog');dialog.id='psi-sample-edit-workspace';dialog.className='psi-228-dialog psi-229-dialog';
 const header=document.createElement('header');header.className='psi-228-dialog-head';
 const title=document.createElement('div');
 const kicker=document.createElement('small');kicker.textContent='LAB-PSI · EXPEDIENTE DE MUESTRA';
 const heading=document.createElement('h2');heading.textContent=(kind==='official'?'Ingreso oficial':'Edición de recepción')+' · '+(record.code||'');
 const description=document.createElement('p');description.textContent=[record.type,record.company,record.branch].filter(Boolean).join(' · ')||'Complete los campos obligatorios antes de guardar.';
 title.append(kicker,heading,description);
 const badge=document.createElement('span');badge.className='psi-231-sample-badge';badge.textContent=kind==='official'?'ASIGNACIÓN DE ENSAYO':'RECTIFICACIÓN DE RECEPCIÓN';title.append(badge);
 const close=document.createElement('button');close.type='button';close.className='secondary';close.textContent='✕ Cerrar';
 header.append(title,close);
 const body=document.createElement('div');body.className='psi-228-dialog-content psi-229-dialog-content';
 const note=document.createElement('p');note.className='psi-229-note';note.textContent='Los cambios se guardan mediante el procedimiento original del ERP. Cerrar no guarda modificaciones.';
 const section=document.createElement('div');section.className='psi-231-form-heading';section.innerHTML='<span class="psi-231-section-dot" aria-hidden="true"></span><div><strong>Datos del expediente</strong><small>Revise la información y confirme los cambios antes de guardar.</small></div>';
 body.append(note,section,form);const status=document.createElement('p');status.className='psi-modal-status';status.setAttribute('role','status');body.append(status);dialog.append(header,body);
 const restore=()=>{anchor.replaceWith(form);dialog.remove();if(kind==='official')form.querySelector('#official-cancel')?.click();else{form.reset();if(form.elements.code)form.elements.code.readOnly=false;const submit=form.querySelector('button[type=submit],button:not([type])');if(submit)submit.textContent='Registrar recepción';editingCode=null;}if(el.isConnected)display(el,user,profile);};
 close.addEventListener('click',()=>dialog.close());dialog.addEventListener('close',restore,{once:true});
 dialog.addEventListener('click',event=>{if(event.target===dialog)dialog.close()});
 document.body.append(dialog);dialog.showModal();
}
function openAnalysisWorkspace(el,record,user,profile){
 const panel=el.querySelector('#analysis-panel');
 if(!panel||!panel.firstElementChild)return;
 document.querySelector('#psi-analysis-workspace')?.close();
 const dialog=document.createElement('dialog');dialog.id='psi-analysis-workspace';dialog.className='psi-228-dialog';
 const header=document.createElement('header');header.className='psi-228-dialog-head';
 const label=document.createElement('div');label.innerHTML='<small>LAB-PSI · EXPEDIENTE ANALÍTICO</small><h2></h2><p></p>';
 label.querySelector('h2').textContent=record.code||'Muestra';
 label.querySelector('p').textContent=[record.company,record.branch,record.type,record.analyst].filter(Boolean).join(' · ');
 const close=document.createElement('button');close.type='button';close.className='secondary';close.textContent='✕ Cerrar';close.setAttribute('aria-label','Cerrar expediente');
 header.append(label,close);dialog.append(header);
 const content=document.createElement('div');content.className='psi-228-dialog-content';dialog.append(content);
 while(panel.firstChild)content.append(panel.firstChild);
 const form=content.querySelector('form');
 const actions=form.querySelector('.sample-actions'),out=content.querySelector('#analysis-feedback');
 const footer=document.createElement('footer');footer.className='elisa-analysis-footer';footer.append(out,actions);dialog.append(footer);
 for(const b of actions.querySelectorAll('button'))b.setAttribute('form',form.id);
 let dirty=false;form.addEventListener('input',()=>{dirty=true;});form.addEventListener('change',()=>{dirty=true;});
 form.addEventListener('analysis-saved',()=>{dirty=false;});
 const requestClose=()=>{if(form.dataset.saving==='1')return;if(!dirty||confirm('Hay cambios sin guardar. ¿Cerrar el expediente?'))dialog.close();};
 const restore=()=>{panel.replaceChildren();dialog.remove();selected=null;if(el.isConnected)display(el,user,profile);};
 close.onclick=requestClose;dialog.addEventListener('cancel',event=>{event.preventDefault();requestClose();});dialog.addEventListener('close',restore,{once:true});
 document.body.append(dialog);dialog.showModal();
}
function analysis(el,r,user,profile,editable){
 selected=r.id;const box=el.querySelector('#analysis-panel');if(!box)return;
 const a=r.analysis||{},fecal=(r.parameters||[]).includes('Coliformes fecales'),other=(r.parameters||[]).some(p=>p!=='Coliformes fecales');
 const initialDate=a.date||a.fecal35Date||a.other35Date||r.plannedDate||now(),initialTime=a.fecal35Start||a.other35Start||r.plannedTime||'';
 const stage=(key,label,h,temp)=>`<div class="micro-stage" data-stage="${key}"><h3>${esc(label)}</h3><p>${esc(h)} horas a ${esc(temp)} °C · Fechas y horas editables</p><div class="sample-grid">${field(`${key}Date`,'Fecha de inicio','date',`value="${esc(a[`${key}Date`]||initialDate)}"`)}${field(`${key}Start`,'Hora de inicio','time',`value="${esc(a[`${key}Start`]||initialTime)}"`)}${field(`${key}EndDate`,'Fecha de finalización','date',`value="${esc(a[`${key}EndDate`]||'')}"`)}${field(`${key}End`,'Hora de finalización','time',`value="${esc(a[`${key}End`]||'')}"`)}</div><small class="stage-feedback"></small></div>`;
 box.innerHTML=`<div class="sample-analysis"><div class="workflow-heading"><div><span class="workflow-kicker">ETAPA 03 · PROCESAMIENTO ANALÍTICO</span><h2>Registro de análisis · ${esc(r.code)}</h2></div><span class="workflow-badge">${r.status==='FINISHED'?'Finalizado':'En proceso'}</span></div><p>${esc(r.company)} · ${esc(r.branch)} · ${esc(r.description)} · Analista ${esc(r.analyst)} · ${r.parentId?'Duplicado':'Original'}</p><p class="sample-info">${r.status==='FINISHED'?'Análisis finalizado. Registro bloqueado.':'La fecha y hora previstas se proponen como punto de partida y son editables. La fecha REAL guardada al iniciar determina la jornada QC Q1/Q2/Q3; la programación original no se modifica.'}</p><form id="sample-analysis-form" class="sample-grid">${field('date','Fecha REAL de ensayo · base de QC Q1/Q2/Q3','date',`required value="${esc(initialDate)}"`)}${field('temp35','Temperatura registrada 35 °C','number',`step="0.1" value="${esc(a.temp35??35)}"`)}${fecal?stage('fecal35','Coliformes fecales · primera incubación',3,35)+field('temp44','Temperatura registrada 44,5 °C','number',`step="0.1" value="${esc(a.temp44??44.5)}"`)+stage('fecal44','Coliformes fecales · segunda incubación',21,44.5):''}${other?stage('other35','Coliformes totales / E. coli · incubación única',24,35):''}${(r.parameters||[]).map((p,i)=>`<fieldset class="sample-parameters"><legend>${esc(p)} · Tubos positivos</legend><div class="sample-grid">${(['Agua potable','Agua de consumo'].includes(r.type)?[['10 mL (10 tubos)',0,10]]:[['10 mL',0,5],['1 mL',1,5],['0,1 mL',2,5]]).map(([label,j,max])=>field(`p${i}_${j}`,label,'number',`min="0" max="${max}" step="1" value="${esc(a.tubes?.[p]?.[j]??'')}"`)).join('')}${field(`d${i}`,'Factor de dilución','number',`min="0.000001" step="any" value="${esc(a.dilutions?.[p]??1)}"`)}</div><div class="nmp-result" data-nmp="${i}" aria-live="polite">Ingrese tubos positivos para calcular el NMP.</div></fieldset>`).join('')}${field('notes','Observaciones','text',`maxlength="400" value="${esc(a.notes||'')}"`)}<div class="sample-actions"><button type="submit" ${!editable||r.status==='FINISHED'?'disabled':''}>💾 Guardar avance / habilitar QC</button><button type="button" class="secondary" id="analysis-validate">✓ Validar análisis</button><button type="button" class="secondary" id="analysis-finish" ${!editable||r.status==='FINISHED'?'disabled':''}>🔒 Finalizar análisis</button></div></form><p id="analysis-feedback" role="status"></p></div>`;
 const form=box.querySelector('form'),out=box.querySelector('#analysis-feedback');
 const sectionTitle=(text,before)=>{const node=document.createElement('h3');node.className='elisa-analysis-title';node.textContent=text;form.insertBefore(node,before);};
 sectionTitle('01 · Fecha real y condiciones iniciales',form.firstElementChild);
 sectionTitle('02 · Incubaciones',form.querySelector('.micro-stage'));
 const firstResult=form.querySelector('fieldset');if(firstResult)sectionTitle('03 · Resultados y cálculo NMP',firstResult);
 sectionTitle('04 · Observaciones',form.elements.notes.closest('label'));
 const scope=document.createElement('div');scope.className='elisa-analysis-scope';scope.textContent='Alcance confirmado: '+(r.parameters||[]).join(' · ');form.before(scope);
 if(!editable||r.status==='FINISHED')for(const input of form.querySelectorAll('input,select,textarea'))input.disabled=true;

 const stages=[...(fecal?[['fecal35',3],['fecal44',21]]:[]),...(other?[['other35',24]]:[])];
 const calculate=(key,h,force=false)=>{const sd=form.elements[`${key}Date`],st=form.elements[`${key}Start`],ed=form.elements[`${key}EndDate`],et=form.elements[`${key}End`];const value=addHours(sd.value,st.value,h);if(value.date&&(force||!ed.value))ed.value=value.date;if(value.time&&(force||!et.value))et.value=value.time;};
 // El cambio de fecha QC actualiza el inicio propuesto solo cuando no hay un horario histórico independiente.
 const qcDate=form.elements.date,firstKey=fecal?'fecal35':other?'other35':null;
 if(firstKey&&r.status!=='FINISHED'){
   qcDate.addEventListener('change',()=>{
     const previous=qcDate.dataset.previous||initialDate;
     for(const [key] of stages){
       const sd=form.elements[`${key}Date`];
       if(sd.value===previous){sd.value=qcDate.value;sd.dispatchEvent(new Event('change'));}
     }
     qcDate.dataset.previous=qcDate.value;
   });
   const firstDate=form.elements[`${firstKey}Date`];
   firstDate.addEventListener('change',()=>{if(qcDate.value!==firstDate.value){qcDate.value=firstDate.value;qcDate.dataset.previous=firstDate.value;}});
 }
 for(const [key,h] of stages){const sd=form.elements[`${key}Date`],st=form.elements[`${key}Start`];sd.addEventListener('change',()=>calculate(key,h,true));st.addEventListener('change',()=>calculate(key,h,true));calculate(key,h);}
 if(fecal){const sync=()=>{const d=form.elements.fecal35EndDate.value,t=form.elements.fecal35End.value;if(d&&t){form.elements.fecal44Date.value=d;form.elements.fecal44Start.value=t;calculate('fecal44',21,true);}};for(const k of ['fecal35Date','fecal35Start','fecal35EndDate','fecal35End'])form.elements[k].addEventListener('change',sync);if(!a.fecal44Date)sync();}
 const collect=()=>{const f=new FormData(form),tubes={},dilutions={};for(const [i,p] of r.parameters.entries()){tubes[p]=[0,1,2].map(j=>{const v=f.get(`p${i}_${j}`);return v===null||v===''?null:Number(v);});dilutions[p]=Number(f.get(`d${i}`));}const data={date:f.get('date'),temp35:f.get('temp35'),notes:f.get('notes'),tubes,dilutions};if(fecal)data.temp44=f.get('temp44');for(const [key] of stages)for(const suffix of ['Date','Start','EndDate','End'])data[key+suffix]=f.get(key+suffix);return data;};
 const validate=()=>{const d=collect(),issues=[];if(!d.date)issues.push('Fecha real de ensayo');if(firstKey&&d[firstKey+'Date']&&d.date!==d[firstKey+'Date'])issues.push('La fecha real de ensayo debe coincidir con el inicio de la primera incubación.');for(const [key,h] of stages){const sd=d[key+'Date'],st=d[key+'Start'],ed=d[key+'EndDate'],et=d[key+'End'];if(!sd||!st||!ed||!et)issues.push(`Horarios completos de ${key}`);else if(new Date(`${ed}T${et}`)<=new Date(`${sd}T${st}`))issues.push(`Fin posterior al inicio en ${key}`);}for(const p of r.parameters){if(!nmpLookup(r.type,d.tubes[p]))issues.push(`Combinación NMP no disponible o incompleta de ${p}`);if(!(d.dilutions[p]>0))issues.push(`Dilución de ${p}`);}return issues;};
 const updateNmp=()=>{const d=collect();for(const [i,p] of r.parameters.entries()){const target=form.querySelector(`[data-nmp="${i}"]`),entry=nmpLookup(r.type,d.tubes[p]);if(!target)continue;target.textContent=entry?`NMP/100 mL: ${scaledNmp(entry.value,d.dilutions[p])} · IC 95 %: ${scaledNmp(entry.low,d.dilutions[p])} – ${scaledNmp(entry.high,d.dilutions[p])} · ${entry.source==='ESTIMATED'?'Estimación estadística (combinación no tabulada)':'Tabla '+(['Agua potable','Agua de consumo'].includes(r.type)?'10 × 10 mL':'9221:IV · 5-5-5')} (base: ${entry.value})`:'⚠️ Complete los tubos o revise la combinación: no consta en la tabla verificada.';}};
 form.addEventListener('input',updateNmp);form.addEventListener('change',updateNmp);updateNmp();
 form.querySelector('#analysis-finish').onclick=async()=>{
 if(!editable||r.status==='FINISHED'||form.dataset.saving==='1')return;
 const issues=validate();
 if(issues.length){out.textContent='⚠️ No se puede finalizar: '+issues.join(' · ');return;}
 if(!confirm('¿Confirma la fecha REAL de ensayo '+collect().date+' para vincular Q1/Q2/Q3, así como las incubaciones y resultados NMP? El análisis quedará bloqueado.'))return;
 const data=collect();
 data.nmpResults=Object.fromEntries(r.parameters.map(p=>{const entry=nmpLookup(r.type,data.tubes[p]);return [p,{table:['Agua potable','Agua de consumo'].includes(r.type)?'9221B_10x10':'9221B_555',base:entry.value,lower:entry.low,upper:entry.high,source:entry.source||'TABLE',dilution:data.dilutions[p],result:scaledNmp(entry.value,data.dilutions[p])}];}));
 const finishButton=document.getElementById('analysis-finish');
 form.dataset.saving='1';finishButton.disabled=true;
 finishButton.textContent='Guardando en Firebase…';
 out.textContent='Guardando análisis; espere la confirmación del servidor…';
 let committed=false;
 try{
  await runTransaction(db,async tx=>{
   const ref=doc(db,'microSamples',r.id),snap=await tx.get(ref);
   if(!snap.exists()||snap.data().status!=='ASSIGNED')throw Error('La muestra ya no está pendiente.');
   tx.update(ref,{status:'FINISHED',analysis:data,updatedAt:serverTimestamp(),history:[...(snap.data().history||[]),{action:'ANALYSIS_FINISHED',uid:user.uid,at:new Date().toISOString()}]});
  });
  committed=true;
 }catch(err){
  form.dataset.saving='0';finishButton.disabled=false;
  finishButton.textContent='🔒 Finalizar análisis';
  out.textContent=(err.code==='permission-denied'||String(err.message).includes('permission'))?'⛔ Firebase rechazó el cierre (permission-denied). Verifique los permisos de muestras.':'No se pudo finalizar: '+err.message;
  return;
 }
 // Ninguna tarea posterior puede convertir una escritura confirmada en un error de guardado.
 if(committed){
  form.dataset.saving='0';form.dispatchEvent(new Event('analysis-saved'));
  out.textContent='✓ Análisis '+r.code+' finalizado y confirmado en Firebase.';
  try{updateLocalSample(r.id,{status:'FINISHED',analysis:data});}catch(err){console.warn('Actualización local pendiente:',err);}
  // El conteo se vuelve a consultar al servidor; no anticipar números no confirmados.
  message='✓ Análisis '+r.code+' finalizado y confirmado en Firebase.';
  try{document.querySelector('#psi-analysis-workspace[open]')?.close();if(el.isConnected)display(el,user,profile);}catch(err){console.error('Error de presentación posterior al guardado:',err);if(out.isConnected)out.textContent=message;}
  try{refreshSampleCount(el,user,profile);}catch(err){console.warn('Conteo auxiliar pendiente:',err);}
 }
};
 form.querySelector('#analysis-validate').onclick=()=>{const issues=validate();updateNmp();out.textContent=issues.length?'⚠️ Pendiente: '+issues.join(' · '):'✓ Campos completos, combinación NMP disponible y cronología coherente.';};
 form.onsubmit=async e=>{e.preventDefault();if(!editable||r.status==='FINISHED'||form.dataset.saving==='1')return;const data=collect();if(!data.date||data.date>plannerDay()){out.textContent='Confirme una fecha real de análisis no futura.';return;}form.dataset.saving='1';const saveButton=document.querySelector('#psi-analysis-workspace button[type=submit]');if(saveButton)saveButton.disabled=true;try{await runTransaction(db,async tx=>{const ref=doc(db,'microSamples',r.id),s=await tx.get(ref);if(!s.exists()||s.data().status!=='ASSIGNED')throw Error('El registro ya no admite cambios.');tx.update(ref,{analysis:data,updatedAt:serverTimestamp(),history:[...(s.data().history||[]),{action:'ANALYSIS_DRAFT',uid:user.uid,at:new Date().toISOString()}]});});updateLocalSample(r.id,{analysis:data});form.dispatchEvent(new Event('analysis-saved'));out.textContent='✓ Avance confirmado en Firebase. QC habilitado según fecha real y programación; los resultados siguen editables.';}catch(err){out.textContent='Error: '+err.message;}finally{form.dataset.saving='0';if(saveButton)saveButton.disabled=false;}};
 (form.closest('#psi-analysis-workspace')||box).scrollIntoView({behavior:'smooth',block:'nearest'});
}
function subscribeSamples(el,user,profile){
 const token=++sampleListenerToken;
 if(unsub){unsub();unsub=null;}
 if(unsubPending){unsubPending();unsubPending=null;}
 const refresh=()=>{if(token!==sampleListenerToken)return;mergeSampleWindows();resolveMetricsFromCompleteHistory();if(el.isConnected)display(el,user,profile);};
 unsub=onSnapshot(query(collection(db,'microSamples'),orderBy('createdAt','desc'),limit(SAMPLE_PAGE_SIZE)),snapshot=>{
  if(token!==sampleListenerToken)return;
  const previousRecentIds=recentSamples.map(r=>r.id).join("|");
  recentSamples=snapshot.docs.map(d=>({id:d.id,...d.data()}));
  const recentMembershipChanged=previousRecentIds!==recentSamples.map(r=>r.id).join("|");
  const wasRecentReady=recentSnapshotReady;recentSnapshotReady=true;
  // El cursor inicial corresponde a la última muestra de la primera página.
  // No desplazarlo con nuevas muestras mientras se navega el historial.
  if(!historicalCursor&&snapshot.docs.length)historicalCursor=snapshot.docs.at(-1);
  if(snapshot.docs.length<SAMPLE_PAGE_SIZE)historyExhausted=true;
  refresh();
  // La carga inicial se realiza una sola vez y en segundo plano, sin clics ni bucles de renderizado.
  if(!historyAutoStarted){historyAutoStarted=true;queueMicrotask(()=>ensureAnalyticalHistory(el,user,profile));}
  // Las altas de otras computadoras también actualizan el total, sin sondeo continuo.
  if(wasRecentReady&&recentMembershipChanged&&!snapshot.metadata.hasPendingWrites){
   // Mantener último valor confirmado mientras se verifica el conteo remoto.
   // No borrar las cifras durante la actualización: evita parpadeos 748 → … → 748.
   refreshSampleCount(el,user,profile,{immediate:true});
  }
 },err=>{if(token===sampleListenerToken)feedback(el,'Error de consulta: '+err.message);});
 // Los pendientes no deben desaparecer aunque queden fuera de la ventana reciente.
 // Dos consultas por estado; Firestore permite índices de campo único por defecto.
 const pendingByStatus={RECEIVED:[],ASSIGNED:[]};
 const unsubscribers=['RECEIVED','ASSIGNED'].map(status=>onSnapshot(
  query(collection(db,'microSamples'),where('status','==',status)),snapshot=>{
   if(token!==sampleListenerToken)return;
   pendingByStatus[status]=snapshot.docs.map(d=>({id:d.id,...d.data()}));
   pendingReady[status]=true;
   pendingSamples=[...pendingByStatus.RECEIVED,...pendingByStatus.ASSIGNED];refresh();
  },err=>{if(token===sampleListenerToken)feedback(el,'Error consultando pendientes: '+err.message);}
 ));
 unsubPending=()=>unsubscribers.forEach(fn=>fn());
}
export function stopSamples(){
 ++sampleListenerToken;
 ++countRefreshSeq;
 if(countRefreshTimer){clearTimeout(countRefreshTimer);countRefreshTimer=null;}
 if(unsub){unsub();unsub=null;}
 if(unsubPending){unsubPending();unsubPending=null;}
 if(unsubDaily){unsubDaily();unsubDaily=null;}
 if(summaryUnsubscribe){summaryUnsubscribe();summaryUnsubscribe=null;}
}
export function renderSamples(el,user,profile,mode="samples"){
 stopSamples();sampleViewMode=mode;
 dailyControls=[];records=[];recentSamples=[];historicalSamples=[];pendingSamples=[];historicalCursor=null;historyExhausted=false;historyLoading=false;sampleTotal=Number.isInteger(cachedMetrics().total)?cachedMetrics().total:null;remoteSampleCount=null;globalMetrics={finished:Number.isInteger(cachedMetrics().finished)?cachedMetrics().finished:null,duplicates:Number.isInteger(cachedMetrics().duplicates)?cachedMetrics().duplicates:null};metricError="";pendingReady={RECEIVED:false,ASSIGNED:false};recentSnapshotReady=false;historyAutoRunning=false;historyAutoStarted=false;historyError='';
 plannerLoaded=false;plannerError='';plannerAutoRequested=false;plannerMedia=[];plannerReactions=[];message='';catalog={companies:[],branches:[],descriptions:[]};
 display(el,user,profile);
 refreshSampleCount(el,user,profile,{immediate:true});
 subscribeSummary(el,user,profile);
 getDoc(doc(db,'microCatalogs','officialEntry')).then(s=>{if(s.exists()){for(const k of Object.keys(catalog))catalog[k]=Array.isArray(s.data()[k])?s.data()[k]:[];if(el.isConnected)display(el,user,profile);}}).catch(err=>feedback(el,'No se pudo cargar el catálogo: '+err.message));
 unsubDaily=onSnapshot(query(collection(db,'microDailyQuality'),orderBy('date','desc')),snapshot=>{dailyControls=snapshot.docs.map(d=>({id:d.id,...d.data()}));if(el.isConnected)display(el,user,profile);},err=>feedback(el,'No se pudieron consultar los controles diarios: '+err.message));
 subscribeSamples(el,user,profile);
}
