import test from 'node:test';
import assert from 'node:assert/strict';
import { serializeAccessProfile } from '../utils/accessRolePolicy.js';

test('access profile reports current individual permissions separately from role permissions', () => {
  const auth = { role: 'bar captain', accessPermissions: { 'events.view': false }, permissions: { staffBoard: true, inventoryRead: true, privateValue: 'hidden' } };
  const profile = serializeAccessProfile(auth);
  assert.deepEqual(profile.accountPermissions, { staffBoard: true, inventoryRead: true });
  assert.deepEqual(profile.permissions, { 'events.view': false });
  auth.permissions.staffBoard = false;
  assert.equal(serializeAccessProfile(auth).accountPermissions.staffBoard, false);
  assert.deepEqual(serializeAccessProfile({}).accountPermissions, { staffBoard: false, inventoryRead: false });
});
