import { useEffect, useState } from "react";
import { resolvePanelPipeline } from "./mobile-pipeline-panels";
import { useEditorTemplateId } from "./editor-template-id";
import { useUIStore } from "../stores/ui-store";

/**
 * Resolves which pipeline the editor's pipeline-aware panels (review rail,
 * schedule panel) should scope to.
 *
 * Priority: the OPEN TEMPLATE's pipeline (looked up from its pipeline_queue
 * row via the collaborator-aware `templateId` endpoint), falling back to an
 * explicitly-selected pipeline. Pass `preferSelected` to invert that (hamburger
 * / overlay: the sidebar-selected pipeline wins). When neither resolves - e.g.
 * single-video generation mode where the template isn't part of a pipeline -
 * `pipelineId` is null and callers should hide their panel. The choice itself
 * is resolvePanelPipeline (mobile-pipeline-panels.ts), shared by every layout.
 *
 * `resolving` is true only while the template lookup is in flight AND no
 * `selectedPipelineId` fallback is available, so panels can avoid flashing in
 * before disappearing.
 *
 * The template is the one open now: after an in-place switch to another
 * template the lookup runs again. It was read once at mount, so a panel kept
 * the first template's pipeline.
 */

export interface EditorPipelineScope {
  /** Effective pipeline id, or null when none resolves (hide the panel). */
  pipelineId: string | null;
  /** True while resolving the template's pipeline with no fallback yet. */
  resolving: boolean;
}

export function useEditorPipelineScope(
  selectedPipelineId?: string | null,
  opts?: { preferSelected?: boolean },
): EditorPipelineScope {
  const templateId = useEditorTemplateId();
  // A guest's templates are in this browser: no account pipeline to look up.
  const guest = useUIStore((s) => s.sessionMode === "guest");
  const lookupKey = !guest && templateId ? templateId : null;
  // The open template's pipeline, with the lookup it answers.
  const [found, setFound] = useState<{
    key: string;
    pipelineId: string | null;
  } | null>(null);

  useEffect(() => {
    if (guest || !templateId) return;
    const key = templateId;
    let cancelled = false;
    void lookupTemplatePipeline(templateId).then((pipelineId) => {
      if (!cancelled) setFound({ key, pipelineId });
    });
    return () => {
      cancelled = true;
    };
  }, [guest, templateId]);

  // undefined = not yet resolved; null = resolved, template is not in a pipeline.
  const templatePipelineId = !lookupKey
    ? null
    : found?.key === lookupKey
      ? found.pipelineId
      : undefined;
  const { pipelineId, resolving } = resolvePanelPipeline({
    selectedPipelineId,
    templatePipelineId,
    preferSelected: Boolean(opts?.preferSelected),
  });

  return { pipelineId, resolving };
}

/**
 * The editor, its Schedule rail and its Review Queue ask together when a
 * template opens: they share one request while it is in flight.
 */
const lookupsInFlight = new Map<string, Promise<string | null>>();

function lookupTemplatePipeline(templateId: string): Promise<string | null> {
  const key = templateId;
  const pending = lookupsInFlight.get(key);
  if (pending) return pending;
  const request = (async () => {
    try {
      const res = await fetch(
        `/api/pipeline-queue?templateId=${encodeURIComponent(templateId)}&limit=1`,
        { credentials: "include" },
      );
      if (!res.ok) return null;
      const { items } = (await res.json()) as {
        items?: Array<{ pipeline_id?: string | null }>;
      };
      return (items ?? [])[0]?.pipeline_id ?? null;
    } catch (err) {
      console.warn("[useEditorPipelineScope] Failed to resolve template pipeline:", err);
      return null;
    }
  })().finally(() => {
    lookupsInFlight.delete(key);
  });
  lookupsInFlight.set(key, request);
  return request;
}
