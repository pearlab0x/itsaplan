import {
  db,
  project,
  projectColumn,
  issue,
  issueLabel,
  issueFieldValue,
  issueFieldOption,
} from '@repo/db';
import { and, eq, inArray, isNull, sql } from 'drizzle-orm';
import { HttpError } from '#shared/lib';
import { hasPermission } from '#shared/permissions';
import {
  assertAssignableMember,
  getAssignmentEligibility,
  getMemberContext,
} from '#modules/members/service';
import { recordActivityForIssues, statusSide } from '#modules/issues/activity';
import { getIssues } from '#modules/issues/service';
import { emitIssueEvents, issuePayloads } from '#modules/issues/webhook-payload';
import { emitWebhookEvents, projectEventWanted } from '#modules/webhooks/emit';
import { recordStatusChange } from '#modules/issues/status-history';
import { hasUnfinishedStatusRuns, queueStatusRuns } from '#modules/agents/schedules/issue-runs';
import { pushLinkedIssueState } from '#modules/git/issue-sync';
import { deleteThreadsWhere } from '#modules/agents/core/runtime/memory';

export interface ColumnRow {
  id: number;
  projectId: number;
  name: string;
  stateType: string;
  color: string;
  position: number;
  wipLimit: number | null;
  wipMode: string;
  autoAssignUserId: string | null;
  nextColumnIds: number[] | null;
}

function mapColumn(row: typeof projectColumn.$inferSelect): ColumnRow {
  return {
    id: row.id,
    projectId: row.projectId,
    name: row.name,
    stateType: row.stateType,
    color: row.color,
    position: row.position,
    wipLimit: row.wipLimit,
    wipMode: row.wipMode,
    autoAssignUserId: row.autoAssignUserId,
    nextColumnIds: row.nextColumnIds,
  };
}

export async function columnAutoAssignee(
  projectId: number,
  columnId: number,
): Promise<string | null> {
  const [row] = await db
    .select({ userId: projectColumn.autoAssignUserId })
    .from(projectColumn)
    .where(and(eq(projectColumn.id, columnId), eq(projectColumn.projectId, projectId)));
  if (!row?.userId) return null;
  return (await getAssignmentEligibility(projectId, row.userId)) === 'assignable'
    ? row.userId
    : null;
}

export const WIP_LIMIT_EXCEEDED = 'wip_limit_exceeded';

// The error for `incoming` issues entering a column that is at its work-in-progress
// limit, or null when they fit. Only an enforced limit ('hard') refuses; a soft one
// just drives the board's warning treatment. `incoming` is how many issues the write
// carries — a board drag can move a whole selection at once.
//
// Returned rather than thrown because the callers differ: a write a user asked for
// fails with it, while an automation moving issues on its own (subtask rules, a
// merged pull request) leaves the issue where it is instead of failing the action
// that set it off.
//
// The count and the write are separate statements, so two simultaneous moves can
// both pass and leave the column one over. That is left as is: a column over its
// limit is a state the board already has to render (a limit lowered under the
// current count does the same), and locking the column on every drag would cost
// more than the overshoot.
export async function wipLimitBreach(columnId: number, incoming = 1): Promise<HttpError | null> {
  const [column] = await db
    .select({
      name: projectColumn.name,
      limit: projectColumn.wipLimit,
      mode: projectColumn.wipMode,
    })
    .from(projectColumn)
    .where(eq(projectColumn.id, columnId));
  if (!column || column.limit == null || column.mode !== 'hard') return null;

  // Archived issues are off the board, so they do not occupy the column.
  const [{ count }] = await db
    .select({ count: sql<number>`count(*)::int` })
    .from(issue)
    .where(and(eq(issue.columnId, columnId), isNull(issue.archivedAt)));
  if (count + incoming <= column.limit) return null;

  return new HttpError(
    409,
    `Column "${column.name}" is at its WIP limit of ${column.limit}`,
    WIP_LIMIT_EXCEEDED,
  );
}

