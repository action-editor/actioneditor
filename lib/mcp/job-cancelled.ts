/**
 * Client-safe half of lib/mcp/job-cancel.ts. Editor components check this, and
 * importing the cancel module itself pulled the server job graph (and sharp)
 * into the browser bundle.
 */

/** Written on mcp_jobs.error so the relay will not claim the row. */
export const MCP_JOB_CANCELLED = "Cancelled by caller";

export function isMcpJobCancelled(error: string | null | undefined): boolean {
	return error === MCP_JOB_CANCELLED;
}
