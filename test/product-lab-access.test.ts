import assert from "node:assert/strict";
import { canGenerateOnOffer, roleSatisfies, type OfferMembership } from "../lib/product-lab/access";

const base = {
	ownerId: "owner",
	offerId: "offer",
	collaboratorsMayGenerate: true,
} satisfies Omit<OfferMembership, "role">;

assert.equal(roleSatisfies("owner", "editor"), true);
assert.equal(roleSatisfies("viewer", "editor"), false);
assert.equal(canGenerateOnOffer({ ...base, role: "owner" }), true);
assert.equal(canGenerateOnOffer({ ...base, role: "editor" }), true);
assert.equal(canGenerateOnOffer({ ...base, role: "viewer" }), false);
assert.equal(
	canGenerateOnOffer({ ...base, role: "editor", collaboratorsMayGenerate: false }),
	false,
);

console.log("product-lab-access: ok");
