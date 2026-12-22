/**
 * Maps API errors from ApiClient into structured, LLM-friendly error
 * payloads. Unlike the CLI, MCP tools don't use exit codes — errors are
 * returned as `{ content, isError: true }` with a human message and a
 * structured data block the caller can reason about.
 */

import { resolveTopUpUrl, sanitizeServerText } from './output.js';
import type { ScanErrorOptions } from '../types.js';

export interface ScanErrorInfo {
    /** One-line human-readable summary, safe to render directly. */
    humanMessage: string;
    /** Recovery hint (e.g. "run optibot login") — may be empty. */
    hint: string;
    /** Structured payload suitable for programmatic inspection. */
    data: {
        error: string;
        status: number | null;
        /** Category tag so the LLM can branch without parsing the message. */
        kind: ScanErrorKind;
        details?: Record<string, unknown>;
    };
}

export type ScanErrorKind =
    | 'invalid_request'
    | 'unauthenticated'
    | 'insufficient_credits'
    | 'subscription_required'
    | 'forbidden'
    | 'not_found'
    | 'conflict'
    | 'rate_limited'
    | 'server_error'
    | 'parse_error'
    | 'unknown';

interface RawApiError {
    message?: string;
    status?: number;
    data?: Record<string, unknown>;
}

function fmtUsd(n: unknown): string {
    if (typeof n !== 'number' || Number.isNaN(n)) return 'unknown';
    return `$${n.toFixed(2)}`;
}

// Codes the backend may put on a scan 402 body. A body without a known code is
// told apart by its shape: only the credits refusal carries a numeric balance.
const SCAN_SUBSCRIPTION_CODES = new Set(['SCAN_SUBSCRIPTION_REQUIRED']);
const SCAN_CREDITS_CODES = new Set(['SCAN_BALANCE_TOO_LOW']);

function scan402Kind(data: Record<string, unknown>): 'subscription_required' | 'insufficient_credits' {
    const code = data.code;
    if (typeof code === 'string') {
        if (SCAN_SUBSCRIPTION_CODES.has(code)) return 'subscription_required';
        if (SCAN_CREDITS_CODES.has(code)) return 'insufficient_credits';
    }
    return typeof data.currentBalanceUSD === 'number' ? 'insufficient_credits' : 'subscription_required';
}

