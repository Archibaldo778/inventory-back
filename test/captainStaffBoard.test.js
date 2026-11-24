import test from 'node:test';
import assert from 'node:assert/strict';
import { canUseCaptainStaffBoard, captainStaffBoardRequest } from '../utils/captainStaffBoardAccess.js';
import { authorizeCaptainStaffBoard } from '../routes/captainStaffBoards.js';
import Event from '../models/Event.js';
import BarEvent from '../models/BarEvent.js';
import Deck from '../models/Deck.js';
import Page from '../models/Page.js';
import NowstaScheduleEntry from '../models/NowstaScheduleEntry.js';

const id = '507f1f77bcf86cd799439011';
const auth = { userId: id, role: 'captain', email: 'captain@example.com', permissions: { staffBoard: true } };
const request = (method, path, body = {}, query = {}) => ({ method, path, body, query, auth });

test('Staff Board permission is separate from inventory and restricted to captain roles', () => {
  assert.equal(canUseCaptainStaffBoard(auth), true);
  assert.equal(canUseCaptainStaffBoard({ ...auth, role: 'bar captain' }), true);
  assert.equal(canUseCaptainStaffBoard({ ...auth, permissions: { inventoryRead: true } }), false);
  assert.equal(canUseCaptainStaffBoard({ ...auth, role: 'event staff' }), false);
});

test('captain API allows only scoped Staff Board operations and revision-protected page saves', () => {
  for (const req of [request('GET', '/staff'), request('GET', `/events/${id}`), request('GET', '/decks', {}, { type: 'staff', eventId: id }), request('POST', '/decks', { type: 'staff', eventId: id }), request('POST', '/pages', { deckId: id }), request('PATCH', `/pages/${id}`, { expectedRevision: 3 }), request('GET', `/decks/${id}/sync-state`), request('DELETE', `/pages/${id}`)]) {
    assert.ok(captainStaffBoardRequest(req));
  }
  for (const req of [request('GET', '/events'), request('PATCH', `/events/${id}`), request('POST', '/staff'), request('GET', '/decks'), request('POST', '/decks', { type: 'decor', eventId: id }), request('PATCH', `/decks/${id}`, { type: 'kitchen' }), request('PATCH', `/pages/${id}`), request('POST', '/pages/upload-image'), request('GET', '/decks/summaries/event/' + id)]) {
    assert.equal(captainStaffBoardRequest(req), null);
  }
});

test('every board request checks permission, event assignment, board type and current Nowsta assignment', async () => {
  const originals = [Event.findById, BarEvent.exists, Deck.findById, Page.findById, NowstaScheduleEntry.findOne];
  let assigned = true;
  let type = 'staff';
  let nowsta = null;
  let schedule = null;
  const query = (value) => ({ select: () => ({ lean: async () => value }) });
  Event.findById = () => query({ _id: id, title: 'Assigned event', meta: { nowsta } });
  BarEvent.exists = async (filter) => {
    assert.equal(filter.linkedEventId, id);
    assert.equal(filter.assignedUserIds, auth.userId);
    return assigned;
  };
  Deck.findById = () => query({ _id: id, eventId: id, type });
  Page.findById = () => query({ _id: id, deckId: id });
  NowstaScheduleEntry.findOne = () => query(schedule);
  const run = async (req) => {
    let status = 200;
    let allowed = false;
    const res = { status(value) { status = value; return this; }, json() { return this; } };
    await authorizeCaptainStaffBoard(req, res, () => { allowed = true; });
    return { allowed, status };
  };
  const save = () => request('PATCH', `/pages/${id}`, { expectedRevision: 2, canvas: { images: [] } });
  try {
    assert.deepEqual(await run(save()), { allowed: true, status: 200 });
    assigned = false;
    assert.equal((await run(save())).status, 403);
    assigned = true;
    type = 'decor';
    assert.equal((await run(save())).status, 403);
    type = 'staff';
    assert.equal((await run({ ...save(), auth: { ...auth, permissions: { staffBoard: false } } })).status, 403);
    nowsta = { apiEventId: 'nowsta-1' };
    schedule = { shifts: [{ position: 'Captain', workers: [{ email: auth.email, status: 'confirmed' }] }] };
    assert.equal((await run(save())).allowed, true);
    schedule.shifts[0].workers[0].status = 'declined';
    assert.equal((await run(save())).status, 403);
    schedule = null;
    assert.equal((await run(save())).status, 403);
  } finally {
    [Event.findById, BarEvent.exists, Deck.findById, Page.findById, NowstaScheduleEntry.findOne] = originals;
  }
});

test('only access administrators can enable Staff Board; toggles persist and enter access audit', async () => {
  const { default: User } = await import('../models/Users.js');
  const { default: usersRouter } = await import('../routes/users.js');
  const original = User.findById;
  const user = { _id: id, username: 'Captain', email: 'captain@example.com', role: 'captain', permissions: { inventoryRead: true }, save: async () => {} };
  User.findById = () => ({ select: async () => user });
  const handler = usersRouter.stack.find(layer => layer.route?.path === '/:id' && layer.route.methods.patch).route.stack.at(-1).handle;
  const run = async (actor, value) => {
    let status;
    let body;
    await handler({ params: { id }, auth: actor, body: { permissions: { staffBoard: value } } }, {
      status(value) { status = value; return this; }, json(value) { body = value; return this; },
    });
    return { status, body };
  };
  try {
    assert.equal((await run({ ...auth, accessPermissions: { 'users.assignRoles': false } }, true)).status, 403);
    const admin = { role: 'admin', userId: '507f1f77bcf86cd799439012' };
    assert.equal((await run(admin, true)).status, 200);
    assert.equal(user.permissions.staffBoard, true);
    assert.equal(user.permissions.inventoryRead, true);
    assert.equal(user.accessAudit.at(-1).after.staffBoard, true);
    assert.equal((await run(admin, false)).status, 200);
    assert.equal(user.permissions.staffBoard, false);
    assert.equal((await run(admin, 'true')).status, 400);
  } finally { User.findById = original; }
});
