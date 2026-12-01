import { randomUUID } from 'node:crypto';
import { choice,code,digest,ensure,integer,required,shape } from '../core/input.js';
import { checkStamp,checksum,stamp } from '../core/proof.js';
import { requireZone } from '../core/roles.js';
import { event } from '../assurance/journal.js';
import { activeProfile,getStation,latestObservation } from '../terminal/profiles.js';
import { order } from './orders.js';
import { reservation } from './reservations.js';

export const confirmationDomain='reserve-station/site-confirmation/v1';
export const presenceDomain='reserve-desk/site-presence/v1';
export const duties=['custody','consent'];
const windowSeconds=120;

function arrangement(store,station,at) {
  const observation=latestObservation(store,station.id);
  if (!observation) return null;
  const profile=activeProfile(store,station.profile,at);
  return {boot:observation.boot,counter:observation.counter,profile:profile.id,revision:profile.revision,
    observation,spec:profile};
}

function sameArrangement(arr,row) {
  return arr.boot===row.boot&&arr.counter===row.counter&&arr.profile===row.profile&&
    arr.revision===row.profile_revision;
}

export function readConfirmation(store,row) {
  const signed=JSON.parse(row.signed);
  const p=checkStamp(confirmationDomain,signed,store.identity.public);
  shape(p,['version','id','reservation','work','station','zone','boot','counter','profile','revision','duty',
    'operator','role','organization','operatorZone','from','until','confirmed']);
  ensure(p.version===1&&p.id===row.id&&p.reservation===row.reservation&&p.work===row.work&&
    p.station===row.station&&p.boot===row.boot&&p.counter===row.counter&&p.profile===row.profile&&
    p.revision===row.profile_revision&&p.duty===row.duty&&p.operator===row.operator&&
    p.from===row.window_start&&p.until===row.window_end&&p.confirmed===row.confirmed_at,
  'INTEGRITY','现场确认索引与签名不符');
  return p;
}

function openerOrganization(store,work) {
  return required(store.get('SELECT organization FROM operators WHERE id=?',work.opened_by),'开单人').organization;
}

function liveFor(store,row,at,station,work,arr) {
  const rows=store.all(
    'SELECT * FROM site_confirmations WHERE reservation=? AND released_at IS NULL ORDER BY confirmed_at,id',
    row.id,
  );
  const parties=[];
  for (const entry of rows) {
    if (!sameArrangement(arr,entry)) continue;
    if (entry.work!==work.id||entry.station!==station.id) continue;
    if (!(entry.window_start<=at&&at<entry.window_end)) continue;
    parties.push({row:entry,payload:readConfirmation(store,entry)});
  }
  return parties;
}

function enabled(store,id) {
  const row=store.get('SELECT disabled_at FROM operators WHERE id=?',id);
  return row?.disabled_at===null;
}

export function qualified(store,person,duty,station,work) {
  if (duty==='custody') return person.role==='dispatcher'&&person.organization===openerOrganization(store,work);
  return person.role==='inspector'&&person.zone===station.zone&&
    person.organization!==openerOrganization(store,work);
}

function findDistinct(custody,consent) {
  for (const first of custody) {
    const second=consent.find(candidate=>candidate.payload.operator!==first.payload.operator);
    if (second) return {custody:first,consent:second};
  }
  return null;
}

export function findSitePair(store,row,at) {
  const station=getStation(store,row.station);
  const work=order(store,row.order_id);
  if (work.risk!=='high') return {required:0,ready:true,missing:[],pair:null,arrangement:null};
  const arr=arrangement(store,station,at);
  if (!arr) return {required:2,ready:false,missing:['requires-site-evidence'],pair:null,arrangement:null};
  const parties=liveFor(store,row,at,station,work,arr);
  const opener=openerOrganization(store,work);
  const custody=parties.filter(entry=>entry.payload.duty==='custody'&&entry.payload.role==='dispatcher'&&
    entry.payload.organization===opener&&enabled(store,entry.payload.operator));
  const consent=parties.filter(entry=>entry.payload.duty==='consent'&&
    entry.payload.role==='inspector'&&entry.payload.operatorZone===station.zone&&
    entry.payload.organization!==opener&&enabled(store,entry.payload.operator));
  const pair=findDistinct(custody,consent);
  const missing=[];
  if (!custody.length) missing.push('requires-custody-confirmation');
  if (!consent.length) missing.push('requires-consent-confirmation');
  if (custody.length&&consent.length&&!pair) missing.push('requires-distinct-confirmers');
  return {required:2,ready:Boolean(pair),missing,pair,arrangement:arr,
    live:{custody:custody.map(entry=>partyView(entry.payload)),
      consent:consent.map(entry=>partyView(entry.payload)),
      withdrawn:parties.filter(entry=>!custody.includes(entry)&&!consent.includes(entry))
        .map(entry=>partyView(entry.payload))}};
}