// The same check for a write that must fail rather than skip.
export async function assertWipLimit(columnId: number, incoming = 1): Promise<void> {
  const breach = await wipLimitBreach(columnId, incoming);
  if (breach) throw breach;
}

// The columns an issue in this one may move to next, or null when the workflow
// allows every move.
export async function nextColumnIdsOf(columnId: number): Promise<number[] | null> {
  const [row] = await db
    .select({ next: projectColumn.nextColumnIds })
    .from(projectColumn)
    .where(eq(projectColumn.id, columnId));
  return row?.next ?? null;
}

export const TRANSITION_NOT_ALLOWED = 'transition_not_allowed';

// The error for a move the project's workflow does not allow, or null when it does.
// A column with no list of next columns allows every move, and so does a member whose
// role may edit the workflow (workflow_config), as a workflow admin can in Jira.
// Returned rather than thrown for the same reason as wipLimitBreach.
export async function transitionBreach(
  projectId: number,
  fromColumnId: number,
  toColumnId: number,
  actorUserId: string | null,
): Promise<HttpError | null> {
  const columns = await db
    .select({ id: projectColumn.id, name: projectColumn.name, next: projectColumn.nextColumnIds })
    .from(projectColumn)
    .where(inArray(projectColumn.id, [fromColumnId, toColumnId]));
  const from = columns.find((c) => c.id === fromColumnId);
  if (!from?.next || from.next.includes(toColumnId)) return null;
  const member = actorUserId ? await getMemberContext(projectId, actorUserId) : null;
  if (member && hasPermission(member.permissions, 'workflow_config', 'edit')) return null;
  const to = columns.find((c) => c.id === toColumnId);
  return new HttpError(
    409,
    `The workflow does not allow a move from "${from.name}" to "${to?.name}"`,
    TRANSITION_NOT_ALLOWED,
    undefined,
    { columnId: toColumnId },
  );
}

// The next columns a write sets, once each, all of them columns of the project.
async function projectColumnIds(
  projectId: number,
  ids: number[] | null | undefined,
): Promise<number[] | null | undefined> {
  if (!ids) return ids;
  const unique = [...new Set(ids)];
  if (unique.length === 0) return unique;
  const rows = await db
    .select({ id: projectColumn.id })
    .from(projectColumn)
    .where(and(eq(projectColumn.projectId, projectId), inArray(projectColumn.id, unique)));
  if (rows.length !== unique.length)
    throw new HttpError(400, 'Next columns must be columns of the same project');
  return unique;
}

// The work items view's left-to-right order: sorting by state type before position
// keeps a newly added column next to the others of its type rather than at the end.
const STATE_TYPE_ORDER = sql`CASE ${projectColumn.stateType}
    WHEN 'backlog' THEN 0
    WHEN 'unstarted' THEN 1
    WHEN 'started' THEN 2
    WHEN 'completed' THEN 3
    WHEN 'canceled' THEN 4
    ELSE 5
  END`;

export async function listColumns(projectId: number): Promise<ColumnRow[]> {
  const rows = await db
    .select()
    .from(projectColumn)
    .where(eq(projectColumn.projectId, projectId))
    .orderBy(STATE_TYPE_ORDER, projectColumn.position);
  return rows.map(mapColumn);
}

export async function createColumn(input: {
  projectId: number;
  name: string;
  stateType: string;
  color?: string;
  wipLimit?: number | null;
  wipMode?: string;
  autoAssignUserId?: string | null;
  nextColumnIds?: number[] | null;
}): Promise<ColumnRow> {
  await assertAssignableMember(input.projectId, input.autoAssignUserId, undefined, 'Auto-assignee');
  const nextColumnIds = await projectColumnIds(input.projectId, input.nextColumnIds);
  const [{ pos }] = await db
    .select({ pos: sql<number>`COALESCE(MAX(${projectColumn.position}), -1) + 1` })
    .from(projectColumn)
    .where(eq(projectColumn.projectId, input.projectId));
  const [row] = await db
    .insert(projectColumn)
    .values({
      projectId: input.projectId,
      name: input.name,
      stateType: input.stateType,
      color: input.color ?? '#6b7280',
      position: Number(pos),
      wipLimit: input.wipLimit ?? null,
      wipMode: input.wipMode ?? 'soft',
      autoAssignUserId: input.autoAssignUserId ?? null,
      nextColumnIds: nextColumnIds ?? null,
    })
    .returning();
  return mapColumn(row);
}

