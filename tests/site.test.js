import assert from 'node:assert/strict';
import { test } from 'node:test';
import { checksum } from '../core/proof.js';
import { verifyCompletion } from '../assurance/transfer-proof.js';
import { verifySitePresence } from '../dispatch/terminal-document.js';
import { setup } from './world.js';

function highOrder(s,values={}) {
  return {id:'initial',zone:'north',product:'diesel-demo',quantity:4,purpose:'exercise',due:200,
    risk:'high',...values};
}

function site(s,order='initial',station='primary',expires=35) {
  s.profile();
  s.enroll(station);
  s.dispatcher('open-order',highOrder(s,{id:order}));
  s.inspect('confirm-order',{order});
  return s.dispatcher('reserve',{id:'res-'+order,order,station,expires});
}

function confirmed(s,reservation,duty,actor='dispatch') {
  return s.execute(actor,'confirm-site',{reservation,duty});
}

test('高风险须值守人与独立同事各自动确认，才能签发实际许可',t=>{
  const s=setup(t);
  const pending=site(s);
  assert.equal(s.dispatcher('prepare-site',{reservation:pending.id}).ready,false);
  assert.throws(()=>s.dispatcher('issue-permit',{reservation:pending.id}),{code:'DENIED'});
  const custody=confirmed(s,pending.id,'custody');
  assert.equal(custody.ready,false);
  assert.throws(()=>s.dispatcher('issue-permit',{reservation:pending.id}),{code:'DENIED'});
  assert.throws(()=>confirmed(s,pending.id,'consent','dispatch'),{code:'DENIED'});
  const consent=confirmed(s,pending.id,'consent','check');
  assert.equal(consent.ready,true);
  const permit=s.dispatcher('issue-permit',{reservation:pending.id});
  assert.equal(permit.payload.risk,'high');
  const status=s.dispatcher('permit-status',{reservation:pending.id});
  assert.equal(status.eligible,true);
  assert.equal(status.site.ready,true);
});

test('同一人不能同时担任值守与同意，独立同事须为本站区检查人员',t=>{
  const s=setup(t);
  const pending=site(s);
  assert.throws(()=>confirmed(s,pending.id,'consent','dispatch'),{code:'DENIED'});
  assert.throws(()=>confirmed(s,pending.id,'custody','check'),{code:'DENIED'});
  assert.throws(()=>s.execute('southern','confirm-site',{reservation:pending.id,duty:'consent'}),{code:'DENIED'});
  assert.throws(()=>s.execute('audit','confirm-site',{reservation:pending.id,duty:'custody'}),{code:'DENIED'});
  confirmed(s,pending.id,'custody');
  assert.throws(()=>confirmed(s,pending.id,'consent','dispatch'),{code:'DENIED'});
});

test('现场终端实际办理同时写入值守与同意两处引用，可单独验签',t=>{
  const s=setup(t);
  const pending=site(s);
  confirmed(s,pending.id,'custody');
  confirmed(s,pending.id,'consent','check');
  const permit=s.dispatcher('issue-permit',{reservation:pending.id});
  s.time(11);
  const result=s.operate('primary',pending.id);
  assert.equal(result.receipt.payload.operator,'dispatch');
  const presence=s.local('primary').presence({reservation:pending.id});
  assert.ok(presence);
  const verified=verifySitePresence({deskKey:s.deskIdentity.public,presence});
  assert.equal(verified.reservation,pending.id);
  assert.equal(verified.custody.operator,'dispatch');
  assert.equal(verified.consent.operator,'check');
  assert.equal(verified.permit,checksum(permit));
  assert.equal(s.record(result).state,'observed');
  const final=s.reconcile(pending.id,'recognize-produced');
  assert.equal(final.state,'completed');
  const explain=s.dispatcher('explain-reconciliation',{order:'initial'});
  assert.equal(explain.outcomes[0].site.independent,true);
  assert.equal(explain.outcomes[0].site.parties.custody.operator,'dispatch');
  assert.equal(explain.outcomes[0].site.parties.consent.operator,'check');
  const signed=s.audit('export-completion',{reservation:pending.id});
  const proof=verifyCompletion({signed,deskKey:s.deskIdentity.public,
    stationKey:s.local('primary').identity.public,station:'primary'});
  assert.equal(proof.state,'completed');
  assert.equal(proof.presence.custody,'dispatch');
  assert.equal(proof.presence.consent,'check');
  const tampered=structuredClone(signed);
  tampered.payload.presence.payload.parties.consent.payload.operator='same';
  assert.throws(()=>verifyCompletion({signed:tampered,deskKey:s.deskIdentity.public,
    stationKey:s.local('primary').identity.public}),{code:'SIGNATURE'});
});

