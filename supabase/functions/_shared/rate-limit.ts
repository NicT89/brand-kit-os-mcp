/**
 * Shared Rate Limiting Utilities for Edge Functions
 * 
 * Provides rate limiting and token management functions.
 */

import { SupabaseClient } from "npm:@supabase/supabase-js@2.110.2";
import { createServiceRoleClient } from "./supabase-clients.ts";

// ========== TYPES ==========

export interface RateLimitResult {
    allowed: boolean;
    remaining: number;
    resetAt: Date;
}

export interface TokenResult {
    allowed: boolean;
    tokensRemaining: number;
    message?: string;
}

// ========== RATE LIMITING ==========

/**
 * Check and update rate limit for a user/function combination.
 *
 * Uses the atomic consume_rate_limit RPC, the same one mcp-server uses. The
 * client must be service-role: only service_role may execute the RPC.
 *
 * Fails open. If the RPC errors or returns no row, the request is allowed and
 * the error is logged: a broken limiter should not take every rate-limited
 * function down with it.
 *
 * Until 2026-10 this called check_and_increment_rate_limit, which was never
 * created in the live database, so every call fell through to a non-atomic
 * select-then-update fallback that concurrent requests could overrun.
 */
export async function checkRateLimit(
    supabase: SupabaseClient,
    userId: string,
    functionName: string,
    maxRequests: number,
    windowMs: number
): Promise<RateLimitResult> {
    const { data, error } = await supabase.rpc('consume_rate_limit', {
        _user_id: userId,
        _function_name: functionName,
        _max: maxRequests,
        _window_ms: windowMs,
    });
    const row = Array.isArray(data) ? data[0] : data;

    if (error || !row) {
        console.error(
            `[rate-limit] consume_rate_limit failed for ${functionName}; allowing the request:`,
            error?.message ?? 'no row returned',
        );
        return {
            allowed: true,
            remaining: maxRequests,
            resetAt: new Date(Date.now() + windowMs),
        };
    }

    return {
        allowed: row.allowed,
        remaining: row.remaining,
        resetAt: new Date(row.reset_at),
    };
}

/**
 * Keyed rate limiter for the external API surfaces (partner-api, mcp-server
 * per-credential buckets, the Clay REST endpoint).
 *
 * Unlike checkRateLimit, the bucket is a free-text key, so it can be an API key
 * id, a partner integration id or a GTM org without needing an auth.users row.
 * `cost` consumes more than one unit, for credit-weighted buckets.
 *
 * Failure policy:
 * - RPC missing (PGRST202 / 42883): the migration has not been applied yet.
 *   Allowed and logged, so a deploy-order slip cannot take the API down.
 * - Any other error, or no row: `failOpen` decides. External callers pass
 *   false for anything that spends credits.
 */
export async function consumeKeyedRateLimit(
    supabase: SupabaseClient,
    bucketKey: string,
    maxUnits: number,
    windowMs: number,
    opts: { cost?: number; failOpen?: boolean } = {},
): Promise<RateLimitResult> {
    const { cost = 1, failOpen = false } = opts;
    const { data, error } = await supabase.rpc('consume_api_rate_limit', {
        _bucket_key: bucketKey,
        _max: maxUnits,
        _window_ms: windowMs,
        _cost: cost,
    });
    const row = Array.isArray(data) ? data[0] : data;

    if (error || !row) {
        const code = (error as { code?: string } | null)?.code;
        const missing = code === 'PGRST202' || code === '42883';
        const allow = missing || failOpen;
        console.error(
            `[rate-limit] consume_api_rate_limit failed for ${bucketKey}` +
                (missing ? ' (RPC not deployed)' : '') +
                `; ${allow ? 'allowing' : 'denying'} the request:`,
            error?.message ?? 'no row returned',
        );
        return {
            allowed: allow,
            remaining: allow ? maxUnits : 0,
            resetAt: new Date(Date.now() + windowMs),
        };
    }

    return {
        allowed: row.allowed,
        remaining: row.remaining,
        resetAt: new Date(row.reset_at),
    };
}

/** Standard rate-limit response headers. Retry-After only when denied. */
export function rateLimitHeaders(limit: number, result: RateLimitResult): Record<string, string> {
    const headers: Record<string, string> = {
        'X-RateLimit-Limit': String(limit),
        'X-RateLimit-Remaining': String(Math.max(0, result.remaining)),
        'X-RateLimit-Reset': String(Math.ceil(result.resetAt.getTime() / 1000)),
    };
    if (!result.allowed) {
        headers['Retry-After'] = String(retryAfterSeconds(result.resetAt));
    }
    return headers;
}

/** Whole seconds until `resetAt`, never less than 1. */
export function retryAfterSeconds(resetAt: Date, now: number = Date.now()): number {
    return Math.max(1, Math.ceil((resetAt.getTime() - now) / 1000));
}

// ========== TOKEN MANAGEMENT ==========

/**
 * Check if user has enough tokens and deduct if so
 */
