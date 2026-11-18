import test from 'node:test';
import assert from 'node:assert/strict';
import Event from '../models/Event.js';
import router from '../routes/events.js';

// Model the database sort-memory failure when snapshots are included in a sort.
test('calendar range from the reported 500 sorts keys only, preserving dated and undated event order', async () => {
  const originalFind = Event.find;
  const originalAggregate = Event.aggregate;
  const dated = [{ _id: 'b', date: '2026-11-18', title: 'Beta' }, { _id: 'a', date: '2026-11-18', title: 'Alpha' }];
  const undated = [{ _id: 'old', createdAt: 1 }, { _id: 'new', createdAt: 2 }];
  const filters = [];
  Event.find = (filter) => {
    filters.push(filter);
    return { select(projection) {
      if (projection === '-documentHistory') {
        assert.ok(filter.$and, 'full documents must be loaded by the previously sorted IDs');
        const ids = filter.$and[1]._id.$in;
        return {
          sort() { throw new Error('Sort exceeded memory limit'); },
          lean: async () => [...dated, ...undated].filter(item => ids.includes(item._id)),
        };
      }
      assert.ok(['_id date title', '_id createdAt'].includes(projection));
      return { sort(order) {
        if (projection === '_id date title') {
          assert.deepEqual(filter.date, { $gte: '2026-09-27', $lte: '2026-12-19' });
          assert.deepEqual(order, { date: 1, title: 1 });
        } else assert.deepEqual(order, { createdAt: -1 });
        return { lean: async () => projection === '_id date title' ? [{ _id: 'a' }, { _id: 'b' }] : [{ _id: 'new' }, { _id: 'old' }] };
      } };
    } };
  };
  Event.aggregate = async () => [{ _id: '2026-11', count: 2 }];
  try {
    const route = router.stack.find(layer => layer.route?.path === '/' && layer.route.methods.get).route;
    const handler = route.stack.at(-1).handle;
    let status = 200;
    let body;
    const res = { status(value) { status = value; return this; }, json(value) { body = value; return this; } };
    await handler({ query: { deleted: 'false', calendar: '1', from: '2026-09-27', to: '2026-12-19' } }, res);
    assert.equal(status, 200);
    assert.deepEqual(body.items.map(item => item._id), ['a', 'b']);
    assert.deepEqual(body.undated.map(item => item._id), ['new', 'old']);
    assert.deepEqual(body.monthCounts, { '2026-11': 2 });
    for (const filter of filters) {
      const scope = filter.$and?.[0]?.status ? filter.$and[0] : filter;
      assert.deepEqual(scope.status, { $not: /^deleted$/i });
      assert.ok(scope.$and.some(condition => condition.$or?.some(entry => entry['meta.eventReportTest'] === true)));
    }
  } finally {
    Event.find = originalFind;
    Event.aggregate = originalAggregate;
  }
});
