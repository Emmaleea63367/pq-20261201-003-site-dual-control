import { canonical,choice,code,digest,ensure,integer,ordered,required,shape,within } from '../core/input.js';
import { checkStamp,checksum,stamp } from '../core/proof.js';
import { requireZone } from '../core/roles.js';
import { event } from '../assurance/journal.js';
import { getStation,profileRevision,stationTrust } from '../terminal/profiles.js';
import { order, reviewedOrder } from './orders.js';
import { reservation,transition } from './reservations.js';
import { buildPresence,checkPresence,executionEvidence,findSitePair } from './site-confirmation.js';

export const permitDomain='reserve-desk/permit/v1';

export function checkPermit(publicKey,signed) {
  shape(signed,['payload','signature']);
  const p=checkStamp(permitDomain,signed,publicKey);
  shape(p,['desk','reservation','work','station','zone','boot','counter','profile','revision','observation',
    'product','quantity','purpose','risk','issued','expires']);
  for (const key of ['desk','reservation','work','station','zone','boot','profile']) code(p[key],key);
  integer(p.counter,'取证序号',1);
  integer(p.revision,'配置版次',1);
  digest(p.observation,'终端证据');
  choice(p.product,['diesel-demo','gasoline-demo','blend-demo'],'模拟品类');
  choice(p.purpose,['regular','reserve','exercise'],'演练用途');
  choice(p.risk,['standard','high'],'风险等级');
  integer(p.quantity,'数量',1,10_000);
  ordered(p.issued,p.expires,'许可');
  return p;
}

export function getPermit(store,id) {
  return required(store.get('SELECT * FROM permits WHERE reservation=?',id),'签发许可');
}

function matchingTrust(store,row,station,at) {
  const trust=stationTrust(store,station,at);
  ensure(trust.trusted&&trust.profile.id===row.profile&&trust.profile.revision===row.profile_revision,
    'TRUST','当前生效配置或站点证据改变');
  const saved=required(store.get('SELECT * FROM observations WHERE station=? AND counter=?',
    station.id,row.counter),'已分配的终端证据');
  ensure(trust.observation.boot===saved.boot&&trust.observation.image===saved.image,
    'TRUST','已分配终端证据与当前状态不相容');
  return saved;
}

function permitBody(store,row,station,work,observation,at) {
  const profile=profileRevision(store,row.profile,row.profile_revision);
  const until=Math.min(row.expires,work.due,observation.sensed_at+profile.max_age);
  return {
    desk:store.identity.name,
    reservation:row.id,work:work.id,station:station.id,zone:station.zone,
    boot:observation.boot,counter:row.counter,profile:row.profile,revision:row.profile_revision,
    observation:observation.digest,product:work.product,quantity:work.quantity,purpose:work.purpose,
    risk:work.risk,issued:at,expires:until,
  };
}

export function issuePermit(store,actor,at,input) {
  shape(input,['reservation']);
  const row=reservation(store,input.reservation);
  const station=getStation(store,row.station);
  requireZone(actor,station.zone);
  const work=reviewedOrder(store,row.order_id,at);
  ensure(row.state==='held'&&at<row.expires,'STATE','预约已下发或超时');
  const observation=matchingTrust(store,row,station,at);
  const body=permitBody(store,row,station,work,observation,at);
  ensure(body.expires>at,'TIME','许可没有可用期间');
  const pair=findSitePair(store,row,at);
  ensure(pair.required===0||pair.ready,'DENIED',
    pair.required===0?'':'高风险现场双人确认尚不完整:'+pair.missing.join(','));
  const permit=stamp(permitDomain,body,store.keys.signing);
  store.change('INSERT INTO permits(reservation,digest,signed,issued_at) VALUES(?,?,?,?)',
    row.id,checksum(permit),canonical(permit),at);
  transition(store,actor,at,row,'dispatched','permit-issued');
  event(store,actor,at,'issue-permit',row.id,{station:station.id,digest:checksum(permit),until:body.expires,
    risk:work.risk});
  return permit;
}

