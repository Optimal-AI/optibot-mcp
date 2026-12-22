import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { readConfig } from '../lib/config.js';
import * as git from '../lib/git.js';
import { ApiClient } from '../lib/api.js';
import { formatReview, formatAgentReview, formatError, errorStructuredContent, hasReviewQuota, sanitizeServerText, sanitizeAgentReviewResponse, REVIEW_BALANCE_TOO_LOW_CODE } from '../lib/output.js';
import { ReviewProgressService, ReviewProgressEvent } from '../lib/reviewProgress.js';
import { safeSendLog, ToolExtraLike } from '../lib/notify.js';
import { waitForAgentReviewResult } from '../lib/agentReviewPolling.js';
import { runScout, ScoutOutcome } from '../lib/scout.js';
import { AGENT_SCOUT_SKIP_REASONS, AgentReviewResponse, AgentScoutedFile } from '../types.js';

const ReviewBranchSchema = {
    branch: z.string().optional().describe('Target branch to compare against. If omitted, auto-detects origin/main, origin/master, or origin/develop.'),
};

const ReviewDiffFileSchema = {
    file_path: z.string().describe('Path to the diff or patch file to review'),
};

const ReviewAgentSchema = {
    relatedPaths: z.array(z.string()).optional().describe(
        'Repo-relative paths of extra context files the reviewer should read (callers, interfaces, tests) that are NOT part of the diff. Each is read from disk and sent as related context. Use this to answer a previous run\'s "Missing context" list — re-call review_agent passing those paths here.'
    ),
    diagnosticsPath: z.string().optional().describe(
        'Repo-relative path to a local tsc/eslint/LSP output file. Its contents are read as plain text and passed to the reviewer as local diagnostics.'
    ),
    scout: z.boolean().optional().describe(
        'Whether to run the context step before the review (default true). On changes of 200 or more changed lines, it asks Optibot which other repository files the review will need and sends them with the review, so the reviewer rarely reports missing context. Set false to review with only the diff, the changed files, and relatedPaths.'
    ),
};

/** What runAgentReview needs from an ApiClient; the real client satisfies it. */
type AgentReviewRunner = Pick<ApiClient, 'submitAgentReview' | 'getAgentReviewResult'>;

/**
 * Runs one agent review over the async path: submit, then poll for the result.
 * A backend without that path answers the submit inline, which arrives as
 * 'completed' and needs no polling.
 *
 * A failed result carries `errorType` naming the kinds the server can tell
 * apart, so the host is told which of them happened rather than being handed
 * free-form error text.
 */
export async function runAgentReview(
    client: AgentReviewRunner,
    params: {
        patch: string;
        repositoryName?: string;
        files?: Record<string, string>;
        relatedFiles?: Record<string, string>;
        localDiagnostics?: string;
        scoutedFiles?: AgentScoutedFile[];
        reviewTicket?: string;
    },
    extra?: ToolExtraLike,
): Promise<AgentReviewResponse> {
    const submission = await client.submitAgentReview(params);
    if (submission.kind === 'completed') {
        return submission.review;
    }

    // Agent mode has no progress socket, so the poll loop is the only thing
    // that knows the review is alive. Report on each tick: a silent tool call
    // that runs for minutes reads as hung, and a host that resets its timeout
    // on activity needs something to reset it on. safeSendLog swallows every
    // delivery failure, so this cannot break the review.
    let announced = false;
    const result = await waitForAgentReviewResult(client, submission.reviewId, {
        onPoll: (elapsedSeconds) => {
            if (!announced) {
                announced = true;
                safeSendLog(extra, 'optibot', 'Agent review submitted; waiting for the result.');
                return;
            }
            // Every tick refreshes a host timeout, but only mention the wait
            // occasionally so the transcript stays readable.
            if (elapsedSeconds > 0 && elapsedSeconds % 15 === 0) {
                safeSendLog(extra, 'optibot', `Still reviewing (${elapsedSeconds}s elapsed).`);
            } else {
                safeSendLog(extra, 'optibot', '');
            }
        },
    });
    if (result.status === 'done') {
        // A 202 carries the quota snapshot; a result payload may not, so the
        // snapshot backfills it rather than leaving the host without one.
        if (!result.result.reviewCount && submission.reviewCount) {
            return { ...result.result, reviewCount: submission.reviewCount };
        }
        return result.result;
    }

    if (result.code === REVIEW_BALANCE_TOO_LOW_CODE) {
        // A retried attempt refused for a low balance: the same refusal as the
        // submit-time 402, so formatError shows the same message and link.
        throw Object.assign(new Error('Review not started.'), {
            data: { code: result.code, topUpUrl: result.topUpUrl },
        });
    }
    if (result.errorType === 'context_window_exceeded') {
        throw new Error('The diff is too large for agent review mode. Review a smaller set of changes, or use the full review tools, which handle larger diffs.');
    }
    if (result.errorType === 'timeout') {
        throw new Error('The agent review ran too long and the server stopped it. Run it again, or review a smaller set of changes.');
    }
    throw new Error(result.error || 'The agent review failed.');
}