export async function checkAndDeductTokens(
    supabase: SupabaseClient,
    userId: string,
    tokenCost: number,
    functionName: string,
    brandKitId?: string,
    /**
     * A service-role client for the owner lookup. Callers that already hold
     * one (mcp-server's admin client) pass it, so no second client is built
     * and tests can stub it. Others get one created here.
     */
    serviceClient?: SupabaseClient,
    /** Ledger text shown on the billing page. Defaults to "API call: <functionName>". */
    description?: string,
): Promise<TokenResult> {
    // Kit work is always billed to the kit's owner, whoever triggers it (team
    // member or external collaborator). The acting user is kept in metadata
    // for the audit trail.
    if (brandKitId) {
        const service = serviceClient ?? createServiceRoleClient();
        const { data: kit } = await service
            .from("brand_kits")
            .select("user_id")
            .eq("id", brandKitId)
            .maybeSingle();
        const ownerId = (kit as { user_id?: string } | null)?.user_id;
        if (ownerId && ownerId !== userId) {
            // View-only collaborators can read a kit but never run work that spends credits.
            const { data: member } = await service
                .from("brand_kit_members")
                .select("role")
                .eq("brand_kit_id", brandKitId)
                .eq("user_id", userId)
                .maybeSingle();
            if ((member as { role?: string } | null)?.role === "viewer") {
                return {
                    allowed: false,
                    tokensRemaining: 0,
                    message: "You have view-only access to this brand kit. Ask the owner for edit access to run AI actions.",
                };
            }
            return deductFromAccount(service, ownerId, tokenCost, functionName, brandKitId, userId, description);
        }
    }
    return deductFromAccount(supabase, userId, tokenCost, functionName, brandKitId, userId, description);
}

/**
 * Charge exactly `userId` (no owner redirect), atomically. For functions that
 * check the balance up front and charge once their work is saved: the charge
 * itself can no longer lose a concurrent debit. If the atomic spend refuses
 * (another request took the last credits in between), the work is already
 * done; the refusal is logged and the result returned to the caller.
 */
export async function spendTokens(
    supabase: SupabaseClient,
    userId: string,
    tokenCost: number,
    functionName: string,
    opts: { brandKitId?: string | null; description?: string } = {},
): Promise<TokenResult> {
    const result = await deductFromAccount(
        supabase, userId, tokenCost, functionName, opts.brandKitId ?? undefined, userId, opts.description,
    );
    if (!result.allowed) {
        console.warn("[tokens] post-work charge refused", { functionName, userId, tokenCost, message: result.message });
    }
    return result;
}

/** Postgres/PostgREST codes for "this function does not exist (yet)". */
function isMissingRpc(error: { code?: string } | null | undefined): boolean {
    return error?.code === "PGRST202" || error?.code === "42883";
}

function insufficientMessage(balance: number, tokenCost: number): string {
    return `Insufficient tokens. Balance: ${balance}, Required: ${tokenCost}. Upgrade your plan for more tokens.`;
}

async function createDefaultSubscription(supabase: SupabaseClient, userId: string): Promise<boolean> {
    const { error } = await supabase
        .from("user_subscriptions")
        .insert({
            user_id: userId,
            subscription_tier: "free",
            tokens_balance: 10,
            monthly_token_allowance: 10,
        })
        .select()
        .single();
    // 23505: a concurrent request created it first, which is just as good.
    return !error || (error as { code?: string }).code === "23505";
}

/**
 * Charge credits atomically through the spend_tokens RPC: the balance check,
 * the debit and the ledger row happen in one statement and one transaction,
 * so concurrent calls for the same owner cannot both spend the last credit.
 * The client must be service-role (only service_role may execute it).
 *
 * Failure policy: if the RPC does not exist yet (functions deployed before
 * migration 20261214120000), fall back to the legacy read-then-write charge
 * and log it. Any other RPC error refuses the call: running paid work we
 * could not bill is the failure this function exists to prevent.
 */
async function deductFromAccount(
    supabase: SupabaseClient,
    userId: string,
    tokenCost: number,
    functionName: string,
    brandKitId: string | undefined,
    actingUserId: string,
    description?: string,
    createdSubscription = false,
): Promise<TokenResult> {
    if (!(tokenCost > 0)) {
        const { data } = await supabase.from("user_subscriptions").select("tokens_balance").eq("user_id", userId).maybeSingle();
        return { allowed: true, tokensRemaining: (data as { tokens_balance?: number } | null)?.tokens_balance ?? 0 };
    }

    const { data, error } = await supabase.rpc("spend_tokens", {
        _user_id: userId,
        _amount: tokenCost,
        _function_name: functionName,
        _brand_kit_id: brandKitId ?? null,
        _description: description ?? `API call: ${functionName}`,
        _metadata: { acting_user_id: actingUserId },
    });

    if (error) {
        if (isMissingRpc(error)) {
            console.warn("[tokens] spend_tokens RPC missing; using the non-atomic legacy charge", { functionName });
            return legacyDeductFromAccount(supabase, userId, tokenCost, functionName, brandKitId, actingUserId);
        }
        console.error("[tokens] spend_tokens failed", { functionName, error });
        return { allowed: false, tokensRemaining: 0, message: "Credits could not be charged, so nothing was run. Please try again." };
    }

    const row = (Array.isArray(data) ? data[0] : data) as
        | { allowed: boolean; subscription_found: boolean; balance: number }
        | undefined;
    if (!row) {
        console.error("[tokens] spend_tokens returned no row", { functionName });
        return { allowed: false, tokensRemaining: 0, message: "Credits could not be charged, so nothing was run. Please try again." };
    }
    if (row.allowed) return { allowed: true, tokensRemaining: row.balance };

    if (!row.subscription_found && !createdSubscription) {
        if (!(await createDefaultSubscription(supabase, userId))) {
            return { allowed: false, tokensRemaining: 0, message: "Failed to create subscription" };
        }
        return deductFromAccount(supabase, userId, tokenCost, functionName, brandKitId, actingUserId, description, true);
    }
    return { allowed: false, tokensRemaining: row.balance, message: insufficientMessage(row.balance, tokenCost) };
}