async function getColumnById(id: number): Promise<ColumnRow | null> {
  const rows = await db.select().from(projectColumn).where(eq(projectColumn.id, id));
  return rows[0] ? mapColumn(rows[0]) : null;
}

// Scoped to projectId so a column id from another project resolves to null (the
// route turns that into a 404), never a cross-project edit.
export async function updateColumn(
  id: number,
  projectId: number,
  patch: {
    name?: string;
    color?: string;
    stateType?: string;
    // null clears the limit; absent leaves it as it is.
    wipLimit?: number | null;
    wipMode?: string;
    // null clears the automatic assignment; absent leaves it as it is.
    autoAssignUserId?: string | null;
    // null allows every move again; absent leaves the list as it is.
    nextColumnIds?: number[] | null;
  },
): Promise<ColumnRow | null> {
  const scope = and(eq(projectColumn.id, id), eq(projectColumn.projectId, projectId));
  if (patch.autoAssignUserId) {
    const [current] = await db
      .select({ userId: projectColumn.autoAssignUserId })
      .from(projectColumn)
      .where(scope);
    await assertAssignableMember(
      projectId,
      patch.autoAssignUserId,
      current?.userId ?? null,
      'Auto-assignee',
    );
  }
  const set: Partial<typeof projectColumn.$inferInsert> = {};
  if (patch.name !== undefined) set.name = patch.name;
  if (patch.color !== undefined) set.color = patch.color;
  if (patch.stateType !== undefined) set.stateType = patch.stateType;
  if (patch.wipLimit !== undefined) set.wipLimit = patch.wipLimit;
  if (patch.wipMode !== undefined) set.wipMode = patch.wipMode;
  if (patch.autoAssignUserId !== undefined) set.autoAssignUserId = patch.autoAssignUserId;
  if (patch.nextColumnIds !== undefined)
    set.nextColumnIds = await projectColumnIds(projectId, patch.nextColumnIds);
  if (Object.keys(set).length === 0) {
    const rows = await db.select().from(projectColumn).where(scope);
    return rows[0] ? mapColumn(rows[0]) : null;
  }
  const [row] = await db.update(projectColumn).set(set).where(scope).returning();
  return row ? mapColumn(row) : null;
}

// Any column missing from orderedIds is appended in its current order. The two-pass
// update — shift every position out of range, then assign 0..n-1 — keeps the
// UNIQUE(project_id, position) constraint from seeing a transient duplicate.
export async function reorderColumns(projectId: number, orderedIds: number[]): Promise<void> {
  const existing = await listColumns(projectId);
  const known = new Set(existing.map((c) => c.id));
  const finalOrder = orderedIds.filter((id) => known.has(id));
  for (const c of existing) if (!finalOrder.includes(c.id)) finalOrder.push(c.id);

  await db.transaction(async (tx) => {
    await tx
      .update(projectColumn)
      .set({ position: sql`${projectColumn.position} + 1000000` })
      .where(eq(projectColumn.projectId, projectId));
    for (const [index, id] of finalOrder.entries()) {
      await tx
        .update(projectColumn)
        .set({ position: index })
        .where(and(eq(projectColumn.id, id), eq(projectColumn.projectId, projectId)));
    }
  });
}

export type DeleteColumnOptions = { mode: 'move'; targetColumnId: number } | { mode: 'delete' };

