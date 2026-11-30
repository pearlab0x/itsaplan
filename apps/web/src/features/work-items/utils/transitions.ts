import type { Column } from '@/lib/api/endpoints/columns';
import type { Issue } from '@/lib/api/endpoints/issues';
import type { ProjectDetail } from '@/lib/api/endpoints/projects';

// Whether the viewer moves past the workflow: their role may edit it. The API makes the
// same call when it checks a move.
function bypassesWorkflow(project: ProjectDetail): boolean {
  const viewer = project.viewer;
  return (
    viewer != null &&
    (viewer.role === 'owner' || project.permissions?.workflow_config?.edit === true)
  );
}

// The columns an issue in `fromColumnId` may move to under the project's workflow, the
// current one included so a picker still shows where the issue is. A column with no
// list of next columns allows every move.
export function allowedColumns(project: ProjectDetail, fromColumnId: number): Column[] {
  const next = project.columns.find((c) => c.id === fromColumnId)?.nextColumnIds;
  if (!next || bypassesWorkflow(project)) return project.columns;
  return project.columns.filter((c) => c.id === fromColumnId || next.includes(c.id));
}

// Whether the workflow refuses moving any of the issues `ids` into `toColumnId`.
export function refusesMove(
  project: ProjectDetail,
  issues: Issue[],
  ids: number[],
  toColumnId: number,
): boolean {
  return ids.some((id) => {
    const from = issues.find((issue) => issue.id === id)?.columnId;
    return (
      from != null &&
      from !== toColumnId &&
      !allowedColumns(project, from).some((c) => c.id === toColumnId)
    );
  });
}
