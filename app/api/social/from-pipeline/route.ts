import { socialEditorContext } from "@/lib/social/board-actions";
import {
	publishPipelineAsSocialPlan,
	SocialPipelineError,
} from "@/lib/social/pipeline";

export async function POST(request: Request) {
	const { userId } = await socialEditorContext();
	if (!userId) {
		return Response.json(
			{ error: "A paying account can turn a pipeline into a plan" },
			{ status: 403 },
		);
	}
	let body: {
		pipelineId?: unknown;
		slug?: unknown;
		title?: unknown;
		mode?: unknown;
		letter?: unknown;
		logoUrl?: unknown;
		salesMessaging?: unknown;
		passwordEnabled?: unknown;
		password?: unknown;
	};
	try {
		body = (await request.json()) as typeof body;
	} catch {
		return Response.json({ error: "Invalid JSON" }, { status: 400 });
	}
	const passwordEnabled = body.passwordEnabled === true;
	const password = typeof body.password === "string" ? body.password : "";
	const accessGiven =
		body.passwordEnabled !== undefined || body.password !== undefined;
	if (passwordEnabled && !password.trim()) {
		return Response.json(
			{ error: "Enter a password, or leave the password off." },
			{ status: 400 },
		);
	}
	try {
		const result = await publishPipelineAsSocialPlan({
			userId,
			pipelineId: typeof body.pipelineId === "string" ? body.pipelineId : "",
			slug: typeof body.slug === "string" ? body.slug : "",
			title: typeof body.title === "string" ? body.title : undefined,
			mode: body.mode === "duplicate" ? "duplicate" : "rename",
			letter: typeof body.letter === "string" ? body.letter : undefined,
			logoUrl: typeof body.logoUrl === "string" ? body.logoUrl : undefined,
			salesMessaging:
				typeof body.salesMessaging === "boolean"
					? body.salesMessaging
					: undefined,
			access: accessGiven ? { passwordEnabled, password } : undefined,
		});
		return Response.json(result, { status: result.created ? 201 : 200 });
	} catch (err) {
		const status = err instanceof SocialPipelineError ? err.status : 400;
		const message =
			err instanceof Error ? err.message : "Could not create the plan";
		return Response.json({ error: message }, { status });
	}
}
