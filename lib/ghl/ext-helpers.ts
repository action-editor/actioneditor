export function ghlLocationAccessDecision(opts: {
	hasContextIds: boolean;
	connectionCount: number;
	userHasAccess: boolean;
}): "ok" | "forbidden_location" {
	if (!opts.hasContextIds || opts.connectionCount === 0) return "ok";
	return opts.userHasAccess ? "ok" : "forbidden_location";
}

export function ghlContextQs(sp: {
	location_id?: string | null;
	locationId?: string | null;
	company_id?: string | null;
	companyId?: string | null;
	inspiration?: string | null;
}): string {
	const qs = new URLSearchParams();
	const locationId = sp.location_id || sp.locationId || "";
	const companyId = sp.company_id || sp.companyId || "";
	if (locationId) qs.set("location_id", locationId);
	if (companyId) qs.set("company_id", companyId);
	if (sp.inspiration === "1") qs.set("inspiration", "1");
	const s = qs.toString();
	return s ? `?${s}` : "";
}
