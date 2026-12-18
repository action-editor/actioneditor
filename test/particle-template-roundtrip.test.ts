import assert from "node:assert/strict";

/**
 * Particle emitters have no ShotStack primitive, so — like masks — they persist
 * inside the `__OPENREEL_EXT__` merge blob. Particles were the confirmed render
 * failure this covers: they animated in the editor preview and then vanished
 * from the exported MP4, because they only ever existed on a runtime singleton.
 *
 * Mirrors test/mask-template-roundtrip.test.ts, including the carry-forward
 * rules, which are the easy thing to get wrong.
 */

import {
	buildExtensionsFromEngines,
	readExtensionsFromProject,
	writeExtensionsToProject,
	type ParticleEngineLike,
	type ProjectLike,
} from "../lib/editor/ext-sync";
import type { ParticleEffectExt } from "../lib/editor/extensions";

function makeEffect(id: string, clipId: string): ParticleEffectExt {
	return {
		id,
		clipId,
		type: "confetti",
		startTime: 1.25,
		duration: 2.5,
		enabled: true,
		config: {
			particleCount: 240,
			speed: 320,
			speedVariance: 60,
			gravity: 180,
			wind: { x: 12, y: 0, z: 0 },
			turbulence: 8,
			colors: ["#ff2d55", "#ffcc00", "#34c759"],
			size: { min: 3, max: 11 },
			opacity: { start: 1, end: 0 },
			lifetime: { min: 0.4, max: 1.8 },
			emissionRate: 90,
			emissionShape: "rectangle",
			emissionRadius: 24,
			rotationSpeed: 1.5,
			fadeIn: 0.1,
			fadeOut: 0.35,
			blendMode: "add",
		},
	};
}

function engineWith(effects: ParticleEffectExt[]): ParticleEngineLike {
	return { getAllEffects: () => effects };
}

/** Save into a project's merge, then reload as the editor would. */
function roundTrip(project: ProjectLike): ReturnType<typeof readExtensionsFromProject> {
	const cloned = JSON.parse(JSON.stringify(project)) as ProjectLike;
	return readExtensionsFromProject(cloned);
}

// ── Particles survive the full save → JSONB → load round-trip ──
{
	const effect = makeEffect("particle-1", "clip-1");
	const project: ProjectLike = { timeline: { tracks: [] } };

	const ext = buildExtensionsFromEngines({
		particleEngine: engineWith([effect]),
		project,
		existing: null,
	});
	assert.equal(ext.particles?.length, 1, "effect is collected from the engine");

	writeExtensionsToProject(project, ext);
	const reloaded = roundTrip(project);

	assert.ok(reloaded, "extensions blob is present after round-trip");
	assert.equal(reloaded?.particles?.length, 1, "effect survives the round-trip");
	assert.deepEqual(
		reloaded?.particles?.[0],
		effect,
		"every field survives verbatim, including the nested config",
	);
}

// ── A save with no particle source must not drop previously saved particles ──
{
	const effect = makeEffect("particle-1", "clip-1");
	const ext = buildExtensionsFromEngines({
		project: { timeline: { tracks: [] } },
		existing: { v: 1, particles: [effect] },
	});
	assert.equal(
		ext.particles?.length,
		1,
		"particles carry forward when the save has no engine and no project particles",
	);
}

// ── An engine reporting zero effects must be able to clear them ──
{
	const effect = makeEffect("particle-1", "clip-1");
	const ext = buildExtensionsFromEngines({
		particleEngine: engineWith([]),
		project: { timeline: { tracks: [] } },
		existing: { v: 1, particles: [effect] },
	});
	assert.equal(
		ext.particles,
		undefined,
		"deleting the last effect is persisted rather than resurrected from `existing`",
	);
}

// ── Pipeline saves pass a project with particles already packed ──
{
	const effect = makeEffect("particle-2", "clip-9");
	const ext = buildExtensionsFromEngines({
		project: { timeline: { tracks: [] }, particles: [effect] },
		existing: null,
	});
	assert.equal(
		ext.particles?.length,
		1,
		"particles are read off the project when no engine is given",
	);
	assert.equal(ext.particles?.[0].id, "particle-2", "the right effect is picked up");
}

// ── The engine wins over a stale project copy ──
{
	const ext = buildExtensionsFromEngines({
		particleEngine: engineWith([makeEffect("engine-effect", "clip-1")]),
		project: { timeline: { tracks: [] }, particles: [makeEffect("stale", "clip-1")] },
		existing: null,
	});
	assert.equal(ext.particles?.length, 1, "only one source is used");
	assert.equal(ext.particles?.[0].id, "engine-effect", "the live engine is authoritative");
}

// ── Particles alone are enough to write the blob ──
{
	// `writeExtensionsToProject` no-ops on empty extensions; a project whose
	// only OpenReel data is a particle emitter must still persist.
	const project: ProjectLike = { timeline: { tracks: [] } };
	writeExtensionsToProject(project, { v: 1, particles: [makeEffect("p", "c")] });
	assert.ok(
		readExtensionsFromProject(project)?.particles?.length,
		"a particles-only extensions blob is not treated as empty",
	);
}

// ── Particles don't disturb masks or other extension blocks ──
{
	const project: ProjectLike = { timeline: { tracks: [] } };
	const ext = buildExtensionsFromEngines({
		particleEngine: engineWith([makeEffect("p", "c")]),
		maskEngine: { getAllMasks: () => [{ id: "m", clipId: "c" } as never] },
		project,
		existing: {
			v: 1,
			avatars: { "clip-a": { foo: "bar" } as never },
		},
	});
	writeExtensionsToProject(project, ext);
	const reloaded = roundTrip(project);
	assert.ok(reloaded?.particles?.length, "particles persisted");
	assert.ok(reloaded?.masks?.length, "masks still persisted alongside");
	assert.ok(reloaded?.avatars?.["clip-a"], "avatars still carried forward");
}

console.log("particle-template-roundtrip: all assertions passed");
