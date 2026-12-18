/**
 * MediaEditorContext decouples the editor host/export UI from the auth flow of
 * the page that mounts them. The same editor components are used from:
 *
 *   - App pages (`/app/media/editor/[id]`, route `/workspace/…`) — auth
 *     via the `ae_session` cookie.
 *   - GHL Custom Page (`/ext/media/editor/[id]`) — auth via the signed
 *     `ae_session` cookie, context is `locationId` / `companyId`.
 *
 * We pass an explicit context object so each surface can wire its own API
 * endpoints, form fields, and post-clone navigation URLs without branching
 * inside the shared components.
 */
export interface MediaEditorContext {
	/** Full URL prefix for template CRUD (e.g. `/api/editor/shotstack-templates`). */
	templatesApiBase: string;
	/** Query string (without leading `?`) appended to every templates API call. */
	templatesApiQuery: string;
	/** Full URL of the browser-render endpoint. */
	browserRenderUrl: string;
	/** Extra form fields appended to each render upload for re-verification. */
	browserRenderFields: Record<string, string>;
	/** URL prefix for the editor page (e.g. `/app/media/editor`). */
	editorUrlPrefix: string;
	/** URL of the "Back to templates" link. */
	backUrl: string;
	thumbnailUploadUrl?: string;
	imageUploadUrl?: string;
	videoUploadUrl?: string;
	presignedUploadUrl?: string;
	confirmUploadUrl?: string;
	/** When set, the export bridge resolves GHL-direct vs Supabase before uploading. */
	resolveUploadTargetUrl?: string;
	/** Base URL for the account library's items (`/api/library/media`). */
	projectMediaUrl?: string;
	/** Internal user id, used to build connect links for cloud accounts. */
	userId?: string;
	/** URL that lists the user's accessible GHL locations (owned + shared). */
	ghlLocationsUrl?: string;
	/** URL for browsing a GHL location's media library. */
	ghlBrowseUrl?: string;
	/** URL for browsing the user's shared "My Files" GHL storage. */
	ghlBrowseSharedUrl?: string;
	/** URL of the federated cross-source media search aggregator. */
	mediaSearchUrl?: string;
	/** HighLevel location still on pending / pending-link tokens. */
	ghlActivation?: { needed: boolean; installUrl: string | null } | null;
}
