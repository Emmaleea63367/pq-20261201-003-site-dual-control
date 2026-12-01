import assert from 'node:assert/strict';
import { test } from 'node:test';
import { verifySitePresence } from '../dispatch/terminal-document.js';
import { setup } from './world.js';

function high(s,expires=35) {
  s.profile();
  s.enroll('primary');
  s.dispatcher('open-order',{id:'initial',zone:'north',product:'diesel-demo',quantity:4,purpose:'exercise',
    due:200,risk:'high'});
  s.inspect('confirm-order',{order:'initial'});
  return s.dispatcher('reserve',{id:'reservation-a',order:'initial',station:'primary',expires});
}

function arm(s) {
  const pending=high(s);
  s.execute('dispatch','confirm-site',{reservation:pending.id,duty:'custody'});
  s.execute('check','confirm-site',{reservation:pending.id,duty:'consent'});
  s.dispatcher('issue-permit',{reservation:pending.id});
  return pending;
}

test('回执晚到仍凭执行时现场证据复核，不按今天的值班表替换原经办',t=>{
  const s=setup(t);
  const pending=arm(s);
  s.time(11);
  const result=s.operate('primary',pending.id);
  s.time(14);
  s.admin('disable-operator',{id:'dispatch'});
  s.admin('add-operator',{id:'dispatch-new',organization:'operations',role:'dispatcher',zone:'north'});
  s.admin('add-operator',{id:'check-new',organization:'oversight-three',role:'inspector',zone:'north'});
  const recorded=s.record(result);
  assert.equal(recorded.state,'observed');
  const presence=s.local('primary').presence({reservation:pending.id});
  const verified=verifySitePresence({deskKey:s.deskIdentity.public,presence});
  assert.equal(verified.custody.operator,'dispatch');
  assert.equal(verified.consent.operator,'check');
  assert.equal(s.execute('check-new','explain-reconciliation',{order:'initial'}).outcomes[0].site.independent,true);
  assert.equal(s.reconcile(pending.id,'recognize-produced').state,'completed');
  assert.equal(s.audit('inspect').valid,true);
  const status=s.execute('check-new','permit-status',{reservation:pending.id});
  assert.equal(status.site.recorded,true);
});

test('无法证实高风险所需确认的回执保持待核，普通许可照常复核',t=>{
  const s=setup(t);
  const pending=arm(s);
  s.time(11);
  const result=s.operate('primary',pending.id);
  s.record(result);
  s.db().change('DELETE FROM terminal_attendances WHERE reservation=?',pending.id);
  assert.throws(()=>s.reconcile(pending.id,'recognize-produced'),{code:'REVIEW'});
  const explain=s.dispatcher('explain-reconciliation',{order:'initial'});
  assert.equal(explain.outcomes[0].site.reason,'cannot-establish-site-presence');
  assert.equal(s.dispatcher('review-cases',{zone:'north'}).items[0].nextAction,'review-produced');
  assert.equal(s.dispatcher('explain-reconciliation',{order:'initial'}).unresolved,1);
  s.dispatcher('open-order',{id:'plain',zone:'north',product:'diesel-demo',quantity:4,purpose:'exercise',due:200});
  s.inspect('confirm-order',{order:'plain'});
  s.reserve('plain-res','plain');
  s.issue('plain-res');
  s.time(12);
  const plain=s.operate('primary','plain-res');
  s.record(plain);
  assert.equal(s.reconcile('plain-res','recognize-produced').state,'completed');
});

test('未使用证明不要求现场双人，释放后名额可复用',t=>{
  const s=setup(t);
  const pending=arm(s);
  s.time(36);
  const unused=s.operate('primary',pending.id,'confirm-unused');
  assert.equal(unused.document,null);
  assert.equal(s.record(unused).state,'review');
  assert.equal(s.reconcile(pending.id,'release-unused').state,'released');
  assert.equal(s.dispatcher('zone-capacity',{zone:'north'}).occupied,0);
  s.admin('add-operator',{id:'dispatch-new',organization:'operations',role:'dispatcher',zone:'north'});
  s.admin('add-operator',{id:'check-new',organization:'oversight-three',role:'inspector',zone:'north'});
  s.observe('primary');
  assert.equal(s.dispatcher('reserve',{id:'retry',order:'initial',station:'primary',expires:44}).state,'held');
  assert.throws(()=>s.dispatcher('issue-permit',{reservation:'retry'}),{code:'DENIED'});
});