function partyView(payload) {
  return {id:payload.id,duty:payload.duty,operator:payload.operator,role:payload.role,
    organization:payload.organization,from:payload.from,until:payload.until};
}

export function prepareSite(store,person,at,input) {
  shape(input,['reservation']);
  const row=reservation(store,input.reservation);
  const station=getStation(store,row.station);
  const work=order(store,row.order_id);
  requireZone(person,station.zone);
  ensure(['held','dispatched'].includes(row.state),'STATE','本次办理已不在准备阶段');
  ensure(!store.get('SELECT 1 FROM receipts WHERE reservation=?',row.id),'STATE','本次办理已有终端结果');
  ensure(arrangement(store,station,at),'STATE','终端尚无现场证据');
  const pair=findSitePair(store,row,at);
  return {
    reservation:row.id,work:work.id,station:station.id,zone:station.zone,units:row.units,
    expires:row.expires,risk:work.risk,required:work.risk==='high'?2:0,ready:pair.ready,missing:pair.missing,
  };
}

function confirmationWindow(store,row,work,station,arr,at) {
  const cap=Math.min(row.expires,work.due,arr.observation.sensed_at+arr.spec.max_age);
  const until=Math.min(at+windowSeconds,cap);
  ensure(until>at,'TIME','现场确认没有可用期间');
  return until;
}

export function confirmSite(store,person,at,input) {
  shape(input,['reservation','duty']);
  const duty=choice(input.duty,duties,'现场职责');
  const row=reservation(store,input.reservation);
  const station=getStation(store,row.station);
  const work=order(store,row.order_id);
  requireZone(person,station.zone);
  ensure(work.risk==='high','STATE','本次办理不需要现场双人确认');
  ensure(['held','dispatched'].includes(row.state),'STATE','本次办理已不在准备阶段');
  ensure(!store.get('SELECT 1 FROM receipts WHERE reservation=?',row.id),'STATE','本次办理已有终端结果');
  ensure(qualified(store,person,duty,station,work),'DENIED',
    duty==='custody'?'现场值守确认须由本单开单组织人员完成':'现场同意须由本站区独立资格人员完成');
  const arr=arrangement(store,station,at);
  ensure(arr,'STATE','终端尚无现场证据');
  const live=liveFor(store,row,at,station,work,arr).find(entry=>entry.payload.operator===person.id&&
    entry.payload.duty===duty);
  if (live) {
    return {confirmation:publicConfirmation(live.payload),replay:true,ready:findSitePair(store,row,at).ready};
  }
  const until=confirmationWindow(store,row,work,station,arr,at);
  const id='sc-'+randomUUID();
  const payload={
    version:1,id,reservation:row.id,work:work.id,station:station.id,zone:station.zone,
    boot:arr.boot,counter:arr.counter,profile:arr.profile,revision:arr.revision,duty,
    operator:person.id,role:person.role,organization:person.organization,operatorZone:person.zone,
    from:at,until,confirmed:at,
  };
  const signed=stamp(confirmationDomain,payload,store.keys.signing);
  const guard=checksum({boot:arr.boot,counter:arr.counter,profile:arr.profile,revision:arr.revision});
  store.change(`INSERT INTO site_confirmations(id,reservation,work,station,guard,boot,counter,profile,
    profile_revision,duty,operator,operation,window_start,window_end,confirmed_at,released_at,signed)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,NULL,?)`,id,row.id,work.id,station.id,guard,
  arr.boot,arr.counter,arr.profile,arr.revision,duty,person.id,id,at,until,at,JSON.stringify(signed));
  event(store,person,at,'confirm-site',row.id,{confirmation:id,duty,work:work.id,station:station.id});
  const pair=findSitePair(store,row,at);
  return {confirmation:publicConfirmation(payload),replay:false,ready:pair.ready};
}

function publicConfirmation(payload) {
  return {
    id:payload.id,duty:payload.duty,reservation:payload.reservation,work:payload.work,station:payload.station,
    operator:payload.operator,confirmedAt:payload.confirmed,expires:payload.until,
  };
}

