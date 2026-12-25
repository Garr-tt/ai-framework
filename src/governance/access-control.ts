import { timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";
import type { AuditLogger } from "./audit-log.js";

export type Role = "reader" | "writer" | "admin";
export type PermissionAction = "read" | "write" | "admin";

export interface UserPrincipal {
  id: string;
  name?: string;
  roles: Role[];
  apiKey?: string;
  /** Restrict access to specific collection names ("*" or omitted allows all). */
  allowedCollections?: string[];
  /** Restrict access to specific backend IDs ("*" or omitted allows all). */
  allowedBackends?: string[];
}

export interface AccessCheckRequest {
  action: PermissionAction;
  collection?: string;
  backend?: string;
  resource?: string;
}

export interface AccessControlOptions {
  /** Enable/disable enforcement. Defaults to env AI_FRAMEWORK_ACCESS_CONTROL_ENABLED === "true" (false by default). */
  enabled?: boolean;
  users?: UserPrincipal[];
  auditLogger?: AuditLogger;
}

export class AccessDeniedError extends Error {
  readonly actorId: string;
  readonly action: PermissionAction;

  constructor(actorId: string, action: PermissionAction, reason: string) {
    super(`Access denied for "${actorId}" on action "${action}": ${reason}`);
    this.name = "AccessDeniedError";
    this.actorId = actorId;
    this.action = action;
  }
}

const ROLE_ACTIONS: Record<Role, Set<PermissionAction>> = {
  reader: new Set(["read"]),
  writer: new Set(["read", "write"]),
  admin: new Set(["read", "write", "admin"]),
};

const ANONYMOUS_LOCAL_PRINCIPAL: UserPrincipal = {
  id: "local-user",
  name: "Local User",
  roles: ["admin"],
};

/**
 * Flexible RBAC + API-key access control manager.
 *
 * Off by default (AI_FRAMEWORK_ACCESS_CONTROL_ENABLED=false) for simple local use.
 * When enabled, enforces role permissions (reader / writer / admin) as well as
 * optional per-collection and per-backend allowlists across RAG, Harness, CLI, and MCP.
 */
export class AccessControlManager {
  readonly enabled: boolean;
  private readonly usersById = new Map<string, UserPrincipal>();
  private readonly usersByApiKey = new Map<string, UserPrincipal>();
  private readonly auditLogger?: AuditLogger;

  constructor(options: AccessControlOptions = {}) {
    this.enabled =
      options.enabled ??
      parseEnvBool(process.env.AI_FRAMEWORK_ACCESS_CONTROL_ENABLED, false);
    this.auditLogger = options.auditLogger;

    const initialUsers = options.users ?? loadUsersFromEnv();
    for (const user of initialUsers) {
      this.registerUser(user);
    }
  }

  registerUser(user: UserPrincipal): void {
    this.usersById.set(user.id, user);
    if (user.apiKey) {
      this.usersByApiKey.set(user.apiKey, user);
    }
  }

  listUsers(): Array<Omit<UserPrincipal, "apiKey">> {
    return Array.from(this.usersById.values()).map(({ apiKey: _k, ...rest }) => rest);
  }

  authenticate(credentials?: { apiKey?: string; userId?: string }): UserPrincipal {
    if (!this.enabled) {
      return ANONYMOUS_LOCAL_PRINCIPAL;
    }

    const apiKey = credentials?.apiKey ?? process.env.AI_FRAMEWORK_API_KEY;
    if (apiKey) {
      const user = this.findUserByApiKeyConstantTime(apiKey);
      if (user) return user;
      this.auditLogger?.record({
        eventType: "access.denied",
        actorId: "unknown-api-key",
        status: "denied",
        details: { reason: "Invalid API key" },
      });
      throw new AccessDeniedError("unknown-api-key", "read", "Invalid API key.");
    }

    if (credentials?.userId) {
      const user = this.usersById.get(credentials.userId);
      if (user) return user;
      this.auditLogger?.record({
        eventType: "access.denied",
        actorId: credentials.userId,
        status: "denied",
        details: { reason: "Unknown userId" },
      });
      throw new AccessDeniedError(credentials.userId, "read", "Unknown user.");
    }

    this.auditLogger?.record({
      eventType: "access.denied",
      actorId: "anonymous",
      status: "denied",
      details: { reason: "Missing credentials while access control is enabled" },
    });
    throw new AccessDeniedError(
      "anonymous",
      "read",
      "Authentication required when AI_FRAMEWORK_ACCESS_CONTROL_ENABLED=true.",
    );
  }

  authorize(principal: UserPrincipal | undefined, req: AccessCheckRequest): UserPrincipal {
    if (!this.enabled) {
      return principal ?? ANONYMOUS_LOCAL_PRINCIPAL;
    }

    const actor = principal ?? this.authenticate();

    const hasRolePermission = actor.roles.some((role) =>
      ROLE_ACTIONS[role]?.has(req.action),
    );
    if (!hasRolePermission) {
      this.recordDenial(actor.id, req, `Role(s) [${actor.roles.join(", ")}] do not permit "${req.action}"`);
      throw new AccessDeniedError(
        actor.id,
        req.action,
        `Role(s) [${actor.roles.join(", ")}] lack "${req.action}" permission.`,
      );
    }

    if (
      req.collection &&
      actor.allowedCollections &&
      actor.allowedCollections.length > 0 &&
      !actor.allowedCollections.includes("*") &&
      !actor.allowedCollections.includes(req.collection)
    ) {
      this.recordDenial(actor.id, req, `Collection "${req.collection}" is not permitted`);
      throw new AccessDeniedError(
        actor.id,
        req.action,
        `Collection "${req.collection}" is not in user's allowedCollections.`,
      );
    }

    if (
      req.backend &&
      actor.allowedBackends &&
      actor.allowedBackends.length > 0 &&
      !actor.allowedBackends.includes("*") &&
      !actor.allowedBackends.includes(req.backend)
    ) {
      this.recordDenial(actor.id, req, `Backend "${req.backend}" is not permitted`);
      throw new AccessDeniedError(
        actor.id,
        req.action,
        `Backend "${req.backend}" is not in user's allowedBackends.`,
      );
    }

    return actor;
  }

  private findUserByApiKeyConstantTime(candidate: string): UserPrincipal | undefined {
    const candidateBuf = Buffer.from(candidate, "utf8");
    let matched: UserPrincipal | undefined;
    for (const [storedKey, user] of this.usersByApiKey.entries()) {
      const storedBuf = Buffer.from(storedKey, "utf8");
      if (
        candidateBuf.length === storedBuf.length &&
        timingSafeEqual(candidateBuf, storedBuf)
      ) {
        matched = user;
      }
    }
    return matched;
  }

  private recordDenial(actorId: string, req: AccessCheckRequest, reason: string): void {
    this.auditLogger?.record({
      eventType: "access.denied",
      actorId,
      backend: req.backend,
      collection: req.collection,
      status: "denied",
      details: { action: req.action, resource: req.resource, reason },
    });
  }
}

function loadUsersFromEnv(): UserPrincipal[] {
  const inline = process.env.AI_FRAMEWORK_ACCESS_POLICY_JSON;
  if (inline) {
    try {
      const parsed = JSON.parse(inline) as { users?: UserPrincipal[] } | UserPrincipal[];
      return Array.isArray(parsed) ? parsed : (parsed.users ?? []);
    } catch {
      return [];
    }
  }
  const filePath = process.env.AI_FRAMEWORK_ACCESS_POLICY_FILE;
  if (filePath) {
    try {
      const raw = readFileSync(filePath, "utf8");
      const parsed = JSON.parse(raw) as { users?: UserPrincipal[] } | UserPrincipal[];
      return Array.isArray(parsed) ? parsed : (parsed.users ?? []);
    } catch {
      return [];
    }
  }
  return [];
}

export function parseEnvBool(value: string | undefined, fallback: boolean): boolean {
  if (value === undefined || value === "") return fallback;
  const normalized = value.trim().toLowerCase();
  if (normalized === "true" || normalized === "1" || normalized === "yes") return true;
  if (normalized === "false" || normalized === "0" || normalized === "no") return false;
  return fallback;
}
