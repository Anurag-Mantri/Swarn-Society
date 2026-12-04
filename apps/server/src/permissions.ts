import { workspacePermissions as permissions } from "@swarmroom/protocol";

export { permissions };

export const allPermissions = Object.values(permissions).reduce((all, value) => all | value, 0);
export const defaultMemberPermissions = permissions.readMessages
  | permissions.sendMessages
  | permissions.invokeAgents;
export const channelPermissions = defaultMemberPermissions;

export function includesPermission(grants: number, required: number): boolean {
  return (grants & required) === required;
}