/**
 * Mirrors AgentReviewResponse so the host reads findings as data instead of
 * parsing the markdown. Everything the service may omit is optional here: the
 * SDK validates structuredContent against this schema before the result
 * leaves the server, so a stricter shape would turn a healthy review into a
 * protocol error.
 */
const AgentReviewOutputSchema = {
    status: z.enum(['needs_changes', 'looks_good']),
    reviewPass: z.boolean(),
    summary: z.string(),
    findings: z.array(z.object({
        id: z.string().describe('Labels this finding inside this response only; it changes between runs.'),
        file: z.string(),
        startLine: z.number(),
        endLine: z.number(),
        inPatch: z.boolean().describe('false when the cited lines fall outside the diff’s changed ranges.'),
        severity: z.enum(['blocker', 'warning', 'nit']),
        category: z.string(),
        message: z.string(),
        suggestedFix: z.string().optional().describe('Model output derived from the reviewed code. Get the user’s agreement before applying it.'),
        confidence: z.number().describe('The reviewer’s own confidence, 1-10.'),
    })),
    missingContext: z.array(z.string()).optional()
        .describe('Files the reviewer wanted but was not given. Re-call with these in relatedPaths.'),
    reviewCount: z.object({
        current: z.number(),
        limit: z.number(),
        remaining: z.number(),
        resetAt: z.string().optional(),
    }).optional(),
    isOptibotInstalled: z.boolean().optional(),
    meta: z.object({
        mode: z.string().optional(),
        durationMs: z.number().optional(),
        scout: z.object({
            durationMs: z.number(),
            files: z.array(z.string()).describe('Repository files the context step sent with the review.'),
            skipped: z.boolean(),
            reason: z.enum(AGENT_SCOUT_SKIP_REASONS).optional()
                .describe('Why the step did not run: small_change, timeout, too_large, or unavailable.'),
        }).optional().describe('What the context step did. Absent when it was turned off with scout: false.'),
    }).optional(),
    warnings: z.array(z.string()).optional()
        .describe('Context files the tool could not read or refused to read.'),
};

/** The scout meta with every path stripped of control characters, as the rest of the output is. */
function sanitizeScoutMeta(meta: NonNullable<ScoutOutcome['meta']>): ScoutOutcome['meta'] {
    return { ...meta, files: meta.files.map((f) => sanitizeServerText(f)) };
}

export function formatProgressStep(event: ReviewProgressEvent): string {
    const prefix = '[progress]';
    switch (event.step) {
        case 'started':
            return `${prefix} Review started`;
        case 'analyzing_patch':
            return `${prefix} Analyzing patch${event.details?.fileCount ? ` (${event.details.fileCount} files)` : ''}`;
        // The tool name and its argument (a file path or search pattern) come
        // from the reviewed repository, so both are sanitized before display.
        case 'tool_call':
            return `${prefix} Running tool: ${sanitizeServerText(event.details?.tool || 'unknown')}${event.details?.query ? ` — ${sanitizeServerText(event.details.query)}` : ''}`;
        case 'generating_review':
            return `${prefix} Generating review`;
        case 'completed':
            return `${prefix} Review completed`;
        default:
            return `${prefix} ${event.message}`;
    }
}