test('调班离场后替补可继续准备，但离开者的确认不能与替补自认构成双人在场',t=>{
  const s=setup(t);
  s.admin('add-operator',{id:'standby',organization:'oversight-three',role:'inspector',zone:'north'});
  const pending=site(s);
  confirmed(s,pending.id,'custody');
  confirmed(s,pending.id,'consent','check-next');
  assert.equal(s.dispatcher('prepare-site',{reservation:pending.id}).ready,true);
  s.time(12);
  s.admin('disable-operator',{id:'check-next'});
  const after=s.dispatcher('prepare-site',{reservation:pending.id});
  assert.equal(after.ready,false);
  assert.deepEqual(after.missing,['requires-consent-confirmation']);
  assert.throws(()=>s.dispatcher('issue-permit',{reservation:pending.id}),{code:'DENIED'});
  const standin=s.execute('standby','confirm-site',{reservation:pending.id,duty:'consent'});
  assert.equal(standin.ready,true);
  const permit=s.dispatcher('issue-permit',{reservation:pending.id});
  assert.equal(permit.payload.risk,'high');
  s.time(13);
  const result=s.operate('primary',pending.id);
  const presence=s.local('primary').presence({reservation:pending.id});
  const verified=verifySitePresence({deskKey:s.deskIdentity.public,presence});
  assert.equal(verified.consent.operator,'standby');
  assert.equal(verified.custody.operator,'dispatch');
  s.record(result);
  s.reconcile(pending.id,'recognize-produced');
});

test('值守人离开使替补独立确认也无法在旧办理上重用，需重新办理现场确认',t=>{
  const s=setup(t);
  s.admin('add-operator',{id:'relief',organization:'operations',role:'dispatcher',zone:'north'});
  const pending=site(s);
  confirmed(s,pending.id,'custody','relief');
  confirmed(s,pending.id,'consent','check');
  assert.equal(s.dispatcher('prepare-site',{reservation:pending.id}).ready,true);
  s.time(12);
  s.admin('disable-operator',{id:'relief'});
  const after=s.dispatcher('prepare-site',{reservation:pending.id});
  assert.equal(after.ready,false);
  assert.deepEqual(after.missing,['requires-custody-confirmation']);
  assert.throws(()=>s.dispatcher('issue-permit',{reservation:pending.id}),{code:'DENIED'});
});

test('旧工单或另一站点的现场确认不能用来满足本次办理',t=>{
  const s=setup(t);
  const pending=site(s);
  s.enroll('backup');
  s.dispatcher('open-order',highOrder(s,{id:'second'}));
  s.inspect('confirm-order',{order:'second'});
  s.reserve('res-second','second','primary');
  confirmed(s,pending.id,'custody');
  confirmed(s,pending.id,'consent','check');
  confirmed(s,'res-second','custody','dispatch');
  const other=s.dispatcher('prepare-site',{reservation:'res-second'});
  assert.deepEqual(other.missing,['requires-consent-confirmation']);
  s.time(11);
  s.dispatcher('issue-permit',{reservation:pending.id});
  s.operate('primary',pending.id);
  assert.throws(()=>s.dispatcher('issue-permit',{reservation:'res-second'}),{code:'DENIED'});
});

test('现场只暴露本次办理所需信息',t=>{
  const s=setup(t);
  const pending=site(s);
  const view=s.dispatcher('prepare-site',{reservation:pending.id});
  assert.deepEqual(Object.keys(view).sort(),['expires','missing','ready','required','reservation','risk','station',
    'units','work','zone'].sort());
  const custody=confirmed(s,pending.id,'custody');
  assert.deepEqual(Object.keys(custody.confirmation).sort(),['confirmedAt','duty','expires','id','operator',
    'reservation','station','work'].sort());
  const status=s.dispatcher('permit-status',{reservation:pending.id});
  assert.ok(!JSON.stringify(status).includes('same'));
});

test('普通许可不要求两人，也不带出现场双人证明',t=>{
  const s=setup(t);
  const {permit}=s.run();
  assert.equal(permit.payload.risk,'standard');
  s.time(11);
  const result=s.operate('primary','reservation-a');
  assert.equal(result.receipt.payload.operator,'dispatch');
  s.record(result);
  s.reconcile('reservation-a','recognize-produced');
  const signed=s.audit('export-completion',{reservation:'reservation-a'});
  const proof=verifyCompletion({signed,deskKey:s.deskIdentity.public,
    stationKey:s.local('primary').identity.public});
  assert.equal(proof.presence,null);
});
