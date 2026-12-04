/** Workspace roles and the signed-in user, shared by the API and the packages that check permissions. */
export type Role = "owner" | "admin" | "member";
export interface AuthUser { id: string; email: string; name: string; workspaceId: string; role: Role; mustChangePassword: boolean; sso: boolean }
const RANK: Record<Role, number> = { member: 1, admin: 2, owner: 3 };
export const atLeast = (r: Role, min: Role) => RANK[r] >= RANK[min];
