import test from 'node:test';
import assert from 'node:assert/strict';
import { assistantEventSearchTerms, assistantSearchTerms, assistantSearchPattern, rankAssistantMatches, assistantInventoryResults } from '../utils/assistantSearch.js';
import router from '../routes/assistant.js';
import Event from '../models/Event.js';
import Product from '../models/Product.js';
import AssistantThread from '../models/AssistantThread.js';

const query = (value) => ({ select() { return this; }, limit() { return this; }, lean: async () => value });
test('event search handles full names, individual words and short names without conversational filler', () => {
  const events = [{ title: 'Blackrock Plans The Frick Collection Reception', date: '2026-11-04' }, { title: 'Frick Dinner', date: '2026-11-05' }, { title: 'WSJ Magazine', date: '2026-10-29' }];
  assert.deepEqual(assistantSearchTerms('найди ивент WSJ'), ['wsj']);
  assert.equal(rankAssistantMatches(events, assistantSearchTerms('find Blackrock Frick'), ['title'])[0], events[0]);
  assert.equal(rankAssistantMatches(events, assistantSearchTerms('Frick'), ['title']).length, 2);
  assert.equal(rankAssistantMatches(events, assistantSearchTerms('WSJ'), ['title'])[0], events[2]);
  assert.equal(new RegExp(assistantSearchPattern(['a+b']), 'i').test('a+b'), true);
  assert.deepEqual(assistantSearchTerms('покажи ивенты'), []);
});
test('exact product stays first including zero stock and similar items do not include unrelated categories', () => {
  const product = { _id: 'a', inventoryCode: 'OCC0001', category: 'Trays', quantity: 0 };
  const similar = { _id: 'b', category: 'Trays' };
  assert.deepEqual(assistantInventoryResults(product, [similar, product, { _id: 'c', category: 'Vases' }]), [product, similar]);
});
test('message route supplies real event results to AI, excludes unauthorized events and returns working event links', async (t) => {
  const own = { _id: '507f1f77bcf86cd799439001', title: 'Soros Family Dinner', date: '2026-11-04', managerId: 'Sam Rivers' };
  const other = { ...own, _id: '507f1f77bcf86cd799439002', title: 'Private Soros', managerId: 'Other Manager' };
  t.mock.method(Event, 'find', (filter) => { assert.ok(filter.$or.some((clause) => clause.title?.$regex.includes('soros'))); return query([other, own]); });
  t.mock.method(Product, 'find', () => query([]));
  t.mock.method(AssistantThread, 'findOne', () => query({ messages: [] }));
  t.mock.method(AssistantThread, 'findOneAndUpdate', async (_filter, update) => ({ messages: update.$push.messages.$each }));
  const oldKey = process.env.OPENAI_API_KEY; process.env.OPENAI_API_KEY = 'test';
  t.after(() => { if (oldKey === undefined) delete process.env.OPENAI_API_KEY; else process.env.OPENAI_API_KEY = oldKey; });
  t.mock.method(globalThis, 'fetch', async (_url, options) => {
    const input = JSON.parse(JSON.parse(options.body).input);
    assert.deepEqual(input.eventCandidates.map((event) => event.id), [own._id]);
    return { ok: true, json: async () => ({ output_text: JSON.stringify({ reply: 'Found Blackrock Frick', siteIssue: { detected: false }, uiAction: { kind: 'none' } }) }) };
  });
  const handler = router.stack.find((layer) => layer.route?.path === '/messages').route.stack.at(-1).handle;
  const res = { status(code) { this.statusCode = code; return this; }, json(body) { this.body = body; return this; } };
  await handler({ body: { message: 'найди ивент соросов' }, auth: { userId: 'test', username: 'Sam Rivers', email: 'sam@example.test', role: 'manager' } }, res);
  assert.equal(res.statusCode, undefined);
  assert.deepEqual(res.body.eventMatches, [{ id: own._id, title: own.title, date: own.date }]);
});

test('an OCC stock question opens the correct inventory with the exact zero-stock item and similar products', async (t) => {
  const selected = { _id: 'a', name: 'Silver tray', inventoryCode: 'OCC0001', inventoryType: 'disposable', quantity: 0, category: 'Trays' };
  const similar = { ...selected, _id: 'b', name: 'Gold tray', inventoryCode: 'OCC0002', quantity: 5 };
  t.mock.method(Event, 'find', () => query([]));
  t.mock.method(Product, 'find', (filter) => query(filter.$and?.some((part) => part.inventoryCode) ? [selected] : [similar, selected]));
  t.mock.method(AssistantThread, 'findOne', () => query({ messages: [] }));
  t.mock.method(AssistantThread, 'findOneAndUpdate', async (_filter, update) => ({ messages: update.$push.messages.$each }));
  const oldKey = process.env.OPENAI_API_KEY; process.env.OPENAI_API_KEY = 'test';
  t.after(() => { if (oldKey === undefined) delete process.env.OPENAI_API_KEY; else process.env.OPENAI_API_KEY = oldKey; });
  t.mock.method(globalThis, 'fetch', async (_url, options) => {
    const input = JSON.parse(JSON.parse(options.body).input);
    assert.equal(input.inventoryCandidates[0].inventoryCode, 'OCC0001');
    assert.equal(input.inventoryCandidates[0].available, 0);
    return { ok: true, json: async () => ({ output_text: JSON.stringify({ reply: 'Total on hand: 0', siteIssue: { detected: false }, uiAction: { kind: 'none' } }) }) };
  });
  const handler = router.stack.find((layer) => layer.route?.path === '/messages').route.stack.at(-1).handle;
  const res = { status(code) { this.statusCode = code; return this; }, json(body) { this.body = body; return this; } };
  await handler({ body: { message: 'сколько есть OCC0001?' }, auth: { userId: 'test', role: 'admin' } }, res);
  assert.equal(res.statusCode, undefined);
  assert.deepEqual(res.body.uiAction, { kind: 'open_inventory', inventoryType: 'disposable', codes: ['OCC0001', 'OCC0002'], query: '' });
});


test('Russian surname questions find English event titles, including inflected family names', () => {
  const events = [{ title: 'Soros Family Dinner', date: '2026-12-04' }, { title: 'Soros Reception', date: '2026-11-01' }, { title: 'Unrelated Dinner', date: '2026-12-05' }];
  for (const message of ['найди ивент соросов', 'покажи событие Сороса', 'найди Soros', 'найди сорос']) {
    const terms = assistantEventSearchTerms(message);
    const query = new RegExp(assistantSearchPattern(terms), 'i');
    const databaseMatches = events.filter((event) => query.test(event.title));
    assert.deepEqual(rankAssistantMatches(databaseMatches, terms, ['title']), events.slice(0, 2), message);
  }
  assert.ok(assistantEventSearchTerms('найди ивент романов').includes('romanov'), 'do not discard the real surname ending');
  assert.ok(assistantEventSearchTerms('найди ивент лоро пиана').includes('loro'));
  assert.ok(assistantEventSearchTerms('найди ивент лоро пиана').includes('piana'));
  assert.deepEqual(assistantEventSearchTerms('find WSJ'), ['wsj']);
  assert.deepEqual(assistantEventSearchTerms('найди ивент'), []);
});