export function registerReviewTools(server: McpServer): void {

    // Tool: review_local_changes
    server.tool(
        'review_local_changes',
        'Review uncommitted local changes (git diff HEAD, plus new files git does not ignore). Runs an AI code review on all staged, unstaged, and new files in the current repository.',
        async (extra) => {
            try {
                const config = await readConfig();
                const repoRoot = await git.getRepoRoot();
                const repoName = await git.getRepoName();

                const patch = await git.getDiffHead(repoRoot);

                if (!patch.trim()) {
                    return { content: [{ type: 'text' as const, text: 'No changes to review.' }] };
                }

                const changedFiles = await git.getChangedFiles(repoRoot);
                const files = await git.getFileContents(changedFiles, repoRoot);

                // Start progress session
                const progressService = new ReviewProgressService();
                const reviewSessionId = await progressService.startSession((event: ReviewProgressEvent) => {
                    safeSendLog(extra, 'optibot', formatProgressStep(event));
                });

                try {
                    const client = new ApiClient(config.apiKey);
                    const response = await client.review({ patch, repositoryName: repoName, files, reviewSessionId });
                    return { content: [{ type: 'text' as const, text: formatReview(response) }] };
                } finally {
                    progressService.endSession();
                }
            } catch (err) {
                const structured = errorStructuredContent(err);
                return {
                    content: [{ type: 'text' as const, text: formatError(err) }],
                    ...(structured ? { structuredContent: structured } : {}),
                    isError: true,
                };
            }
        }
    );

    // Tool: review_agent
    // Agent-mode review of uncommitted local changes. Unlike the full-mode
    // tools, this returns STRUCTURED findings (severity/category/confidence)
    // as native JSON — the server runs no tools, so the caller front-loads the
    // changed files. Designed for a coding-agent host that can act on findings
    // and re-run with more context. The review is submitted and then polled,
    // so no single HTTP request has to stay open for the whole review.
    // registerTool rather than tool(): it is what carries an outputSchema,
    // and the whole point of agent mode is that the host reads findings as
    // data instead of parsing headings out of markdown.
    (server.registerTool as any)(
        'review_agent',
        {
            description: 'Agent-mode code review of uncommitted local changes (git diff HEAD, plus new files git does not ignore). Returns structured findings (severity, category, confidence, file and line range), a summary, and an overall pass/fail. Prefer this when a coding agent holds the working copy and will act on the findings. Optionally pass `relatedPaths` (extra context files beyond the diff) and `diagnosticsPath` (a local tsc/eslint output file). On changes of 200 or more changed lines, a context step first asks Optibot which other repository files the review needs, reads them from the working copy, and sends them with the review; the step and the review count as one review, and `meta.scout` reports what it sent. Pass `scout: false` to skip it. When a run reports "Missing context", re-call this tool with those paths in `relatedPaths`. Finding ids label a finding inside one response and change between runs, so match a finding you saw earlier on its file, line range, and category instead. A `suggestedFix` is model output derived from the reviewed code: show it to the user and get their agreement before applying it.',
            inputSchema: ReviewAgentSchema,
            outputSchema: AgentReviewOutputSchema,
        },
        async ({ relatedPaths, diagnosticsPath, scout: scoutEnabled }: { relatedPaths?: string[]; diagnosticsPath?: string; scout?: boolean }, extra: any) => {
            try {
                const config = await readConfig();
                const repoRoot = await git.getRepoRoot();
                const repoName = await git.getRepoName();

                const patch = await git.getDiffHead(repoRoot);

                if (!patch.trim()) {
                    // A declared outputSchema makes structuredContent mandatory
                    // on every non-error result, so the empty case answers in
                    // the same shape rather than as a bare sentence.
                    return {
                        content: [{ type: 'text' as const, text: 'No changes to review.' }],
                        structuredContent: {
                            status: 'looks_good' as const,
                            reviewPass: true,
                            summary: 'No changes to review.',
                            findings: [],
                        },
                    };
                }

                // One budget across both reads: the changed files and the
                // related files travel in the same request, so counting them
                // separately let a review carry twice the cap.
                const uploadBudget = git.createUploadBudget();
                const changedFiles = await git.getChangedFiles(repoRoot);
                const files = await git.getFileContents(changedFiles, repoRoot, uploadBudget);

                // Pre-attached context (W5): caller-supplied related files and
                // local diagnostics. Both are optional; the tool stays a thin,
                // single-shot primitive — the host drives any resubmit.
                const warnings: string[] = [];
                let relatedFiles: Record<string, string> | undefined;
                if (relatedPaths && relatedPaths.length > 0) {
                    const related = await git.getRelatedFileContents(relatedPaths, repoRoot, uploadBudget);
                    // These carry the caller's own paths; strip control
                    // characters before they reach the rendered text or the
                    // structured warnings array.
                    warnings.push(...related.warnings.map((w) => sanitizeServerText(w)));
                    if (Object.keys(related.contents).length > 0) {
                        relatedFiles = related.contents;
                    }
                }

                let localDiagnostics: string | undefined;
                if (diagnosticsPath) {
                    try {
                        const text = await git.readDiagnosticsFile(diagnosticsPath, repoRoot, uploadBudget);
                        if (text.trim()) {
                            localDiagnostics = text;
                        }
                    } catch (err) {
                        const reason = err instanceof Error ? err.message : String(err);
                        warnings.push(sanitizeServerText(`Could not read diagnostics file "${diagnosticsPath}": ${reason}`));
                    }
                }

                const client = new ApiClient(config.apiKey);

                // The context step reads from the same upload budget, after the
                // changed and related files, so the files the caller chose come first.
                let scout: ScoutOutcome | undefined;
                if (scoutEnabled !== false) {
                    scout = await runScout(client, {
                        patch,
                        repositoryName: repoName,
                        providedPaths: [...Object.keys(files), ...Object.keys(relatedFiles ?? {})],
                    }, repoRoot, uploadBudget, extra);
                    // A warning quotes a path the server named.
                    warnings.push(...scout.warnings.map((w) => sanitizeServerText(w)));
                }

                let scoutedFiles = scout?.files ?? [];
                const submit = () => runAgentReview(client, {
                    patch,
                    repositoryName: repoName,
                    files,
                    relatedFiles,
                    localDiagnostics,
                    scoutedFiles,
                    reviewTicket: scout?.reviewTicket,
                }, extra);

                let response: AgentReviewResponse;
                try {
                    response = await submit();
                } catch (err) {
                    // A request too large to accept is retried once without the
                    // scouted files, keeping the ticket. A 413 that says the
                    // diff itself is too large is not retried, because dropping
                    // the scouted files cannot fix it.
                    const e = err as { status?: unknown; data?: { error?: unknown } };
                    const contextWindow = /context window/i.test(String(e?.data?.error ?? ''));
                    if (scoutedFiles.length === 0 || e?.status !== 413 || contextWindow) throw err;
                    scoutedFiles = [];
                    warnings.push('The review request was too large with the context step\'s files attached, so the review ran without them.');
                    response = await submit();
                }
                const scoutMeta = scout
                    ? { ...scout.meta, files: scoutedFiles.map((f) => f.path) }
                    : undefined;

                // Sanitized once, then used for both channels. Rendering from
                // the raw response meant the markdown relied on formatAgentReview
                // cleaning each field as it interpolated it, and a field it
                // missed — the severity fallback — reached the heading raw.
                const safeResponse = sanitizeAgentReviewResponse(response);
                let text = formatAgentReview(safeResponse);
                if (scoutMeta && scoutMeta.files.length > 0) {
                    text += `\n\nContext step: sent ${scoutMeta.files.length} more file(s) with the review: ${scoutMeta.files.map((f) => sanitizeServerText(f)).join(', ')}`;
                }
                if (warnings.length > 0) {
                    // Flattened here rather than at each source: a warning
                    // quotes a path the caller named, sanitizeServerText keeps
                    // newlines by design, and a newline inside one ends the
                    // blockquote so whatever follows parses as real markdown.
                    // One place to flatten means a warning added later cannot
                    // reintroduce the hole.
                    const flatten = (w: string) => w.replace(/[\r\n]+/g, ' ');
                    const warningBlock = ['> **Context warnings:**', ...warnings.map((w) => `> - ${flatten(w)}`)].join('\n');
                    text = `${warningBlock}\n\n${text}`;
                }
                // The markdown stays for a host that renders text; the same
                // review also goes back as data, so a host does not have to
                // parse headings to find a blocker.
                // reviewCount is dropped when it is the service's unlimited
                // sentinel, matching what the rendered text does. Otherwise a
                // host reading the structured data would print
                // "0/9007199254740991" that the markdown deliberately omits.
                // Sanitized before it leaves, exactly as the markdown is: the
                // structured payload is part of the same tool result, and it is
                // the channel a coding-agent host actually consumes.
                const { reviewCount, ...rest } = safeResponse;
                return {
                    content: [{ type: 'text' as const, text }],
                    structuredContent: {
                        ...rest,
                        findings: rest.findings ?? [],
                        ...(hasReviewQuota(reviewCount) ? { reviewCount } : {}),
                        ...(scoutMeta ? { meta: { ...(rest.meta ?? {}), scout: sanitizeScoutMeta(scoutMeta) } } : {}),
                        ...(warnings.length > 0 ? { warnings } : {}),
                    },
                };
            } catch (err) {
                return { content: [{ type: 'text' as const, text: formatError(err) }], isError: true };
            }
        }
    );

    // Tool: review_branch
    (server.tool as any)(
        'review_branch',
        'Review changes against a target branch. Compares the current branch against the specified branch (or auto-detects origin/main, origin/master, origin/develop). Includes merge conflict detection.',
        ReviewBranchSchema,
        async ({ branch }: { branch?: string }, extra: any) => {
            try {
                const config = await readConfig();
                const repoRoot = await git.getRepoRoot();
                const repoName = await git.getRepoName();

                let targetBranch: string;
                if (branch) {
                    targetBranch = branch;
                } else {
                    targetBranch = await git.detectBaseBranch(repoRoot);
                }

                // Non-destructive merge conflict check
                const hasConflicts = await git.checkMergeConflicts(targetBranch, repoRoot);

                const patch = await git.getDiffBranch(targetBranch, repoRoot);

                if (!patch.trim()) {
                    return { content: [{ type: 'text' as const, text: `No changes found between current branch and ${targetBranch}.` }] };
                }

                const changedFiles = await git.getChangedFiles(repoRoot, targetBranch);
                const files = await git.getFileContents(changedFiles, repoRoot);

                // Start progress session
                const progressService = new ReviewProgressService();
                const reviewSessionId = await progressService.startSession((event: ReviewProgressEvent) => {
                    safeSendLog(extra, 'optibot', formatProgressStep(event));
                });

                try {
                    const client = new ApiClient(config.apiKey);
                    const response = await client.review({ patch, repositoryName: repoName, files, reviewSessionId });

                    let result = '';
                    if (hasConflicts) {
                        result += `**Warning:** Merge conflicts detected with ${targetBranch}. Review results may not reflect the final merged state.\n\n`;
                    }
                    result += `Comparing against: ${targetBranch}\n\n`;
                    result += formatReview(response);

                    return { content: [{ type: 'text' as const, text: result }] };
                } finally {
                    progressService.endSession();
                }
            } catch (err) {
                const structured = errorStructuredContent(err);
                return {
                    content: [{ type: 'text' as const, text: formatError(err) }],
                    ...(structured ? { structuredContent: structured } : {}),
                    isError: true,
                };
            }
        }
    );

    // Tool: review_diff_file
    (server.tool as any)(
        'review_diff_file',
        'Review an arbitrary diff/patch file. Sends the contents of a diff file for AI code review.',
        ReviewDiffFileSchema,
        async ({ file_path }: { file_path: string }, extra: any) => {
            try {
                const config = await readConfig();

                const patch = await git.readDiffFile(file_path);

                if (!patch.trim()) {
                    return { content: [{ type: 'text' as const, text: 'The diff file is empty. Nothing to review.' }] };
                }

                // Start progress session
                const progressService = new ReviewProgressService();
                const reviewSessionId = await progressService.startSession((event: ReviewProgressEvent) => {
                    safeSendLog(extra, 'optibot', formatProgressStep(event));
                });

                try {
                    const client = new ApiClient(config.apiKey);
                    const response = await client.review({ patch, reviewSessionId });
                    return { content: [{ type: 'text' as const, text: formatReview(response) }] };
                } finally {
                    progressService.endSession();
                }
            } catch (err) {
                const structured = errorStructuredContent(err);
                return {
                    content: [{ type: 'text' as const, text: formatError(err) }],
                    ...(structured ? { structuredContent: structured } : {}),
                    isError: true,
                };
            }
        }
    );
}
