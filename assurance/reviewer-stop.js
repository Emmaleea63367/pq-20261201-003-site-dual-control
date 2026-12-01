import { code, ensure, required, shape } from '../core/input.js';
import { requireWorkZone } from '../core/roles.js';
import { revokeOne } from '../dispatch/lifecycle.js';
import { event } from './journal.js';

export function stopReviewerOrders(store,person,at,reviewer) {
  const orders=store.all(
    'SELECT id FROM orders WHERE confirmed_by=? AND closed_at IS NULL ORDER BY id',
    reviewer.id,
  );
  let awaiting=0;
  let cancelled=0;
  let alreadyDone=0;
  for (const item of orders) {
    const result=store.get(
      "SELECT * FROM reservations WHERE order_id=? AND state<>'released'",
      item.id,
    );
    if (!result) continue;
    if (result.state==='completed') {
      alreadyDone++;
      continue;
    }
    const state=revokeOne(store,person,at,result,'reviewer-disabled');
    if (state==='released') cancelled++;
    if (state==='review') awaiting++;
  }
  return {affectedOrders:orders.length,awaiting,cancelled,alreadyDone};
}

export function replaceReviewer(store,person,at,input) {
  shape(input,['order'],['prior','reason']);
  const work=required(store.get('SELECT * FROM orders WHERE id=?',code(input.order,'工单')),'工单');
  requireWorkZone(person,work.zone);
  const requestor=required(store.get('SELECT organization FROM operators WHERE id=?',work.opened_by),'开单人');
  ensure(requestor.organization!==person.organization,'DENIED','须由独立组织复核');
  ensure(work.closed_at===null&&at<work.due,'STATE','工单已关闭或已到期');
  ensure(!store.get("SELECT 1 FROM reservations WHERE order_id=? AND state NOT IN ('released')",work.id),
    'STATE','原办理尚未确认终局，不可重新办理');
  const prior=work.confirmed_by;
  store.change('UPDATE orders SET confirmed_by=?, confirmed_at=? WHERE id=?',person.id,at,work.id);
  event(store,person,at,'replace-reviewer',work.id,{previous:prior});
  return required(store.get('SELECT * FROM orders WHERE id=?',work.id),'工单');
}
