import React, { useState } from "react";
import { FolderOpen, Loader2, Search } from "lucide-react";
import { useTranslations } from "use-intl";
import { Button, Input, Label } from "@actioneditor/ui";
import { type SavedJob, savedJobResults } from "@/lib/compute/hf-saved-jobs";
import { toast } from "../../stores/notification-store";

const KINDS = ["image", "edit", "video", "talk", "interview"] as const;

/**
 * "Open a saved job" on the Hugging Face card (lib/compute/hf-saved-jobs.ts): the jobs kept in the
 * person's bucket, newest first or found by job id, and each one's pictures and clips back into the
 * media library. A guest's too: the tab reads the bucket with the sign-in kept in this browser.
 */
export function HfSavedJobs({ bucket }: { bucket: string }) {
  const t = useTranslations("computeConnections");
  const [jobs, setJobs] = useState<SavedJob[] | null>(null);
  const [query, setQuery] = useState("");
  const [busy, setBusy] = useState<string | null>(null);

  const list = async (id: string | null) => {
    setBusy(id ? "find" : "list");
    try {
      const { listHfSavedJobs } = await import("../../services/hf-saved-jobs");
      setJobs((await listHfSavedJobs(id)).jobs.slice(0, 50));
    } catch (e) {
      toast.error(e instanceof Error ? e.message : t("failed"));
    } finally {
      setBusy(null);
    }
  };

  const open = async (job: SavedJob) => {
    setBusy(job.folder);
    try {
      const [{ editorOpenSavedJob }, { buildImageRenderContext }] = await Promise.all([
        import("../../services/mcp-editor-ops"),
        import("../../services/mcp-relay-handlers"),
      ]);
      const done = await editorOpenSavedJob(buildImageRenderContext(), { op: "open", folder: job.folder }, () => {});
      toast.success(t("savedJobsOpened", { title: String(done.title || job.id) }));
    } catch (e) {
      toast.error(e instanceof Error ? e.message : t("failed"));
    } finally {
      setBusy(null);
    }
  };

  const kind = (k: string) => ((KINDS as readonly string[]).includes(k) ? t(`savedKind.${k as (typeof KINDS)[number]}`) : k);
  const when = (iso: string) => {
    const d = new Date(iso);
    return Number.isNaN(d.getTime()) ? iso : d.toLocaleString();
  };

  return (
    <div className="space-y-2 pt-2" data-testid="hf-saved-jobs">
      <p className="font-medium text-text-primary">{t("savedJobs")}</p>
      <p>{t("savedJobsHelp", { bucket })}</p>
      <form
        className="flex items-end gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          void list(query.trim() || null);
        }}
      >
        <div className="flex-1 space-y-1">
          <Label htmlFor="hf-saved-job-id" className="text-xs">
            {t("savedJobsIdLabel")}
          </Label>
          <Input id="hf-saved-job-id" className="h-8" placeholder="72398b14e7" value={query} onChange={(e) => setQuery(e.target.value)} />
        </div>
        <Button type="submit" size="sm" variant="secondary" disabled={busy != null}>
          {busy === "find" || busy === "list" ? <Loader2 className="w-3 h-3 animate-spin" aria-hidden="true" /> : <Search className="w-3 h-3" aria-hidden="true" />}
          {query.trim() ? t("savedJobsFind") : t("savedJobsShow")}
        </Button>
      </form>
      {jobs && jobs.length === 0 ? <p role="status">{t("savedJobsNone")}</p> : null}
      {jobs && jobs.length > 0 ? (
        <ul className="space-y-1" aria-label={t("savedJobs")}>
          {jobs.map((job) => (
            <li key={job.folder} className="flex items-center justify-between gap-2 rounded border border-border/70 px-2 py-1">
              <span className="min-w-0">
                <span className="text-text-primary">{kind(job.kind)}</span> · {when(job.startedAt)} · {t("savedJobsFiles", { count: savedJobResults(job).length })}
                <span className="block truncate text-10px text-text-muted">{job.id}</span>
              </span>
              <Button
                size="sm"
                variant="ghost"
                disabled={busy != null || job.outputs.length === 0}
                onClick={() => void open(job)}
                aria-label={t("savedJobsOpenLabel", { kind: kind(job.kind), id: job.id })}
              >
                {busy === job.folder ? <Loader2 className="w-3 h-3 animate-spin" aria-hidden="true" /> : <FolderOpen className="w-3 h-3" aria-hidden="true" />}
                {t("savedJobsOpen")}
              </Button>
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}
