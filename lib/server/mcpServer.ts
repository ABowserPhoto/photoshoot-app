import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";

import { MOODBOARD_ELEMENT_TYPES } from "@/lib/moodboardElementDefaults";
import { redactSecrets } from "@/lib/mcpRedact";
import {
  moodboardCreateBoard,
  moodboardCreateElement,
  moodboardGetBoard,
  moodboardListBoards,
  moodboardUpdateBoard,
  moodboardUpdateElement,
} from "@/lib/server/mcpMoodboard";
import {
  notesCreateNote,
  notesCreateNotebook,
  notesGetNote,
  notesListNotebooks,
  notesListNotes,
  notesUpdateNote,
  notesUpdateNotebook,
} from "@/lib/server/mcpNotes";
import {
  plannerCreateTask,
  plannerListAssignees,
  plannerListTasks,
  plannerUpdateTask,
} from "@/lib/server/mcpPlanner";
import { NOTEBOOK_ACCESS_LEVELS } from "@/lib/server/notesSupabase";
import {
  socialGetMetrics,
  socialListClientsAndProfiles,
  socialListPosts,
  socialQueueFromDeliverables,
  socialSchedulePost,
  socialUpdatePost,
} from "@/lib/server/mcpSocial";
import {
  workflowCreateShoot,
  workflowGetShoot,
  workflowListShoots,
  workflowUpdateShoot,
  workflowUpdateShootStatus,
} from "@/lib/server/mcpWorkflow";
import { createServiceRoleClient } from "@/lib/server/supabaseServer";

type ToolOk = { ok: true; data: unknown };
type ToolErr = { ok: false; error: string };

function jsonResult(data: unknown) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify(redactSecrets(data), null, 2) }],
  };
}

function errorResult(message: string) {
  return {
    isError: true as const,
    content: [{ type: "text" as const, text: message }],
  };
}

async function withServiceClient<T extends ToolOk | ToolErr>(
  run: (supabase: NonNullable<ReturnType<typeof createServiceRoleClient>>) => Promise<T>
) {
  const supabase = createServiceRoleClient();
  if (!supabase) {
    return errorResult("Database is not configured. SUPABASE_SERVICE_ROLE_KEY is required.");
  }
  try {
    const result = await run(supabase);
    if (!result.ok) {
      return errorResult(result.error);
    }
    return jsonResult(result.data);
  } catch (error) {
    return errorResult(error instanceof Error ? error.message : "MCP tool failed.");
  }
}

const optionalString = z.string().trim().min(1).optional();
const optionalLimit = z.number().int().min(1).max(200).optional();
const accessLevelSchema = z.enum(NOTEBOOK_ACCESS_LEVELS);
const elementTypeSchema = z.enum(MOODBOARD_ELEMENT_TYPES);
const nullableId = z.string().trim().min(1).nullable().optional();
const contentSchema = z.record(z.string(), z.unknown());

