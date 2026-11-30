import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { Issue } from '@/lib/api/endpoints/issues';
import type { ProjectDetail } from '@/lib/api/endpoints/projects';
import { allowedColumns, refusesMove } from './transitions';

// Todo leads only to In Progress; In Progress has no list, so it leads anywhere.
function project(role: 'owner' | 'member', editsWorkflow = false): ProjectDetail {
  return {
    viewer: { role },
    permissions: { workflow_config: { read: true, edit: editsWorkflow } },
    columns: [
      { id: 1, name: 'Todo', nextColumnIds: [2] },
      { id: 2, name: 'In Progress', nextColumnIds: null },
      { id: 3, name: 'Done', nextColumnIds: null },
    ],
  } as unknown as ProjectDetail;
}

const ids = (columns: { id: number }[]) => columns.map((c) => c.id);
const issues = [
  { id: 10, columnId: 1 },
  { id: 11, columnId: 2 },
] as Issue[];

describe('workflow transitions', () => {
  for (const { name, viewer, from, allowed } of [
    {
      name: 'a member from a column with a list',
      viewer: project('member'),
      from: 1,
      allowed: [1, 2],
    },
    {
      name: 'a member from a column without one',
      viewer: project('member'),
      from: 2,
      allowed: [1, 2, 3],
    },
    { name: 'an owner', viewer: project('owner'), from: 1, allowed: [1, 2, 3] },
    {
      name: 'a role that edits the workflow',
      viewer: project('member', true),
      from: 1,
      allowed: [1, 2, 3],
    },
  ]) {
    it(`offers ${name} the columns the workflow allows`, () => {
      assert.deepEqual(ids(allowedColumns(viewer, from)), allowed);
    });
  }

  for (const { name, moving, to, refused } of [
    { name: 'a move along the workflow', moving: [10], to: 2, refused: false },
    { name: 'a move off it', moving: [10], to: 3, refused: true },
    { name: 'a batch with one issue off it', moving: [11, 10], to: 3, refused: true },
    { name: 'a reorder inside the column', moving: [10], to: 1, refused: false },
  ]) {
    it(`${refused ? 'refuses' : 'allows'} ${name}`, () => {
      assert.equal(refusesMove(project('member'), issues, moving, to), refused);
    });
  }
});