// Keep one backlog column per project. The column and its issues go in one
// transaction so neither is left half-deleted.
export async function deleteColumn(
  columnId: number,
  projectId: number,
  opts: DeleteColumnOptions,
  actorUserId?: string | null,
): Promise<void> {
  const column = await getColumnById(columnId);
  if (!column || column.projectId !== projectId)
    throw new HttpError(404, `Column ${columnId} not found`);
  if (await hasUnfinishedStatusRuns(columnId)) {
    throw new HttpError(
      409,
      'Agent schedules of this column have runs in progress. End them or wait for them to finish first',
    );
  }

  let target: ColumnRow | null = null;
  if (opts.mode === 'move') {
    target = await getColumnById(opts.targetColumnId);
    if (!target || target.projectId !== column.projectId)
      throw new HttpError(400, 'Target column must belong to the same project');
    if (target.id === column.id)
      throw new HttpError(400, 'Target column must differ from the deleted column');
  }

  // Built before the transaction: the payloads name the column, which it deletes.
  let deletedPayloads: unknown[] = [];
  if (opts.mode === 'delete' && (await projectEventWanted(projectId, 'issue.deleted'))) {
    const rows = await db.select({ id: issue.id }).from(issue).where(eq(issue.columnId, columnId));
    deletedPayloads = await issuePayloads(await getIssues(rows.map((r) => r.id)));
  }

  const columnIssueIds = await db.transaction(async (tx) => {
    if (column.stateType === 'backlog') {
      // Serialize backlog deletions so concurrent requests cannot remove the last two.
      await tx
        .select({ id: project.id })
        .from(project)
        .where(eq(project.id, projectId))
        .for('update');
      const [{ count }] = await tx
        .select({ count: sql<number>`count(*)::int` })
        .from(projectColumn)
        .where(and(eq(projectColumn.projectId, projectId), eq(projectColumn.stateType, 'backlog')));
      if (count <= 1) throw new HttpError(400, 'The last backlog column cannot be deleted');
    }

    let rows: { id: number }[];
    if (opts.mode === 'move') {
      // Neither the WIP limit nor the closed-checklist rule is checked: a column with
      // many issues could then never be deleted.
      rows = await tx
        .update(issue)
        .set({ columnId: opts.targetColumnId, updatedAt: sql`now()` })
        .where(eq(issue.columnId, columnId))
        .returning({ id: issue.id });
    } else {
      const issueIds = tx.select({ id: issue.id }).from(issue).where(eq(issue.columnId, columnId));
      await tx.delete(issueFieldOption).where(inArray(issueFieldOption.issueId, issueIds));
      await tx.delete(issueFieldValue).where(inArray(issueFieldValue.issueId, issueIds));
      await tx.delete(issueLabel).where(inArray(issueLabel.issueId, issueIds));
      rows = await tx.delete(issue).where(eq(issue.columnId, columnId)).returning({ id: issue.id });
    }
    await tx.delete(projectColumn).where(eq(projectColumn.id, columnId));
    // No other column's workflow may still lead to it.
    await tx
      .update(projectColumn)
      .set({ nextColumnIds: sql`array_remove(${projectColumn.nextColumnIds}, ${columnId})` })
      .where(
        and(
          eq(projectColumn.projectId, projectId),
          sql`${columnId} = ANY(${projectColumn.nextColumnIds})`,
        ),
      );
    return rows.map((r) => r.id);
  });

  if (target) {
    await recordStatusChange(columnIssueIds, target.id);
    await recordActivityForIssues(
      columnIssueIds,
      { action: 'status', from: statusSide(column), to: statusSide(target) },
      actorUserId,
    );
    const moved = () => getIssues(columnIssueIds);
    await emitIssueEvents(projectId, 'issue.updated', moved, actorUserId);
    await emitIssueEvents(projectId, 'issue.state_changed', moved, actorUserId);
    await queueStatusRuns(columnIssueIds, target.id, actorUserId);
    for (const issueId of columnIssueIds) await pushLinkedIssueState(issueId, target.id);
  } else {
    for (const issueId of columnIssueIds) await deleteThreadsWhere({ issueId });
    await emitWebhookEvents(projectId, 'issue.deleted', async () => deletedPayloads, actorUserId);
  }
}
