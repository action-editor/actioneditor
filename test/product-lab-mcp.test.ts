import assert from "node:assert/strict";
import { ALL_TOOLS } from "../lib/mcp/registry";
import {
	MCP_DOC_SLUGS,
	getMcpDoc,
	readMcpDocMarkdownByUri,
	renamedMcpDocSlug,
} from "../lib/mcp/markdown-loader";
import { plannerExpandPrompt, listingRewriteSystemPrompt } from "../lib/product-lab/prompts";
import { applyMediaPreference } from "../lib/product-lab/media";
import { cloneItemsForDuplicate } from "../lib/product-lab/duplicate";
import { OfferInviteError } from "../lib/product-lab/invite";
import { heuristicProductPlan, type ProductLabIntake } from "../lib/product-lab";

const NAMES = [
	"product_lab_catalog",
	"product_lab_list",
	"product_lab_get",
	"product_lab_create",
	"product_lab_update",
	"product_lab_delete",
	"product_lab_duplicate",
	"product_lab_plan",
	"product_lab_rewrite_listing",
	"product_lab_add_item",
	"product_lab_attach_file",
	"product_lab_update_item",
	"product_lab_remove_item",
	"product_lab_build_item",
	"product_lab_build",
	"product_lab_zip",
	"product_lab_share",
	"product_lab_unshare",
	"product_lab_list_shares",
	"product_lab_revoke_invite",
	"product_lab_accept_invite",
	"product_lab_status",
	"product_lab_list_local_documents",
	"product_lab_attach_local_document",
];

{
	const registered = new Set(ALL_TOOLS.map((t) => t.name));
	for (const name of NAMES) {
		assert.ok(registered.has(name), name);
		const tool = ALL_TOOLS.find((t) => t.name === name);
		assert.ok(tool, name);
		const browser = name.endsWith("_local_document") || name.endsWith("_local_documents");
		assert.equal(tool?.runtime, browser ? "browser" : "server", name);
	}
	assert.ok(MCP_DOC_SLUGS.includes("product-lab"));
	assert.ok(MCP_DOC_SLUGS.includes("image-to-template"));
	// The doc was ad-templates; old slugs and skill URIs still resolve to it.
	assert.equal(getMcpDoc("ad-templates")?.slug, "image-to-template");
	assert.equal(renamedMcpDocSlug("constructor"), undefined);
	assert.match(readMcpDocMarkdownByUri("action-editor://skills/ad-templates"), /^# Image to template/);
	assert.match(readMcpDocMarkdownByUri("extensible-content://skills/ad-templates"), /^# Image to template/);
	const local = ALL_TOOLS.find((t) => t.name === "product_lab_list_local_documents");
	const attach = ALL_TOOLS.find((t) => t.name === "product_lab_attach_local_document");
	assert.match(local?.description ?? "", /desktop browser/);
	assert.match(attach?.description ?? "", /IndexedDB/);
}

{
	assert.match(plannerExpandPrompt("{}"), /Pass 2/);
	assert.match(listingRewriteSystemPrompt(), /salesCopy/);
}

{
	const intake: ProductLabIntake = {
		niche: "clipping coaches",
		problem: "first 10 posts",
		audience: "new clippers",
		priceUsd: 17,
		productType: "toolkit",
		media: ["pdf", "worksheet"],
	};
	const planned = heuristicProductPlan(intake);
	assert.ok(planned.assets.some((a) => a.kind === "slideshow" || a.kind === "talking_avatar" || a.kind === "images"));
	const filtered = applyMediaPreference(planned, intake);
	assert.ok(filtered.assets.every((a) => a.kind === "pdf" || a.kind === "worksheet" || a.kind === "file" || (a.kind === "images" && /cover/i.test(a.title))));
	assert.ok(filtered.assets.some((a) => a.kind === "pdf" || a.kind === "worksheet"));
}

{
	const cloned = cloneItemsForDuplicate([
		{
			id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
			role: "core",
			kind: "pdf",
			source: "generated",
			title: "Guide",
			brief: "b",
			valueUsd: 27,
			status: "ready",
			sortOrder: 0,
			documentId: "doc_1",
			libraryFileId: "https://example.com/a.pdf",
			libraryFileUrl: "https://example.com/a.pdf",
			pipelineId: "pipe_1",
			jobId: "job_1",
			lastBuiltBy: "user_1",
		},
	]);
	assert.equal(cloned[0].status, "draft");
	assert.notEqual(cloned[0].id, "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa");
	assert.equal(cloned[0].documentId, undefined);
	assert.equal(cloned[0].libraryFileId, undefined);
	assert.equal(cloned[0].pipelineId, undefined);
	assert.equal(cloned[0].jobId, undefined);
}

{
	const err = new OfferInviteError("Invite not found", 404);
	assert.equal(err.status, 404);
	assert.equal(err.name, "OfferInviteError");
}

console.log("product-lab-mcp: ok");