export function auditPresence(store,person,at,input) {
  shape(input,['reservation']);
  const row=reservation(store,input.reservation);
  const station=getStation(store,row.station);
  requireZone(person,station.zone);
  const saved=store.get('SELECT * FROM terminal_attendances WHERE reservation=?',row.id);
  const arrangement={station:station.id,work:row.order_id,boot:saved?.boot??null,counter:saved?.counter??null,
    profile:saved?.profile??null,revision:saved?.profile_revision??null};
  if (!saved) return {reservation:row.id,at,verified:false,reason:'no-execution-attendance',arrangement,
    parties:null,retiredAt:null};
  let presences;
  try {
    presences=[checkPresence(store.identity.public,JSON.parse(saved.proof))];
  } catch {
    return {reservation:row.id,at,verified:false,reason:'attendance-signature-invalid',arrangement,parties:null,
      retiredAt:saved.retired_at};
  }
  const presence=presences[0];
  const independent=custodyIndependent(store,presence,row);
  const covered=presence.issued<=at&&at<presence.expires;
  const {custody,consent}=presence.parties;
  return {
    reservation:row.id,at,verified:covered&&independent&&attendanceApplies(store,saved,at,presence,row),
    covered,independent,arrangement,
    retiredAt:saved.retired_at,retiredCounter:saved.retired_counter,
    issued:presence.issued,expires:presence.expires,
    permit:presence.permit,
    parties:{custody:party(custody),consent:party(consent)},
    reason:!covered?'execution-time-not-covered':!independent?'parties-not-independent':null,
  };
}

function custodyIndependent(store,presence,row) {
  const custody=presence.parties.custody.payload;
  const consent=presence.parties.consent.payload;
  if (custody.operator===consent.operator) return false;
  if (custody.duty!=='custody'||consent.duty!=='consent') return false;
  return consent.role==='inspector'&&custody.reservation===row.id&&consent.reservation===row.id;
}

function attendanceApplies(store,saved,at,presence,row) {
  if (saved.created_at>at) return false;
  if (saved.retired_at!==null&&at>=saved.retired_at) return false;
  if (presence.station!==row.station||presence.work!==row.order_id) return false;
  return true;
}

function party(value) {
  return {id:value.id,duty:value.duty,operator:value.operator,role:value.role,organization:value.organization,
    from:value.from,until:value.until};
}

export function reviewHighRisk(store,row,at) {
  const work=order(store,row.order_id);
  if (work.risk!=='high') return null;
  const saved=getPermit(store,row.id);
  const receipt=store.get('SELECT * FROM receipts WHERE reservation=?',row.id);
  if (!receipt) {
    return {independent:false,executionTime:null,parties:null,reason:'no-terminal-result'};
  }
  const permit=checkPermit(store.identity.public,JSON.parse(saved.signed));
  const evidence=executionEvidence(store,row,receipt.occurred_at,saved.digest,permit,receipt);
  if (!evidence) {
    const record=getPresenceRecord(store,row,at);
    return {independent:false,executionTime:receipt.occurred_at,parties:record,window:null,
      reason:'cannot-establish-site-presence'};
  }
  const independent=custodyIndependent(store,evidence.presence,row)&&
    evidence.operator===evidence.custody.operator;
  return {
    independent,executionTime:receipt.occurred_at,
    parties:{custody:party(evidence.custody),consent:party(evidence.consent)},
    window:{issued:evidence.presence.issued,expires:evidence.presence.expires},
    reason:independent?null:evidence.operator!==evidence.custody.operator?'executor-not-custody':
      'parties-not-independent',
  };
}

function getPresenceRecord(store,row,at) {
  const saved=store.get('SELECT * FROM terminal_attendances WHERE reservation=?',row.id);
  if (!saved) return null;
  try {
    const presence=checkPresence(store.identity.public,JSON.parse(saved.proof));
    return {custody:party(presence.parties.custody.payload),consent:party(presence.parties.consent.payload),
      recordOnly:true,at};
  } catch {
    return null;
  }
}

export function currentPermit(store,id,at) {
  const row=reservation(store,id);
  const station=getStation(store,row.station);
  const savedPermit=getPermit(store,id);
  ensure(row.state==='dispatched'&&savedPermit.revoked_at===null,'DENIED','许可不可执行');
  const signed=JSON.parse(savedPermit.signed);
  const data=checkPermit(store.identity.public,signed);
  ensure(data.reservation===id&&data.station===station.id&&savedPermit.digest===checksum(signed),
    'INTEGRITY','许可索引与正文不符');
  ensure(within(at,data.issued,data.expires),'TIME','许可不在可执行时段');
  reviewedOrder(store,row.order_id,at);
  matchingTrust(store,row,station,at);
  const work=order(store,row.order_id);
  let presence=null;
  if (work.risk==='high') {
    const pair=findSitePair(store,row,at);
    ensure(pair.ready,'DENIED','高风险现场双人确认尚不完整:'+pair.missing.join(','));
    presence=buildPresence(store,row,signed,data,pair.pair,at);
  }
  return {signed,data,station,presence};
}