export function checkPresence(key,signed) {
  shape(signed,['payload','signature']);
  const p=checkStamp(presenceDomain,signed,key);
  shape(p,['version','desk','reservation','work','station','zone','permit','boot','counter','profile','revision',
    'issued','expires','parties']);
  ensure(p.version===1,'FORMAT','现场证明版本不支持');
  for (const field of ['desk','reservation','work','station','zone','boot','profile']) code(p[field],field);
  digest(p.permit,'许可摘要');
  integer(p.counter,'取证序号',1);
  integer(p.revision,'配置版次',1);
  integer(p.issued,'出具时间');
  integer(p.expires,'截止时间',p.issued+1);
  shape(p.parties,['custody','consent']);
  for (const duty of duties) {
    const party=p.parties[duty];
    shape(party,['payload','signature']);
    const value=checkStamp(confirmationDomain,party,key);
    shape(value,['version','id','reservation','work','station','zone','boot','counter','profile','revision',
      'duty','operator','role','organization','operatorZone','from','until','confirmed']);
    ensure(value.duty===duty,'INTEGRITY','现场证明职责不符');
    code(value.id,'确认编号');
    code(value.operator,'现场人员');
    integer(value.from,'确认起始');
    integer(value.until,'确认截止',value.from+1);
  }
  return p;
}

export function buildPresence(store,row,signedPermit,permit,pair,at) {
  const station=getStation(store,row.station);
  const custody=readConfirmation(store,pair.custody.row);
  const consent=readConfirmation(store,pair.consent.row);
  const party=(value)=>stamp(confirmationDomain,value,store.keys.signing);
  const presence=stamp(presenceDomain,{
    version:1,desk:store.identity.name,reservation:row.id,work:row.order_id,station:station.id,zone:station.zone,
    permit:checksum(signedPermit),boot:permit.boot,counter:permit.counter,profile:permit.profile,
    revision:permit.revision,issued:at,expires:permit.expires,
    parties:{custody:party(custody),consent:party(consent)},
  },store.keys.signing);
  checkPresence(store.identity.public,presence);
  return presence;
}

export function executionEvidence(store,row,occurredAt,permitDigest,permit,receipt) {
  const attendance=store.get('SELECT * FROM terminal_attendances WHERE reservation=?',row.id);
  if (!attendance) return null;
  if (attendance.created_at>occurredAt) return null;
  if (attendance.retired_at!==null&&occurredAt>=attendance.retired_at) return null;
  let presence;
  try {
    presence=checkPresence(store.identity.public,JSON.parse(attendance.proof));
  } catch {
    return null;
  }
  if (presence.reservation!==row.id||presence.work!==row.order_id||presence.station!==row.station) return null;
  if (presence.permit!==permitDigest) return null;
  if (presence.boot!==permit.boot||presence.counter!==permit.counter||presence.profile!==permit.profile||
    presence.revision!==permit.revision) return null;
  if (!(presence.issued<=occurredAt&&occurredAt<presence.expires)) return null;
  const {custody,consent}=presence.parties;
  const custodyBody=custody.payload;
  const consentBody=consent.payload;
  if (custodyBody.operator!==attendance.operator) return null;
  if (receipt&&(receipt.station!==row.station||receipt.operator!==custodyBody.operator||
    receipt.occurred_at!==occurredAt)) return null;
  if (custodyBody.operator===consentBody.operator) return null;
  if (custodyBody.role!=='inspector'&&consentBody.role!=='inspector') return null;
  for (const party of [custodyBody,consentBody]) {
    if (party.reservation!==row.id||party.work!==row.order_id||party.station!==row.station) return null;
    if (!(party.from<=occurredAt&&occurredAt<party.until)) return null;
  }
  if (custodyBody.duty!=='custody'||consentBody.duty!=='consent') return null;
  return {presence,attendance,custody:custodyBody,consent:consentBody,operator:receipt?receipt.operator:null};
}

export function withdrawOperator(store,person,at,operator,reason) {
  const confirmations=store.all(
    'SELECT * FROM site_confirmations WHERE operator=? AND released_at IS NULL ORDER BY id',operator.id,
  );
  for (const row of confirmations) {
    store.change('UPDATE site_confirmations SET released_at=? WHERE id=? AND released_at IS NULL',at,row.id);
    event(store,person,at,'withdraw-confirmation',row.reservation,
      {confirmation:row.id,operator:operator.id,reason});
  }
  const attendances=store.all(
    'SELECT * FROM terminal_attendances WHERE operator=? AND retired_at IS NULL ORDER BY reservation',operator.id,
  );
  for (const row of attendances) {
    store.change('UPDATE terminal_attendances SET retired_at=?,retired_counter=? WHERE reservation=? AND retired_at IS NULL',
      at,row.counter,row.reservation);
    event(store,person,at,'release-attendance',row.reservation,{operator:operator.id,reason});
  }
  return {confirmations:confirmations.length,attendances:attendances.length};
}