/**
 * Give credits back after paid work failed, atomically, through the
 * refund_tokens RPC. Never throws: a failed refund is logged, not surfaced,
 * so it cannot mask the error that caused it. Returns the new balance, or
 * null when nothing was refunded.
 */
export async function refundTokens(
    supabase: SupabaseClient,
    userId: string,
    amount: number,
    functionName: string,
    brandKitId?: string | null,
    reason?: string,
): Promise<number | null> {
    if (!(amount > 0)) return null;
    try {
        const { data, error } = await supabase.rpc("refund_tokens", {
            _user_id: userId,
            _amount: amount,
            _function_name: functionName,
            _brand_kit_id: brandKitId ?? null,
            _reason: reason ?? functionName,
        });
        if (!error) return typeof data === "number" ? data : null;
        if (!isMissingRpc(error)) {
            console.error("[tokens] refund_tokens failed", { functionName, amount, error });
            return null;
        }
        // Legacy path until the migration is applied.
        const { data: sub } = await supabase
            .from("user_subscriptions")
            .select("tokens_balance, tokens_used_this_period")
            .eq("user_id", userId)
            .maybeSingle();
        if (!sub) return null;
        const s = sub as { tokens_balance: number | null; tokens_used_this_period: number | null };
        const newBalance = (s.tokens_balance ?? 0) + amount;
        await supabase
            .from("user_subscriptions")
            .update({ tokens_balance: newBalance, tokens_used_this_period: Math.max(0, (s.tokens_used_this_period ?? 0) - amount) })
            .eq("user_id", userId);
        await supabase.from("token_transactions").insert({
            user_id: userId,
            transaction_type: "api_usage",
            tokens_amount: amount,
            tokens_balance_after: newBalance,
            description: `Refund: ${reason ?? functionName}`,
            function_name: functionName,
            brand_kit_id: brandKitId ?? null,
            metadata: { refund: true, reason: reason ?? functionName },
        });
        return newBalance;
    } catch (err) {
        console.error("[tokens] refund threw", { functionName, err });
        return null;
    }
}

/** Pre-2026-12-14 charge: read, compute, write. Not atomic; fallback only. */
async function legacyDeductFromAccount(
    supabase: SupabaseClient,
    userId: string,
    tokenCost: number,
    functionName: string,
    brandKitId: string | undefined,
    actingUserId: string,
): Promise<TokenResult> {
    const { data: subscription, error } = await supabase
        .from("user_subscriptions")
        .select("*")
        .eq("user_id", userId)
        .single();

    if (error || !subscription) {
        if (!(await createDefaultSubscription(supabase, userId))) {
            return { allowed: false, tokensRemaining: 0, message: "Failed to create subscription" };
        }
        return legacyDeductFromAccount(supabase, userId, tokenCost, functionName, brandKitId, actingUserId);
    }

    const overagePercent = subscription.overage_limit_percent || 0;
    const maxOverage = Math.floor(subscription.monthly_token_allowance * (overagePercent / 100));
    if (subscription.tokens_balance - tokenCost < -maxOverage) {
        return {
            allowed: false,
            tokensRemaining: subscription.tokens_balance,
            message: insufficientMessage(subscription.tokens_balance, tokenCost),
        };
    }

    const newBalance = subscription.tokens_balance - tokenCost;
    await supabase
        .from("user_subscriptions")
        .update({
            tokens_balance: newBalance,
            tokens_used_this_period: (subscription.tokens_used_this_period || 0) + tokenCost,
        })
        .eq("user_id", userId);

    await supabase.from("token_transactions").insert({
        user_id: userId,
        transaction_type: "api_usage",
        tokens_amount: -tokenCost,
        tokens_balance_after: newBalance,
        description: `API call: ${functionName}`,
        function_name: functionName,
        brand_kit_id: brandKitId || null,
        metadata: { function: functionName, cost: tokenCost, acting_user_id: actingUserId },
    });

    return { allowed: true, tokensRemaining: newBalance };
}
