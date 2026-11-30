import { describe, it, expect, beforeEach } from 'bun:test';
import { authedApi, type Api, createProject } from '#tests/helpers/app';
import { signUpTestUser } from '#tests/helpers/auth';
import { resetDb } from '#tests/helpers/db';

// The project's workflow: a column's nextColumnIds lists the columns an issue in it may
// move to next. A column without a list allows every move. A move the workflow does not
// allow is refused with 409 / transition_not_allowed, unless the member's role may edit
// the workflow (workflow_config), and an automation leaves the issue where it is.

async function setupProject() {
  const owner = await signUpTestUser();
  const asOwner = authedApi(owner.cookie);
  await createProject(asOwner, { key: 'MKT', name: 'Marketing' });
  const member = await signUpTestUser();
  const invite = await asOwner
    .projects({ projectKey: 'MKT' })
    .invites.post({ email: member.email, role: 'member' });
  const asMember = authedApi(member.cookie);
  await asMember.invites({ token: invite.data!.token }).accept.post();
  return { asOwner, asMember };
}

async function columnByName(client: Api, name: string, projectKey = 'MKT') {
  const view = await client.projects({ projectKey }).get();
  return view.data!.columns.find((c) => c.name === name)!;
}

function setNext(client: Api, columnId: number, nextColumnIds: number[] | null) {
  return client.projects({ projectKey: 'MKT' }).columns({ columnId }).patch({ nextColumnIds });
}

function createIssue(client: Api, columnId: number, title = 'Task') {
  return client.projects({ projectKey: 'MKT' }).issues.post({ columnId, title });
}

describe('column transitions', () => {
  beforeEach(async () => {
    await resetDb();
  });

  describe('configuration', () => {
    it('allows every move until a list is set, and keeps the list as set', async () => {
      const { asOwner } = await setupProject();
      const todo = await columnByName(asOwner, 'Todo');
      const progress = await columnByName(asOwner, 'In Progress');
      expect(todo.nextColumnIds).toBeNull();

      const set = await setNext(asOwner, todo.id, [progress.id, progress.id]);
      expect(set.data?.nextColumnIds).toEqual([progress.id]);
      const cleared = await setNext(asOwner, todo.id, null);
      expect(cleared.data?.nextColumnIds).toBeNull();
    });

    it("refuses another project's column", async () => {
      const { asOwner } = await setupProject();
      await createProject(asOwner, { key: 'OPS', name: 'Operations' });
      const todo = await columnByName(asOwner, 'Todo');
      const foreign = await columnByName(asOwner, 'In Progress', 'OPS');

      const res = await setNext(asOwner, todo.id, [foreign.id]);
      expect(res.status).toBe(400);
    });

    it('takes a deleted column out of every list', async () => {
      const { asOwner } = await setupProject();
      const todo = await columnByName(asOwner, 'Todo');
      const progress = await columnByName(asOwner, 'In Progress');
      const review = await asOwner
        .projects({ projectKey: 'MKT' })
        .columns.post({ name: 'Review', stateType: 'started' });
      await setNext(asOwner, todo.id, [progress.id, review.data!.id]);

      await asOwner
        .projects({ projectKey: 'MKT' })
        .columns({ columnId: review.data!.id })
        .delete({ mode: 'delete' });

      expect((await columnByName(asOwner, 'Todo')).nextColumnIds).toEqual([progress.id]);
    });

    it('survives a project copy with the copied columns', async () => {
      const { asOwner } = await setupProject();
      const todo = await columnByName(asOwner, 'Todo');
      const progress = await columnByName(asOwner, 'In Progress');
      await setNext(asOwner, todo.id, [progress.id]);

      const copy = await asOwner
        .projects({ projectKey: 'MKT' })
        .copy.post({ key: 'COPY', name: 'Copy' });
      expect(copy.status).toBe(201);

      const copiedTodo = await columnByName(asOwner, 'Todo', 'COPY');
      const copiedProgress = await columnByName(asOwner, 'In Progress', 'COPY');
      expect(copiedTodo.nextColumnIds).toEqual([copiedProgress.id]);
    });
  });

  describe('moves', () => {
    it.each([
      { case: 'a member along the workflow', mover: 'member', to: 'In Progress', status: 200 },
      { case: 'a member off the workflow', mover: 'member', to: 'Done', status: 409 },
      { case: 'an owner off the workflow', mover: 'owner', to: 'Done', status: 200 },
    ] as const)('lets $case through or refuses it', async ({ mover, to, status }) => {
      const { asOwner, asMember } = await setupProject();
      const todo = await columnByName(asOwner, 'Todo');
      const progress = await columnByName(asOwner, 'In Progress');
      const target = await columnByName(asOwner, to);
      await setNext(asOwner, todo.id, [progress.id]);
      const issue = (await createIssue(asOwner, todo.id)).data!;

      const client = mover === 'owner' ? asOwner : asMember;
      const res = await client.issues({ issueId: issue.id }).patch({ columnId: target.id });

      expect(res.status).toBe(status);
      if (status === 409) {
        expect(res.error?.value).toMatchObject({
          code: 'transition_not_allowed',
          columnId: target.id,
        });
      }
    });

    it('lets a member move anywhere from a column with no list', async () => {
      const { asOwner, asMember } = await setupProject();
      const todo = await columnByName(asOwner, 'Todo');
      const done = await columnByName(asOwner, 'Done');
      const progress = await columnByName(asOwner, 'In Progress');
      await setNext(asOwner, progress.id, [done.id]);
      const issue = (await createIssue(asOwner, todo.id)).data!;

      const res = await asMember.issues({ issueId: issue.id }).patch({ columnId: done.id });
      expect(res.status).toBe(200);
    });

    it("refuses a member's whole batch when one issue may not make the move", async () => {
      const { asOwner, asMember } = await setupProject();
      const todo = await columnByName(asOwner, 'Todo');
      const progress = await columnByName(asOwner, 'In Progress');
      const done = await columnByName(asOwner, 'Done');
      await setNext(asOwner, todo.id, [progress.id]);
      const ids = [
        (await createIssue(asOwner, progress.id)).data!.id,
        (await createIssue(asOwner, todo.id)).data!.id,
      ];

      const res = await asMember
        .projects({ projectKey: 'MKT' })
        .issues.bulk.patch({ ids, patch: { columnId: done.id } });

      expect(res.status).toBe(409);
      const columns = await Promise.all(
        ids.map(async (id) => (await asOwner.issues({ issueId: id }).get()).data!.columnId),
      );
      expect(columns).toEqual([progress.id, todo.id]);
    });

    // The automation acts as the member who moved the parent, so the member's workflow applies.
    it('leaves a subtask put when the workflow does not lead its automation', async () => {
      const { asOwner, asMember } = await setupProject();
      const todo = await columnByName(asOwner, 'Todo');
      const progress = await columnByName(asOwner, 'In Progress');
      const done = await columnByName(asOwner, 'Done');
      await asOwner
        .projects({ projectKey: 'MKT' })
        .settings.subtasks.patch({ completeParent: false, closeSubtasks: true });
      const parent = (await createIssue(asOwner, progress.id, 'Parent')).data!;
      const sub = await asOwner
        .projects({ projectKey: 'MKT' })
        .issues.post({ columnId: todo.id, title: 'Sub', parentId: parent.id });
      await setNext(asOwner, todo.id, [progress.id]);

      const moved = await asMember.issues({ issueId: parent.id }).patch({ columnId: done.id });

      expect(moved.status).toBe(200);
      expect((await asOwner.issues({ issueId: sub.data!.id }).get()).data?.columnId).toBe(todo.id);
    });
  });
});
