import test from 'node:test';
import assert from 'node:assert/strict';
import router from '../routes/kitchen.js';
import KitchenItem from '../models/KitchenItem.js';
import KitchenRecipe from '../models/KitchenRecipe.js';
const handler = (path, method) => router.stack.find((layer) => layer.route?.path === path && layer.route.methods[method]).route.stack.at(-1).handle;
const response = () => ({ statusCode: 200, status(code) { this.statusCode = code; return this; }, json(body) { this.body = body; return this; } });
const query = (value) => ({ select() { return this; }, populate() { return this; }, lean: async () => value });
test('custom dish survives create and reload, can be cleared and is preserved by unrelated edits', async (t) => {
  let saved;
  t.mock.method(KitchenRecipe, 'find', () => query([]));
  t.mock.method(KitchenItem, 'find', () => query([]));
  t.mock.method(KitchenItem, 'create', async (payload) => { saved = new KitchenItem(payload).toObject(); return saved; });
  t.mock.method(KitchenItem, 'findById', () => ({ ...query(saved), then(resolve) { return Promise.resolve(saved).then(resolve); } }));
  t.mock.method(KitchenItem, 'findByIdAndUpdate', async (_id, changes) => { saved = { ...saved, ...changes }; return saved; });
  const created = response();
  await handler('/', 'post')({ body: { name: 'Paneer', customDish: '1', categories: '["Entrees"]' } }, created);
  assert.equal(created.statusCode, 201);
  assert.equal(created.body.customDish, true);
  assert.deepEqual(created.body.categories, ['Entrees']);
  for (const [body, expected] of [[{ description: 'Updated' }, true], [{ customDish: '0' }, false], [{ customDish: '1' }, true]]) {
    const res = response();
    await handler('/:id', 'patch')({ params: { id: String(saved._id) }, body }, res);
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.customDish, expected);
    assert.deepEqual(res.body.categories, ['Entrees']);
  }
  assert.equal(new KitchenItem({ name: 'Regular dish' }).customDish, false);
});
