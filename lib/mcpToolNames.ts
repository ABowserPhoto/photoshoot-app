export const MCP_TOOL_NAMES = [
  "social_list_clients_and_profiles",
  "social_list_posts",
  "social_get_metrics",
  "social_update_post",
  "social_schedule_post",
  "social_queue_from_deliverables",
  "planner_list_tasks",
  "planner_list_assignees",
  "planner_create_task",
  "planner_update_task",
  "workflow_list_shoots",
  "workflow_get_shoot",
  "workflow_create_shoot",
  "workflow_update_shoot",
  "workflow_update_shoot_status",
] as const;

export type McpToolName = (typeof MCP_TOOL_NAMES)[number];