export function createWorkflowMcpServer(): McpServer {
  const server = new McpServer({
    name: "photoshoot-workflow-mcp",
    version: "1.0.0",
  });

  server.registerTool(
    "social_list_clients_and_profiles",
    {
      description:
        "List social_clients, sanitized social_profiles (no token fields), connected Instagram/LinkedIn handles and names, and social_rules.",
      inputSchema: z.object({}).strict(),
    },
    async () => withServiceClient((supabase) => socialListClientsAndProfiles(supabase))
  );

  server.registerTool(
    "social_list_posts",
    {
      description:
        "List social_posts with optional clientId, profileId, status, from, to, and limit (default 50, max 200).",
      inputSchema: z
        .object({
          clientId: optionalString,
          profileId: optionalString,
          status: optionalString,
          from: optionalString,
          to: optionalString,
          limit: optionalLimit,
        })
        .strict(),
    },
    async (input) => withServiceClient((supabase) => socialListPosts(supabase, input))
  );

  server.registerTool(
    "social_get_metrics",
    {
      description:
        "Read cached social_metric_snapshots and cached post engagement for a client. Does not call live platform APIs.",
      inputSchema: z
        .object({
          clientId: z.string().trim().min(1),
          profileId: optionalString,
        })
        .strict(),
    },
    async (input) => withServiceClient((supabase) => socialGetMetrics(supabase, input))
  );

  server.registerTool(
    "social_update_post",
    {
      description:
        "Update caption, post_type (FEED | REEL | STORY), absolute_index, or is_custom_schedule on a non-published post. Does not publish.",
      inputSchema: z
        .object({
          postId: z.string().trim().min(1),
          caption: z.string().nullable().optional(),
          postType: z.enum(["FEED", "REEL", "STORY"]).optional(),
          absoluteIndex: z.number().int().min(0).optional(),
          isCustomSchedule: z.boolean().optional(),
        })
        .strict(),
    },
    async (input) => withServiceClient((supabase) => socialUpdatePost(supabase, input))
  );

  server.registerTool(
    "social_schedule_post",
    {
      description:
        "Schedule, reschedule, or unschedule a post. Pass scheduled_at null to unschedule back to pending. Reuses scheduler date and media validation, including local vs Meta native schedule.",
      inputSchema: z
        .object({
          postId: z.string().trim().min(1),
          scheduledAt: z.string().nullable(),
          caption: z.string().nullable().optional(),
          absoluteIndex: z.number().int().min(0).optional(),
          isCustomSchedule: z.boolean().optional(),
          postType: z.enum(["FEED", "REEL", "STORY"]).optional(),
        })
        .strict(),
    },
    async (input) => withServiceClient((supabase) => socialSchedulePost(supabase, input))
  );

  server.registerTool(
    "social_queue_from_deliverables",
    {
      description:
        "Queue already-uploaded social_media storage URLs onto the category-mapped social grid via queueDeliverablesToSocialGrid.",
      inputSchema: z
        .object({
          taskId: z.string().trim().min(1),
          photoshootType: z.string(),
          clientName: z.string(),
          shootLocation: z.string(),
          bookingTitle: z.string().optional(),
          fileUrls: z.array(z.string()),
        })
        .strict(),
    },
    async (input) => withServiceClient((supabase) => socialQueueFromDeliverables(supabase, input))
  );

  server.registerTool(
    "planner_list_tasks",
    {
      description:
        "List studio_tasks with optional status, assigneeId, photoshootId, includeTemplates (default false), includeCompleted (default true), search, and limit.",
      inputSchema: z
        .object({
          status: optionalString,
          assigneeId: optionalString,
          photoshootId: optionalString,
          includeTemplates: z.boolean().optional(),
          includeCompleted: z.boolean().optional(),
          search: optionalString,
          limit: optionalLimit,
        })
        .strict(),
    },
    async (input) => withServiceClient((supabase) => plannerListTasks(supabase, input))
  );

  server.registerTool(
    "planner_list_assignees",
    {
      description:
        "List staff-only Studio Planner assignees. Client logins and archived profiles are excluded.",
      inputSchema: z.object({}).strict(),
    },
    async () => withServiceClient((supabase) => plannerListAssignees(supabase))
  );

  server.registerTool(
    "planner_create_task",
    {
      description:
        "Create a studio_tasks row. assigned_to and assigned_users must be staff accounts. Optionally attach standard subtasks.",
      inputSchema: z
        .object({
          title: z.string().optional(),
          description: z.string().optional(),
          status: z.string().optional(),
          assignedTo: z.string().nullable().optional(),
          assignedUsers: z
            .array(
              z.object({
                id: z.string(),
                name: z.string(),
                avatar: z.string().optional(),
              })
            )
            .optional(),
          dueDate: z.string().nullable().optional(),
          label: z.string().nullable().optional(),
          recurringType: z.string().nullable().optional(),
          clientName: z.string().nullable().optional(),
          photoshootId: z.string().nullable().optional(),
          attachStandardSubtasks: z.boolean().optional(),
        })
        .strict(),
    },
    async (input) => withServiceClient((supabase) => plannerCreateTask(supabase, input))
  );

  server.registerTool(
    "planner_update_task",
    {
      description:
        "Update a studio_tasks row. Staff-only assignee validation is enforced. Pausing or completing a running task accumulates timer fields.",
      inputSchema: z
        .object({
          id: z.string().trim().min(1),
          title: z.string().optional(),
          description: z.string().optional(),
          status: z.string().optional(),
          assignedTo: z.string().nullable().optional(),
          assignedUsers: z
            .array(
              z.object({
                id: z.string(),
                name: z.string(),
                avatar: z.string().optional(),
              })
            )
            .optional(),
          dueDate: z.string().nullable().optional(),
          label: z.string().nullable().optional(),
          subtasks: z.array(z.unknown()).optional(),
          filePath: z.string().nullable().optional(),
          fileLocations: z.array(z.string()).nullable().optional(),
          pauseReason: z.string().nullable().optional(),
          recurringType: z.string().nullable().optional(),
        })
        .strict(),
    },
    async (input) => withServiceClient((supabase) => plannerUpdateTask(supabase, input))
  );

  server.registerTool(
    "workflow_list_shoots",
    {
      description:
        "List workflow shoots from tasks with optional status, isArchived (default false), photoshootType, isPaid, from, to, search, and limit.",
      inputSchema: z
        .object({
          status: optionalString,
          isArchived: z.boolean().optional(),
          photoshootType: optionalString,
          isPaid: z.boolean().optional(),
          from: optionalString,
          to: optionalString,
          search: optionalString,
          limit: optionalLimit,
        })
        .strict(),
    },
    async (input) => withServiceClient((supabase) => workflowListShoots(supabase, input))
  );

  server.registerTool(
    "workflow_get_shoot",
    {
      description: "Fetch a full tasks record by id plus linked studio_tasks (photoshoot_id = id).",
      inputSchema: z.object({ id: z.string().trim().min(1) }).strict(),
    },
    async (input) => withServiceClient((supabase) => workflowGetShoot(supabase, input.id))
  );

  server.registerTool(
    "workflow_create_shoot",
    {
      description:
        "Create a shoot in tasks. New shoots start as awaiting_folder_creation. Reuses CRM client linking, bracket size, and social handle normalization.",
      inputSchema: z
        .object({
          title: z.string().optional(),
          company_name: z.string().optional(),
          photoshoot_type: z.string().optional(),
          photoshoot_date: z.string().optional(),
          shoot_location: z.string().optional(),
          services: z.unknown().optional(),
          products: z.unknown().optional(),
          instagram: z.string().nullable().optional(),
          tiktok: z.string().nullable().optional(),
          gallery_link: z.string().nullable().optional(),
          is_paid: z.boolean().optional(),
          bracket_size: z.union([z.number(), z.string()]).optional(),
          contact_first_name: z.string().optional(),
          contact_last_name: z.string().optional(),
          email: z.string().optional(),
          phone: z.string().optional(),
        })
        .strict(),
    },
    async (input) =>
      withServiceClient((supabase) => workflowCreateShoot(supabase, input as Record<string, unknown>))
  );

  server.registerTool(
    "workflow_update_shoot",
    {
      description:
        "Update shoot metadata (title, dates, location, services/products, gallery_link, instagram/tiktok, is_paid, is_archived, etc.) with the same normalization as /api/tasks/update.",
      inputSchema: z
        .object({
          id: z.string().trim().min(1),
          title: z.string().optional(),
          company_name: z.string().optional(),
          photoshoot_type: z.string().optional(),
          photoshoot_date: z.string().nullable().optional(),
          due_date: z.string().nullable().optional(),
          shoot_location: z.string().nullable().optional(),
          services: z.unknown().optional(),
          products: z.unknown().optional(),
          gallery_link: z.string().nullable().optional(),
          instagram: z.string().nullable().optional(),
          tiktok: z.string().nullable().optional(),
          is_paid: z.boolean().optional(),
          is_archived: z.boolean().optional(),
          bracket_size: z.union([z.number(), z.string(), z.null()]).optional(),
        })
        .strict(),
    },
    async (input) => {
      const { id, ...rest } = input;
      return withServiceClient((supabase) =>
        workflowUpdateShoot(supabase, id, rest as Record<string, unknown>)
      );
    }
  );

  server.registerTool(
    "workflow_update_shoot_status",
    {
      description:
        "Transition tasks.status using the same editing-timer logic as updateTaskStatus, and sync Ready for Review / Completed to studio_tasks.",
      inputSchema: z
        .object({
          id: z.string().trim().min(1),
          status: z.string().trim().min(1),
        })
        .strict(),
    },
    async (input) => withServiceClient((supabase) => workflowUpdateShootStatus(supabase, input))
  );

  server.registerTool(
    "notes_list_notebooks",
    {
      description:
        "List notebooks, ensuring Studio Chats exists and is pinned first. includeNotes (default false) attaches note summaries. limit defaults to 50 (max 200).",
      inputSchema: z
        .object({
          includeNotes: z.boolean().optional(),
          limit: optionalLimit,
        })
        .strict(),
    },
    async (input) => withServiceClient((supabase) => notesListNotebooks(supabase, input))
  );

  server.registerTool(
    "notes_create_notebook",
    {
      description:
        "Create a notebook. accessLevel defaults to all. specific requires assignedUserIds. The name Studio Chats is reserved.",
      inputSchema: z
        .object({
          name: z.string().trim().min(1),
          accessLevel: accessLevelSchema.optional(),
          assignedUserIds: z.array(z.string()).optional(),
        })
        .strict(),
    },
    async (input) => withServiceClient((supabase) => notesCreateNotebook(supabase, input))
  );

  server.registerTool(
    "notes_update_notebook",
    {
      description:
        "Rename a notebook and/or update accessLevel and assignedUserIds. System notebooks cannot be modified, and Studio Chats cannot be used as a name.",
      inputSchema: z
        .object({
          id: z.string().trim().min(1),
          name: z.string().trim().min(1).optional(),
          accessLevel: accessLevelSchema.optional(),
          assignedUserIds: z.array(z.string()).optional(),
        })
        .strict(),
    },
    async (input) => withServiceClient((supabase) => notesUpdateNotebook(supabase, input))
  );

  server.registerTool(
    "notes_list_notes",
    {
      description:
        "List note summaries. Optional filters: notebookId, moodboardId, accessLevel, and case-insensitive search on title or HTML content. includeContent defaults to false.",
      inputSchema: z
        .object({
          notebookId: optionalString,
          moodboardId: optionalString,
          accessLevel: accessLevelSchema.optional(),
          search: optionalString,
          includeContent: z.boolean().optional(),
          limit: optionalLimit,
        })
        .strict(),
    },
    async (input) => withServiceClient((supabase) => notesListNotes(supabase, input))
  );

  server.registerTool(
    "notes_get_note",
    {
      description: "Fetch one note by id, including its TipTap HTML content.",
      inputSchema: z.object({ id: z.string().trim().min(1) }).strict(),
    },
    async (input) => withServiceClient((supabase) => notesGetNote(supabase, input))
  );

  server.registerTool(
    "notes_create_note",
    {
      description:
        "Create a note in notebookId. content is TipTap HTML and defaults to empty. specific access requires assignedUserIds. A moodboard can be linked to only one note. Bumps the notebook updated_at.",
      inputSchema: z
        .object({
          notebookId: z.string().trim().min(1),
          title: z.string(),
          content: z.string().optional(),
          accessLevel: accessLevelSchema.optional(),
          assignedUserIds: z.array(z.string()).optional(),
          moodboardId: nullableId,
        })
        .strict(),
    },
    async (input) => withServiceClient((supabase) => notesCreateNote(supabase, input))
  );

  server.registerTool(
    "notes_update_note",
    {
      description:
        "Update a note's title, HTML content, notebook, access, or moodboard link. moodboardId null unlinks. expectedUpdatedAt guards title and content against a newer copy. Bumps notebook updated_at.",
      inputSchema: z
        .object({
          id: z.string().trim().min(1),
          title: z.string().optional(),
          content: z.string().optional(),
          notebookId: z.string().trim().min(1).optional(),
          accessLevel: accessLevelSchema.optional(),
          assignedUserIds: z.array(z.string()).optional(),
          moodboardId: nullableId,
          expectedUpdatedAt: z.string().min(1).optional(),
        })
        .strict(),
    },
    async (input) => withServiceClient((supabase) => notesUpdateNote(supabase, input))
  );

  server.registerTool(
    "moodboard_list_boards",
    {
      description:
        "List moodboards (id, title, studio_task_id, photoshoot_id, created_at). Optional studioTaskId, photoshootId, search, and limit.",
      inputSchema: z
        .object({
          studioTaskId: optionalString,
          photoshootId: optionalString,
          search: optionalString,
          limit: optionalLimit,
        })
        .strict(),
    },
    async (input) => withServiceClient((supabase) => moodboardListBoards(supabase, input))
  );

  server.registerTool(
    "moodboard_get_board",
    {
      description:
        "Fetch a moodboard by id with elements ordered by z_index then id, plus the linked note summary when one exists.",
      inputSchema: z.object({ id: z.string().trim().min(1) }).strict(),
    },
    async (input) => withServiceClient((supabase) => moodboardGetBoard(supabase, input))
  );

  server.registerTool(
    "moodboard_create_board",
    {
      description:
        "Create a moodboard. Title defaults to Untitled Moodboard. studioTaskId and photoshootId are optional links.",
      inputSchema: z
        .object({
          title: z.string().optional(),
          studioTaskId: nullableId,
          photoshootId: nullableId,
        })
        .strict(),
    },
    async (input) => withServiceClient((supabase) => moodboardCreateBoard(supabase, input))
  );

  server.registerTool(
    "moodboard_update_board",
    {
      description:
        "Update a moodboard title and/or studioTaskId and photoshootId. Pass null to unlink a task or photoshoot.",
      inputSchema: z
        .object({
          id: z.string().trim().min(1),
          title: z.string().optional(),
          studioTaskId: nullableId,
          photoshootId: nullableId,
        })
        .strict(),
    },
    async (input) => withServiceClient((supabase) => moodboardUpdateBoard(supabase, input))
  );

  server.registerTool(
    "moodboard_create_element",
    {
      description:
        "Add a note, color, image, link, video, line, drawing, arrow, comment, file, or shape element. Omitted x or y is placed with getSafePosition so it does not overlap existing cards. Image, video, and file content must be URLs, not raw base64.",
      inputSchema: z
        .object({
          moodboardId: z.string().trim().min(1),
          type: elementTypeSchema,
          x: z.number().finite().optional(),
          y: z.number().finite().optional(),
          width: z.number().finite().positive().optional(),
          height: z.number().finite().positive().optional(),
          zIndex: z.number().int().optional(),
          content: contentSchema.optional(),
        })
        .strict(),
    },
    async (input) => withServiceClient((supabase) => moodboardCreateElement(supabase, input))
  );

  server.registerTool(
    "moodboard_update_element",
    {
      description:
        "Update an element's x, y, width, height, zIndex, and/or content. Content is merged unless replaceContent is true. Image, video, and file content must stay URLs.",
      inputSchema: z
        .object({
          id: z.string().trim().min(1),
          x: z.number().finite().optional(),
          y: z.number().finite().optional(),
          width: z.number().finite().positive().optional(),
          height: z.number().finite().positive().optional(),
          zIndex: z.number().int().optional(),
          content: contentSchema.optional(),
          replaceContent: z.boolean().optional(),
        })
        .strict(),
    },
    async (input) => withServiceClient((supabase) => moodboardUpdateElement(supabase, input))
  );

  return server;
}
