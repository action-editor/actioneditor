/**
 * voice-previews.ts — Stable, pre-generated Kokoro voice preview URLs.
 *
 * Map of Kokoro voiceId → permanent public audio URL. Each clip is the voice
 * speaking its localized "This is a test of {Name} voice in the Action Editor"
 * line (see voice-preview-text.ts). Generated ONCE via ai_preview_voice through a
 * connected browser tab (Kokoro runs in-browser) and baked here, so
 * ai_list_voices and the editor's voice picker can link a preview WITHOUT a
 * per-request browser round-trip.
 *
 * They are the Action Editor project's own files: every site plays them from there and keeps no copy, as
 * docs/developers/run-your-own-site.md ("What runs where") tells the owner of a site.
 *
 * Last regenerated 2026-11-25 with the "This is a test of …" line.
 * To regenerate: call ai_preview_voice with all voice ids (no `text`, so each
 * uses its localized default) via a signed-in browser tab, then replace the map
 * below with the returned { voiceId → previewUrl } pairs.
 */

export const VOICE_PREVIEW_URLS: Record<string, string> = {
	// American English (en-US)
	af_heart: "https://files.leadconnectorhq.com/file/6b068639a5ed2a404c0f52cf/1795589688832-voice-preview-af-heart-1795589688342.wav",
	af_alloy: "https://files.leadconnectorhq.com/file/6b068645306ac23751f57b79/1795589701053-voice-preview-af-alloy-1795589700544.wav",
	af_aoede: "https://files.leadconnectorhq.com/file/6b0686502c68ebcf46fbb0dd/1795589712294-voice-preview-af-aoede-1795589711700.wav",
	af_bella: "https://files.leadconnectorhq.com/file/6b06865cd50d9db796e9afff/1795589724453-voice-preview-af-bella-1795589723919.wav",
	af_jessica: "https://files.leadconnectorhq.com/file/6b068668306ac23751f58267/1795589735622-voice-preview-af-jessica-1795589735156.wav",
	af_kore: "https://files.leadconnectorhq.com/file/6b0686722c68ebcf46fbb709/1795589746062-voice-preview-af-kore-1795589745575.wav",
	af_nicole: "https://files.leadconnectorhq.com/file/6b068681a5ed2a404c0f60af/1795589761462-voice-preview-af-nicole-1795589760924.wav",
	af_nova: "https://files.leadconnectorhq.com/file/6b06868dd40dd206170f4f75/1795589773643-voice-preview-af-nova-1795589773138.wav",
	af_river: "https://files.leadconnectorhq.com/file/6b068699306ac23751f5898d/1795589784717-voice-preview-af-river-1795589784224.wav",
	af_sarah: "https://files.leadconnectorhq.com/file/6b068736a5ed2a404c0f7ee9/1795589942080-voice-preview-af-sarah-1795589941626.wav",
	af_sky: "https://files.leadconnectorhq.com/file/6b068740d40dd206170f6956/1795589951603-voice-preview-af-sky-1795589951194.wav",
	am_adam: "https://files.leadconnectorhq.com/file/6b068749d50d9db796e9d58a/1795589960875-voice-preview-am-adam-1795589960490.wav",
	am_echo: "https://files.leadconnectorhq.com/file/6b068753d50d9db796e9d701/1795589971148-voice-preview-am-echo-1795589970612.wav",
	am_eric: "https://files.leadconnectorhq.com/file/6b06875c2c68ebcf46fbda37/1795589980103-voice-preview-am-eric-1795589979730.wav",
	am_fenrir: "https://files.leadconnectorhq.com/file/6b068765d50d9db796e9da27/1795589988908-voice-preview-am-fenrir-1795589988434.wav",
	am_liam: "https://files.leadconnectorhq.com/file/6b06876e2c68ebcf46fbdda7/1795589997650-voice-preview-am-liam-1795589997283.wav",
	am_michael: "https://files.leadconnectorhq.com/file/6b068779306ac23751f5ab31/1795590008635-voice-preview-am-michael-1795590008154.wav",
	am_onyx: "https://files.leadconnectorhq.com/file/6b068783a5ed2a404c0f89bf/1795590018663-voice-preview-am-onyx-1795590018228.wav",
	am_puck: "https://files.leadconnectorhq.com/file/6b068795d50d9db796e9e171/1795590037252-voice-preview-am-puck-1795590036827.wav",
	am_santa: "https://files.leadconnectorhq.com/file/6b06879f2c68ebcf46fbe637/1795590047140-voice-preview-am-santa-1795590046745.wav",

	// British English (en-GB)
	bf_alice: "https://files.leadconnectorhq.com/file/6b0687aad50d9db796e9e535/1795590057744-voice-preview-bf-alice-1795590057355.wav",
	bf_emma: "https://files.leadconnectorhq.com/file/6b0687b32c68ebcf46fbea0d/1795590066795-voice-preview-bf-emma-1795590066357.wav",
	bf_isabella: "https://files.leadconnectorhq.com/file/6b0687bd2c68ebcf46fbebd1/1795590076940-voice-preview-bf-isabella-1795590076508.wav",
	bf_lily: "https://files.leadconnectorhq.com/file/6b0687c7d40dd206170f7f5e/1795590086858-voice-preview-bf-lily-1795590086424.wav",
	bm_daniel: "https://files.leadconnectorhq.com/file/6b0687d1d40dd206170f8172/1795590096642-voice-preview-bm-daniel-1795590096235.wav",
	bm_fable: "https://files.leadconnectorhq.com/file/6b0687db306ac23751f5bbab/1795590107341-voice-preview-bm-fable-1795590106980.wav",
	bm_george: "https://files.leadconnectorhq.com/file/6b0687e6306ac23751f5bda2/1795590117857-voice-preview-bm-george-1795590117485.wav",
	bm_lewis: "https://files.leadconnectorhq.com/file/6b0687f0a5ed2a404c0f9d4e/1795590128467-voice-preview-bm-lewis-1795590128049.wav",

	// Japanese (ja)
	jf_alpha: "https://files.leadconnectorhq.com/file/6b068808d40dd206170f8966/1795590152148-voice-preview-jf-alpha-1795590151741.wav",
	jf_gongitsune: "https://files.leadconnectorhq.com/file/6b068815d50d9db796e9f706/1795590164895-voice-preview-jf-gongitsune-1795590164404.wav",
	jf_nezumi: "https://files.leadconnectorhq.com/file/6b068820306ac23751f5c833/1795590176396-voice-preview-jf-nezumi-1795590175825.wav",
	jf_tebukuro: "https://files.leadconnectorhq.com/file/6b06882cd50d9db796e9fb69/1795590188154-voice-preview-jf-tebukuro-1795590187687.wav",
	jm_kumo: "https://files.leadconnectorhq.com/file/6b068837d40dd206170f9094/1795590198940-voice-preview-jm-kumo-1795590198501.wav",

	// Chinese (zh)
	zf_xiaobei: "https://files.leadconnectorhq.com/file/6b0688432c68ebcf46fc0093/1795590210731-voice-preview-zf-xiaobei-1795590210297.wav",
	zf_xiaoni: "https://files.leadconnectorhq.com/file/6b06884d2c68ebcf46fc0242/1795590221135-voice-preview-zf-xiaoni-1795590220721.wav",
	zf_xiaoxiao: "https://files.leadconnectorhq.com/file/6b068857306ac23751f5d0f0/1795590231433-voice-preview-zf-xiaoxiao-1795590230986.wav",
	zf_xiaoyi: "https://files.leadconnectorhq.com/file/6b0688612c68ebcf46fc04d7/1795590241220-voice-preview-zf-xiaoyi-1795590240691.wav",
	zm_yunjian: "https://files.leadconnectorhq.com/file/6b06886b306ac23751f5d3c0/1795590251259-voice-preview-zm-yunjian-1795590250830.wav",
	zm_yunxi: "https://files.leadconnectorhq.com/file/6b068875306ac23751f5d542/1795590261290-voice-preview-zm-yunxi-1795590260854.wav",
	zm_yunxia: "https://files.leadconnectorhq.com/file/6b06887fd50d9db796ea08ed/1795590271606-voice-preview-zm-yunxia-1795590271213.wav",
	zm_yunyang: "https://files.leadconnectorhq.com/file/6b068888d40dd206170f9d19/1795590280306-voice-preview-zm-yunyang-1795590279921.wav",

	// Spanish (es)
	ef_dora: "https://files.leadconnectorhq.com/file/6b06889fa5ed2a404c0fb55a/1795590302878-voice-preview-ef-dora-1795590302401.wav",
	em_alex: "https://files.leadconnectorhq.com/file/6b0688aaa5ed2a404c0fb7dd/1795590313844-voice-preview-em-alex-1795590313314.wav",
	em_santa: "https://files.leadconnectorhq.com/file/6b0688b5306ac23751f5dfe2/1795590324756-voice-preview-em-santa-1795590324270.wav",

	// French (fr)
	ff_siwis: "https://files.leadconnectorhq.com/file/6b0688c22c68ebcf46fc1d0e/1795590337346-voice-preview-ff-siwis-1795590336861.wav",

	// Hindi (hi)
	hf_alpha: "https://files.leadconnectorhq.com/file/6b0688d1d50d9db796ea2424/1795590352480-voice-preview-hf-alpha-1795590351958.wav",
	hf_beta: "https://files.leadconnectorhq.com/file/6b0688ded40dd206170fb236/1795590365046-voice-preview-hf-beta-1795590364525.wav",
	hm_omega: "https://files.leadconnectorhq.com/file/6b0688ec306ac23751f5ed8e/1795590380207-voice-preview-hm-omega-1795590379672.wav",
	hm_psi: "https://files.leadconnectorhq.com/file/6b0688f92c68ebcf46fc27c5/1795590393663-voice-preview-hm-psi-1795590393157.wav",

	// Italian (it)
	if_sara: "https://files.leadconnectorhq.com/file/6b0689052c68ebcf46fc298b/1795590405341-voice-preview-if-sara-1795590404610.wav",
	im_nicola: "https://files.leadconnectorhq.com/file/6b068912d50d9db796ea2f67/1795590417348-voice-preview-im-nicola-1795590416882.wav",

	// Portuguese (pt)
	pf_dora: "https://files.leadconnectorhq.com/file/6b06891ba5ed2a404c0fce31/1795590427388-voice-preview-pf-dora-1795590426871.wav",
	pm_alex: "https://files.leadconnectorhq.com/file/6b0689252c68ebcf46fc2eea/1795590437026-voice-preview-pm-alex-1795590436522.wav",
	pm_santa: "https://files.leadconnectorhq.com/file/6b06892fd40dd206170fbfb7/1795590447274-voice-preview-pm-santa-1795590446769.wav",
};

/** Stable preview URL for a Kokoro voice, if one has been generated. */
export function getVoicePreviewUrl(voiceId: string): string | undefined {
	return VOICE_PREVIEW_URLS[voiceId];
}

/** True once at least one preview URL has been baked in. */
export function hasVoicePreviews(): boolean {
	return Object.keys(VOICE_PREVIEW_URLS).length > 0;
}
