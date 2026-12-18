/**
 * Transcription and vision indexing start from a person's click, never from a
 * file being added (owner decision 2026-11-15).
 *
 * Adding a file never transcribes it, whatever this switch says: the queue on
 * add, the scan cron and the in-tab idle runner were removed on 2026-12-14.
 * The person presses Transcribe and picks where it runs.
 *
 * `AUTO_MEDIA_ANALYSIS=1` still brings back the other automatic paths: look
 * tagging and vision indexing on a save, and a pipeline run transcribing a
 * file so it has something to clip.
 */
export function autoMediaAnalysisOn(): boolean {
	return process.env.AUTO_MEDIA_ANALYSIS === "1";
}
