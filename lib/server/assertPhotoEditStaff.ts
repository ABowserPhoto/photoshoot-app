import { canAccessModule } from "@/lib/appModules";
import { isClientProfileRole, isStaffProfileRole } from "@/lib/plannerAssignees";
import { getAuthRole } from "@/lib/server/getAuthRole";
import { createCookieAuthServerClient, createServiceRoleClient } from "@/lib/server/supabaseServer";

const STAFF_ONLY = "Only staff can edit photos.";

/**
 * Object removal is a staff tool. Admins, gate staff, and staff with Workflow
 * or AI Studio access may use it. Client logins may not.
 */
export async function assertPhotoEditStaff(): Promise<{ ok: true } | { ok: false; status: number; error: string }> {
  const auth = await getAuthRole();
  if (!auth.authenticated) {
    return { ok: false, status: 401, error: "Sign in as staff to edit photos." };
  }

  const allowedByModule =
    auth.isAdmin ||
    canAccessModule({
      isAdmin: false,
      accessibleModules: auth.accessibleModules,
      module: "workflow",
    }) ||
    canAccessModule({
      isAdmin: false,
      accessibleModules: auth.accessibleModules,
      module: "ai_studio",
    });

  const session = await createCookieAuthServerClient();
  const user = session ? (await session.auth.getUser()).data.user : null;
  if (!user) {
    if (!allowedByModule) {
      return { ok: false, status: 403, error: STAFF_ONLY };
    }
    return { ok: true };
  }

  const reader = createServiceRoleClient() ?? session;
  if (!reader) {
    return { ok: false, status: 401, error: "Sign in as staff to edit photos." };
  }
  const { data, error } = await reader
    .from("profiles")
    .select("role, is_archived")
    .eq("id", user.id)
    .maybeSingle();
  if (error || !data || data.is_archived === true) {
    return { ok: false, status: 403, error: STAFF_ONLY };
  }
  if (isClientProfileRole(data.role) || !isStaffProfileRole(data.role)) {
    return { ok: false, status: 403, error: STAFF_ONLY };
  }
  const isAdmin = String(data.role).trim().toLowerCase() === "admin";
  if (
    !isAdmin &&
    !canAccessModule({
      isAdmin: false,
      accessibleModules: auth.accessibleModules,
      module: "workflow",
    }) &&
    !canAccessModule({
      isAdmin: false,
      accessibleModules: auth.accessibleModules,
      module: "ai_studio",
    })
  ) {
    return { ok: false, status: 403, error: STAFF_ONLY };
  }
  return { ok: true };
}
