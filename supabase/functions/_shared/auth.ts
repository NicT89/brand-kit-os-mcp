/**
 * Shared Auth & Validation Utilities for Edge Functions
 * 
 * This module provides reusable security functions:
 * - JWT validation
 * - Brand kit ownership verification  
 * - UUID validation
 * - Input sanitization
 */

import { createClient, SupabaseClient } from "npm:@supabase/supabase-js@2.110.2";

// ========== TYPES ==========

export interface AuthResult {
    valid: boolean;
    user?: { id: string; email?: string };
    error?: string;
}

export interface OwnershipResult {
    isOwner: boolean;
    isMember: boolean;
    role?: string;
}

// ========== JWT VALIDATION ==========

/**
 * Validate JWT from Authorization header and return user.
 *
 * Errors are intentionally specific so callers can surface a useful 401
 * reason to clients instead of a generic "Unauthorized". The most common
 * silent failure is the anon publishable key being sent in place of a
 * user session JWT — `getUser()` returns no user without erroring, and
 * the caller falls through with a misleading "invalid token" message.
 */
export async function validateJWT(
    authHeader: string | null,
    supabaseUrl: string,
    supabaseAnonKey: string
): Promise<AuthResult> {
    if (!authHeader) {
        return { valid: false, error: "Missing Authorization header" };
    }
    if (!authHeader.startsWith("Bearer ")) {
        return { valid: false, error: "Authorization header missing Bearer prefix" };
    }

    const supabase = createClient(supabaseUrl, supabaseAnonKey, {
        global: { headers: { Authorization: authHeader } }
    });

    const { data: { user }, error } = await supabase.auth.getUser();

    if (error) {
        return { valid: false, error: `Token validation failed: ${error.message}` };
    }
    if (!user) {
        return {
            valid: false,
            error: "Token decoded but no authenticated user. Likely the anon publishable key was sent instead of a user session JWT — refresh the session and retry."
        };
    }

    return { valid: true, user: { id: user.id, email: user.email } };
}

// ========== OWNERSHIP VERIFICATION ==========

/**
 * Verify user owns or is member of a brand kit
 */
export async function verifyBrandKitAccess(
    supabase: SupabaseClient,
    brandKitId: string,
    userId: string
): Promise<OwnershipResult> {
    // Check if user owns the brand kit
    const { data: owned, error: ownedError } = await supabase
        .from("brand_kits")
        .select("user_id")
        .eq("id", brandKitId)
        .single();

    if (!ownedError && owned && owned.user_id === userId) {
        return { isOwner: true, isMember: true, role: "owner" };
    }

    // Check if user is a member
    const { data: member, error: memberError } = await supabase
        .from("brand_kit_members")
        .select("role")
        .eq("brand_kit_id", brandKitId)
        .eq("user_id", userId)
        .maybeSingle();

    if (!memberError && member) {
        return { isOwner: false, isMember: true, role: member.role };
    }

    return { isOwner: false, isMember: false };
}

/**
 * Predicate for "can this caller write to this brand kit?" given the result
 * of verifyBrandKitAccess. Centralized so the access matrix
 * (owner | admin | editor allowed; viewer | non-member denied) lives in one
 * place across edge functions.
 */
export function canWriteBrandKit(access: OwnershipResult): boolean {
    if (access.isOwner) return true;
    if (!access.isMember) return false;
    return access.role === "admin" || access.role === "editor";
}

/**
 * Simple ownership check (owner only, not members)
 */
export async function verifyBrandKitOwnership(
    supabase: SupabaseClient,
    brandKitId: string,
    userId: string
): Promise<boolean> {
    const { data, error } = await supabase
        .from("brand_kits")
        .select("user_id")
        .eq("id", brandKitId)
        .single();

    if (error || !data) return false;
    return data.user_id === userId;
}

// ========== INPUT VALIDATION ==========

/**
 * Validate UUID format
 */
export function isValidUUID(id: unknown): boolean {
    if (typeof id !== "string") return false;
    return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id);
}

/**
 * Sanitize string input - remove null bytes and control characters
 */
function stripControlCharacters(value: string): string {
    return Array.from(value)
        .filter((char) => {
            const code = char.charCodeAt(0);
            return code > 31 || code === 9 || code === 10 || code === 13;
        })
        .join("");
}

export function sanitizeString(input: unknown, maxLength = 10000): string | null {
    if (input === null || input === undefined) return null;
    if (typeof input !== "string") return null;
    return stripControlCharacters(input)
        .trim()
        .slice(0, maxLength);
}

/**
 * Validate URL is safe (not pointing to internal resources)
 */
export function isValidExternalUrl(urlString: string, maxLength = 2048): boolean {
    if (urlString.length > maxLength) return false;

    try {
        const url = new URL(urlString);

        if (!["http:", "https:"].includes(url.protocol)) {
            return false;
        }

        const hostname = url.hostname.toLowerCase();
        // Reject direct IP targets (including numeric and IPv6 literals) so
        // callers can only target public DNS hostnames.
        if (/^\d+(?:\.\d+){3}$/.test(hostname)) return false; // dotted IPv4
        if (/^\d+$/.test(hostname)) return false; // integer-encoded IPv4
        if (hostname.startsWith("[") && hostname.endsWith("]")) return false; // IPv6 literal
        if (hostname === "localhost" || hostname.endsWith(".localhost")) return false;

        const blockedPatterns = [
            /^127\./,
            /^10\./,
            /^172\.(1[6-9]|2[0-9]|3[01])\./,
            /^192\.168\./,
            /^0\./,
            /^169\.254\./,
        ];

        return !blockedPatterns.some(pattern => pattern.test(hostname));
    } catch {
        return false;
    }
}

// ========== USER ROLE CHECKING ==========

/**
 * Check if user has a specific role
 */
export async function checkUserRole(
    supabase: SupabaseClient,
    userId: string,
    requiredRole: "viewer" | "author" | "admin"
): Promise<boolean> {
    const { data, error } = await supabase
        .from("profiles")
        .select("role")
        .eq("id", userId)
        .maybeSingle();

    if (error || !data) return false;

    const roleHierarchy: Record<string, number> = { viewer: 1, author: 2, admin: 3 };
    const requiredRoleLevel = roleHierarchy[requiredRole] || 0;
    const userLevel = roleHierarchy[data.role as string] || 0;

    return userLevel >= requiredRoleLevel;
}