export function mapScanError(err: unknown, options: ScanErrorOptions = {}): ScanErrorInfo {
    const e = err as RawApiError;
    const status = typeof e?.status === 'number' ? e.status : null;
    // A body that is not an object (a string, a number) is treated as empty,
    // so the property checks below cannot throw.
    const data: Record<string, unknown> = e?.data !== null && typeof e?.data === 'object' ? e.data : {};
    // Backend-supplied strings flow into `humanMessage`, which lands in MCP
    // tool output and is read by the host LLM. Sanitize at the boundary so
    // ANSI escapes / control chars from a hostile or compromised backend
    // can't carry prompt-injection sequences across.
    const rawApiMessage = typeof (data as { error?: unknown }).error === 'string'
        ? (data as { error: string }).error
        : (typeof (data as { message?: unknown }).message === 'string'
            ? (data as { message: string }).message
            : (e?.message || 'Unknown error'));
    const apiMessage = sanitizeServerText(rawApiMessage);

    const detailsBlock = Object.keys(data).length > 0 ? data : undefined;

    if (status === 400) {
        return {
            humanMessage: `Invalid request: ${apiMessage}`,
            hint: '',
            data: { error: apiMessage, status, kind: 'invalid_request', details: detailsBlock },
        };
    }

    if (status === 401) {
        return {
            humanMessage: 'Authentication failed.',
            hint: 'Call the `login` tool to re-authenticate, or check OPTIBOT_API_KEY.',
            data: { error: apiMessage, status, kind: 'unauthenticated', details: detailsBlock },
        };
    }

    if (status === 402) {
        const balance = (data as { currentBalanceUSD?: unknown }).currentBalanceUSD;
        const required = (data as { requiredUSD?: unknown }).requiredUSD;
        const code = (data as { code?: unknown }).code;
        const topUp = resolveTopUpUrl((data as { topUpUrl?: unknown }).topUpUrl);
        // The details block is printed too, so it carries only the code, the
        // amounts, and the checked link, never the server's text or link.
        const details402: Record<string, unknown> = {
            ...(typeof code === 'string' && /^[A-Za-z0-9_]{1,64}$/.test(code) ? { code } : {}),
            ...(typeof balance === 'number' ? { currentBalanceUSD: balance } : {}),
            ...(typeof required === 'number' ? { requiredUSD: required } : {}),
            topUpUrl: topUp,
        };
        if (scan402Kind(data) === 'subscription_required') {
            // The organization has no active or trialing subscription. Credits
            // would not help, so this names neither a balance nor a price.
            // The message is the client's own text, so the only link in it is the checked one.
            const message = 'This organization has no active subscription, so it cannot start security scans.';
            return {
                humanMessage: [message, `  Billing: ${topUp}`].join('\n'),
                hint: 'Ask an organization owner to start a subscription on the billing page, then try again.',
                data: { error: message, status, kind: 'subscription_required', details: details402 },
            };
        }
        const message = 'Not enough Agent Credits to start this scan.';
        const lines = [message];
        if (typeof balance === 'number') lines.push(`  Current balance: ${fmtUsd(balance)}`);
        if (typeof required === 'number') lines.push(`  Required:        ${fmtUsd(required)}`);
        lines.push(`  Top up:          ${topUp}`);
        return {
            humanMessage: lines.join('\n'),
            hint: 'Scans are billed by token usage against a prepaid Agent Credits balance. Call `get_security_pricing` for tier costs.',
            data: { error: message, status, kind: 'insufficient_credits', details: details402 },
        };
    }

    if (status === 403) {
        return {
            humanMessage: 'Forbidden. You may not be a member of the active organization.',
            hint: 'Call `switch_organization` to change the active organization.',
            data: { error: apiMessage, status, kind: 'forbidden', details: detailsBlock },
        };
    }

    if (status === 404) {
        return {
            humanMessage: `Not found: ${apiMessage}`,
            hint: options.notFoundHint ?? 'Call `list_scannable_repos` to list available repositories.',
            data: { error: apiMessage, status, kind: 'not_found', details: detailsBlock },
        };
    }

    if (status === 409) {
        const session = (data as { activeSessionId?: unknown }).activeSessionId;
        const started = (data as { startedAt?: unknown }).startedAt;
        const lines = ['A security scan is already running for this repository.'];
        if (typeof started === 'string') lines.push(`  Started at: ${sanitizeServerText(started)}`);
        if (typeof session === 'string') lines.push(`  Session id: ${sanitizeServerText(session)}`);
        return {
            humanMessage: lines.join('\n'),
            hint: 'Wait for the running scan to finish, then call `list_security_scans` to view results.',
            data: { error: apiMessage, status, kind: 'conflict', details: detailsBlock },
        };
    }

    if (status === 429) {
        return {
            humanMessage: 'Rate limited by the API.',
            hint: 'Wait and try again shortly.',
            data: { error: apiMessage, status, kind: 'rate_limited', details: detailsBlock },
        };
    }

    if (status !== null && status >= 500) {
        return {
            humanMessage: `Server error (${status}): ${apiMessage}`,
            hint: 'This is usually transient — try again in a minute.',
            data: { error: apiMessage, status, kind: 'server_error', details: detailsBlock },
        };
    }

    const isParseError =
        err instanceof SyntaxError ||
        (typeof apiMessage === 'string' &&
            (apiMessage.includes('Unexpected token') || apiMessage.includes('not valid JSON')));

    if (isParseError) {
        return {
            humanMessage: 'Unexpected response from the server.',
            hint: 'Try again, or call `get_status` to verify the connection.',
            data: { error: apiMessage, status, kind: 'parse_error', details: detailsBlock },
        };
    }

    return {
        humanMessage: `Error: ${apiMessage}`,
        hint: '',
        data: { error: apiMessage, status, kind: 'unknown', details: detailsBlock },
    };
}

/** Render a ScanErrorInfo as a compact human-readable block. */
export function formatScanErrorForTool(info: ScanErrorInfo): string {
    const lines = [info.humanMessage];
    if (info.hint) {
        lines.push('', info.hint);
    }
    return lines.join('\n');
}
