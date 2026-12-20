"use client";

import React, { useCallback, useEffect, useRef, useState } from "react";
import {
	Loader2,
	Mic,
	Square,
	Upload,
	HardDrive,
	Share2,
	Trash2,
	Play,
	Pause,
	Plus,
} from "lucide-react";
import { useTranslations } from "use-intl";
import { isClaudeArtifact } from "@/lib/llm/backends/claude-plan-backend";
import {
	useClonedVoicesStore,
	type ClonedVoice,
} from "../../stores/cloned-voices-store";
import { useAvatarsStore } from "../../stores/avatars-store";
import { ClonedVoiceShareModal } from "./ClonedVoiceShareModal";
import { getEditorHost } from "@/packages/editor-host";
import { uploadCloneSample } from "@/lib/tts/upload-clone-sample";
import { clonedVoiceIntroText } from "@/lib/tts/voice-preview-text";
import { ensureMissingClonePreviews } from "../ensure-clone-previews";
import {
	LibraryFileAttachButtons,
	LibraryFilePicker,
	type LibraryPickedFile,
	type LibrarySourceHint,
} from "../LibraryFilePicker";
import {
	concatFloat32,
	decodeAudioTo24kHz,
	encodeWavMonoFromFloat32,
	generateChatterboxSpeech,
	ensureChatterboxLoaded,
	onChatterboxProgress,
	MAX_CLONE_REFERENCE_SEC,
} from "@/lib/tts/chatterbox-client";

function encodeWav(samples: Float32Array, sampleRate = 24000): Blob {
	return encodeWavMonoFromFloat32(samples, sampleRate);
}

type ClonedVoicesSectionProps = Parameters<typeof ClonedVoicesSectionBody>[0];

/**
 * Not in the Claude artifact: a clone needs the Chatterbox model (~1.5 GB),
 * which is not carried there and cannot be downloaded with no internet.
 */
export function ClonedVoicesSection(props: ClonedVoicesSectionProps) {
	if (isClaudeArtifact()) return null;
	return <ClonedVoicesSectionBody {...props} />;
}

function ClonedVoicesSectionBody({
	selectedVoice,
	onSelectVoice,
	layout = "compact",
	sourceFiles,
	renderRowExtra,
	isChecked,
	onToggleChecked,
	onlySelected = false,
}: {
	selectedVoice?: string;
	onSelectVoice?: (voiceId: string) => void;
	layout?: "compact" | "library";
	sourceFiles?: LibrarySourceHint[];
	/**
	 * Library layout only: a checkbox plus trailing control per clone, used by
	 * the pipeline Voices section to record which clones are in play.
	 */
	isChecked?: (voiceId: string) => boolean;
	onToggleChecked?: (voiceId: string) => void;
	renderRowExtra?: (voiceId: string) => React.ReactNode;
	/** Hide clones that are not selected, and the controls that create more. */
	onlySelected?: boolean;
}) {
	const t = useTranslations("generate.voices.cloned");
	const { voices: allVoices, loading, loaded, fetchVoices, addLocal, updateLocal, removeLocal } =
		useClonedVoicesStore();
	const voices =
		onlySelected && isChecked
			? allVoices.filter((voice) => isChecked(voice.id))
			: allVoices;
	const [creating, setCreating] = useState(false);
	const [name, setName] = useState("");
	const [samples, setSamples] = useState<Float32Array[]>([]);
	const [recording, setRecording] = useState(false);
	const [status, setStatus] = useState<string | null>(null);
	const [progress, setProgress] = useState<string | null>(null);
	const [error, setError] = useState<string | null>(null);
	const [shareVoice, setShareVoice] = useState<ClonedVoice | null>(null);
	// A guest's clones are kept in this browser: no sharing, no avatars.
	const localVoices = !getEditorHost().storage.account;
	const [previewing, setPreviewing] = useState<string | null>(null);
	const mediaRef = useRef<MediaRecorder | null>(null);
	const chunksRef = useRef<Blob[]>([]);
	const audioRef = useRef<HTMLAudioElement | null>(null);
	const createLibraryUrls = useRef<Set<string>>(new Set());

	const [expandedId, setExpandedId] = useState<string | null>(null);
	const [speakText, setSpeakText] = useState("");
	const [speakBusy, setSpeakBusy] = useState<string | null>(null);
	const [libraryForVoice, setLibraryForVoice] = useState<ClonedVoice | null>(null);
	const [applyToAvatar, setApplyToAvatar] = useState<{
		voiceId: string;
		avatarId: string;
		avatarName: string;
	} | null>(null);
	const [applyBusy, setApplyBusy] = useState(false);

	useEffect(() => {
		if (!loaded) void fetchVoices();
	}, [loaded, fetchVoices]);

	useEffect(() => {
		if (voices.length) ensureMissingClonePreviews(voices);
	}, [voices]);

	const addSampleFromSource = async (source: Blob | string) => {
		const audio = await decodeAudioTo24kHz(source, {
			maxSeconds: MAX_CLONE_REFERENCE_SEC,
		});
		setSamples((prev) => {
			const next = [...prev, audio];
			// Keep total merged reference under the clone duration cap.
			const maxSamples = Math.round(24000 * MAX_CLONE_REFERENCE_SEC);
			let total = next.reduce((n, s) => n + s.length, 0);
			while (total > maxSamples && next.length > 1) {
				const removed = next.shift()!;
				total -= removed.length;
			}
			if (total > maxSamples && next.length === 1) {
				next[0] = next[0].slice(0, maxSamples);
			}
			return next;
		});
	};

	const startRecording = async () => {
		setError(null);
		try {
			const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
			const rec = new MediaRecorder(stream);
			chunksRef.current = [];
			rec.ondataavailable = (e) => {
				if (e.data.size) chunksRef.current.push(e.data);
			};
			rec.onstop = async () => {
				stream.getTracks().forEach((t) => t.stop());
				const blob = new Blob(chunksRef.current, { type: "audio/webm" });
				try {
					await addSampleFromSource(blob);
				} catch (e) {
					setError(e instanceof Error ? e.message : t("errRecording"));
				}
			};
			mediaRef.current = rec;
			rec.start();
			setRecording(true);
		} catch (e) {
			setError(
				e instanceof Error
					? e.message
					: t("errMicrophone"),
			);
		}
	};

	const stopRecording = () => {
		mediaRef.current?.stop();
		mediaRef.current = null;
		setRecording(false);
	};

	const onFiles = async (files: FileList | null) => {
		if (!files?.length) return;
		setError(null);
		for (const file of Array.from(files)) {
			try {
				await addSampleFromSource(file);
			} catch (e) {
				setError(e instanceof Error ? e.message : t("errReadAudio"));
			}
		}
	};

	const addLibraryToCreate = async (picked: LibraryPickedFile[]) => {
		setError(null);
		for (const file of picked) {
			if (!file.url || createLibraryUrls.current.has(file.url)) continue;
			try {
				await addSampleFromSource(file.url);
				createLibraryUrls.current.add(file.url);
			} catch (e) {
				setError(e instanceof Error ? e.message : t("errReadAudio"));
			}
		}
	};

	const createVoice = async () => {
		if (!name.trim() || samples.length === 0) return;
		setStatus(t("statusLoadingModel"));
		setProgress(null);
		setError(null);
		const unsub = onChatterboxProgress((p) => {
			if (p.file && p.loaded != null && p.total) {
				const pct = Math.round((p.loaded / p.total) * 100);
				setProgress(`${p.file}: ${pct}%`);
			} else if (p.status) {
				setProgress(String(p.status));
			}
		});
		try {
			await ensureChatterboxLoaded();
			setStatus(t("statusUploading"));
			const merged = concatFloat32(samples, 0.15);
			const refBlob = encodeWav(merged);
			const sampleUrls: string[] = [];
			for (let i = 0; i < samples.length; i++) {
				const url = await uploadCloneSample(
					encodeWav(samples[i]),
					`clone-sample-${Date.now()}-${i}.wav`,
				);
				sampleUrls.push(url);
			}
			const referenceAudioUrl = await uploadCloneSample(
				refBlob,
				`clone-ref-${Date.now()}.wav`,
			);

			setStatus(t("statusPreview"));
			const previewText = clonedVoiceIntroText(name.trim());
			const { blob: previewBlob } = await generateChatterboxSpeech(previewText, {
				speakerId: `temp-${Date.now()}`,
				referenceAudioUrl,
				exaggeration: 0.5,
			});
			const previewUrl = await uploadCloneSample(
				previewBlob,
				`clone-preview-${Date.now()}.wav`,
			);

			setStatus(t("statusSaving"));
			let voice: ClonedVoice;
			if (localVoices) {
				// Kept in this browser, samples and all.
				const { createLocalVoice } = await import("../../services/local-voices");
				voice = await createLocalVoice({
					name: name.trim(),
					referenceAudioUrl,
					sampleUrls,
					previewUrl,
					exaggeration: 0.5,
				});
			} else {
				const res = await fetch("/api/cloned-voices", {
					method: "POST",
					credentials: "include",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({
						name: name.trim(),
						referenceAudioUrl,
						sampleUrls,
						previewUrl,
						exaggeration: 0.5,
					}),
				});
				const json = await res.json();
				if (!res.ok) throw new Error(json.error || t("errSaveVoice"));
				voice = json.voice as ClonedVoice;
			}
			addLocal(voice);
			onSelectVoice?.(voice.id);
			if (!onSelectVoice && getEditorHost().libraries.account) {
				const store = useAvatarsStore.getState();
				if (!store.loaded) await store.fetchAvatars();
				const owned = useAvatarsStore
					.getState()
					.avatars.filter((a) => !a.shared);
				const newest = [...owned].sort(
					(a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt),
				)[0];
				if (newest) {
					setApplyToAvatar({
						voiceId: voice.id,
						avatarId: newest.id,
						avatarName: newest.name,
					});
				}
			}
			setCreating(false);
			setName("");
			setSamples([]);
			createLibraryUrls.current.clear();
			setStatus(null);
			setProgress(null);
		} catch (e) {
			setError(e instanceof Error ? e.message : t("errCreateVoice"));
			setStatus(null);
			setProgress(null);
		} finally {
			unsub();
		}
	};

	const deleteVoice = async (v: ClonedVoice) => {
		setError(null);
		if (v.shared) {
			const res = await fetch(
				`/api/cloned-voices/shares?voiceId=${encodeURIComponent(v.uuid)}`,
				{ method: "DELETE", credentials: "include" },
			);
			if (!res.ok) {
				const json = await res.json().catch(() => ({}));
				setError(
					(json as { error?: string }).error || t("errLeaveShared"),
				);
				return;
			}
			removeLocal(v.id);
			return;
		}
		if (localVoices) {
			const { deleteLocalVoice } = await import("../../services/local-voices");
			await deleteLocalVoice(v.uuid);
			removeLocal(v.id);
			return;
		}
		const res = await fetch(`/api/cloned-voices/${encodeURIComponent(v.uuid)}`, {
			method: "DELETE",
			credentials: "include",
		});
		if (!res.ok) {
			const json = await res.json().catch(() => ({}));
			setError((json as { error?: string }).error || t("errDeleteVoice"));
			return;
		}
		removeLocal(v.id);
	};

	const playUrl = useCallback((url: string, key: string) => {
		if (audioRef.current && previewing === key) {
			audioRef.current.pause();
			audioRef.current = null;
			setPreviewing(null);
			return;
		}
		audioRef.current?.pause();
		const audio = new Audio(url);
		audio.crossOrigin = "anonymous";
		audioRef.current = audio;
		setPreviewing(key);
		audio.onended = () => setPreviewing(null);
		audio.onerror = () => setPreviewing(null);
		audio.play().catch(() => setPreviewing(null));
	}, [previewing]);

	const preview = useCallback((v: ClonedVoice) => {
		if (!v.previewUrl) return;
		playUrl(v.previewUrl, v.id);
	}, [playUrl]);

	const patchVoice = async (v: ClonedVoice, body: Record<string, unknown>) => {
		if (localVoices) {
			const { patchLocalVoice } = await import("../../services/local-voices");
			const next = await patchLocalVoice(v.uuid, body as Parameters<typeof patchLocalVoice>[1]);
			if (!next) throw new Error(t("errVoiceGone"));
			updateLocal(next);
			return next;
		}
		const res = await fetch(`/api/cloned-voices/${encodeURIComponent(v.uuid)}`, {
			method: "PATCH",
			credentials: "include",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify(body),
		});
		const json = await res.json().catch(() => ({}));
		if (!res.ok) throw new Error((json as { error?: string }).error || t("errUpdate"));
		const next = (json as { voice?: ClonedVoice }).voice;
		if (next) updateLocal(next);
		return next;
	};

	const rebuildReference = async (sampleUrls: string[]) => {
		const decoded: Float32Array[] = [];
		for (const url of sampleUrls) {
			decoded.push(await decodeAudioTo24kHz(url));
		}
		const merged = concatFloat32(decoded, 0.15);
		return uploadCloneSample(encodeWav(merged), `clone-ref-${Date.now()}.wav`);
	};

	const addSampleToVoice = async (v: ClonedVoice, files: FileList | null) => {
		if (!files?.length || v.shared) return;
		setError(null);
		try {
			const extra: string[] = [];
			for (const file of Array.from(files)) {
				const audio = await decodeAudioTo24kHz(file, { maxSeconds: MAX_CLONE_REFERENCE_SEC });
				const url = await uploadCloneSample(encodeWav(audio), `clone-sample-${Date.now()}.wav`);
				extra.push(url);
			}
			const sampleUrls = [...(v.sampleUrls ?? []), ...extra];
			const referenceAudioUrl = await rebuildReference(sampleUrls);
			await patchVoice(v, { sampleUrls, referenceAudioUrl, previewUrl: null });
			ensureMissingClonePreviews([{ ...v, sampleUrls, referenceAudioUrl, previewUrl: null }]);
		} catch (e) {
			setError(e instanceof Error ? e.message : t("errAddSample"));
		}
	};

	const addLibraryToVoice = async (v: ClonedVoice, picked: LibraryPickedFile[]) => {
		if (!picked.length || v.shared) return;
		setError(null);
		try {
			const have = new Set(v.sampleUrls ?? []);
			const extra = [...new Set(picked.map((f) => f.url).filter((u) => u && !have.has(u)))];
			if (extra.length === 0) return;
			const sampleUrls = [...(v.sampleUrls ?? []), ...extra];
			const referenceAudioUrl = await rebuildReference(sampleUrls);
			await patchVoice(v, { sampleUrls, referenceAudioUrl, previewUrl: null });
			ensureMissingClonePreviews([{ ...v, sampleUrls, referenceAudioUrl, previewUrl: null }]);
		} catch (e) {
			setError(e instanceof Error ? e.message : t("errAddSample"));
		}
	};

	const removeSample = async (v: ClonedVoice, url: string) => {
		if (v.shared) return;
		const sampleUrls = (v.sampleUrls ?? []).filter((u) => u !== url);
		if (sampleUrls.length === 0) {
			setError(t("errNeedSample"));
			return;
		}
		setError(null);
		try {
			const referenceAudioUrl = await rebuildReference(sampleUrls);
			await patchVoice(v, { sampleUrls, referenceAudioUrl, previewUrl: null });
			ensureMissingClonePreviews([{ ...v, sampleUrls, referenceAudioUrl, previewUrl: null }]);
		} catch (e) {
			setError(e instanceof Error ? e.message : t("errRemoveSample"));
		}
	};

	const speakWithVoice = async (v: ClonedVoice, text: string) => {
		const line = text.trim();
		if (!line) return;
		setSpeakBusy(v.id);
		setError(null);
		try {
			const { blob } = await generateChatterboxSpeech(line, {
				speakerId: v.uuid,
				referenceAudioUrl: v.referenceAudioUrl,
				exaggeration: v.exaggeration,
			});
			const url = URL.createObjectURL(blob);
			playUrl(url, `speak-${v.id}`);
		} catch (e) {
			setError(e instanceof Error ? e.message : t("errSpeak"));
		} finally {
			setSpeakBusy(null);
		}
	};

	return (
		<div
			data-tour={layout === "library" ? "voices-clone" : undefined}
			className="space-y-2"
		>
			<div className="flex items-center justify-between">
				<span className="text-10px font-medium text-text-secondary">
					{layout === "library" ? t("customVoices") : t("myVoices")}
					<span className="ml-1 text-text-muted font-normal">
						{t("chatterboxClones")}
					</span>
				</span>
				{!onlySelected && (
				<button
					type="button"
					onClick={() => setCreating((c) => !c)}
					className="flex items-center gap-1 text-10px text-primary hover:underline"
				>
					<Plus size={10} />
					{creating ? t("cancel") : t("newClone")}
				</button>
				)}
			</div>

			<p className="text-9px text-text-muted leading-relaxed">
				{t("hint")}
			</p>

			{applyToAvatar ? (
				<div className="flex flex-wrap items-center gap-2 rounded-lg border border-border bg-background-secondary px-2 py-1.5">
					<p className="text-11px text-text-primary flex-1 min-w-[10rem]">
						{t("useOnAvatar", { name: applyToAvatar.avatarName })}
					</p>
					<button
						type="button"
						disabled={applyBusy}
						className="text-10px px-2 py-1 rounded-lg bg-primary text-primary-foreground disabled:opacity-50"
						onClick={async () => {
							setApplyBusy(true);
							setError(null);
							try {
								const res = await fetch(`/api/avatars/${applyToAvatar.avatarId}`, {
									method: "PATCH",
									credentials: "include",
									headers: { "Content-Type": "application/json" },
									body: JSON.stringify({ voiceId: applyToAvatar.voiceId }),
								});
								const json = await res.json().catch(() => ({}));
								if (!res.ok) {
									throw new Error(
										typeof json.error === "string" ? json.error : t("errApplyVoice"),
									);
								}
								useAvatarsStore.getState().invalidate();
								setApplyToAvatar(null);
							} catch (e) {
								setError(e instanceof Error ? e.message : t("errApplyVoice"));
							} finally {
								setApplyBusy(false);
							}
						}}
					>
						{applyBusy ? t("saving") : t("use")}
					</button>
					<button
						type="button"
						className="text-10px px-2 py-1 rounded-lg border border-border text-text-secondary"
						onClick={() => setApplyToAvatar(null)}
					>
						{t("notNow")}
					</button>
				</div>
			) : null}

			{creating && !onlySelected ? (
				<div className="space-y-2 rounded-lg border border-border p-2 bg-background-secondary">
					<input
						value={name}
						onChange={(e) => setName(e.target.value)}
						placeholder={t("voiceName")}
						className="w-full text-1 px-2 py-1.5 rounded-lg border border-border bg-background"
					/>
					<div className="flex flex-wrap gap-1.5">
						<button
							type="button"
							onClick={() => (recording ? stopRecording() : void startRecording())}
							className="flex items-center gap-1 text-10px px-2 py-1 rounded-lg border border-border"
						>
							{recording ? <Square size={10} /> : <Mic size={10} />}
							{recording ? t("stop") : t("record")}
						</button>
						<LibraryFileAttachButtons
							title={t("chooseSamples")}
							accept={["audio", "video"]}
							multiple
							localAccept="audio/*,video/*"
							sourceFiles={sourceFiles}
							embedded={layout === "library"}
							onLibrary={addLibraryToCreate}
							onLocal={(files) => void onFiles(files)}
						/>
						<span className="text-10px text-text-muted self-center">
							{t("sampleCount", { count: samples.length })}
						</span>
					</div>
					{status ? (
						<p className="text-10px text-text-secondary">
							{status}
							{progress ? ` — ${progress}` : ""}
						</p>
					) : null}
					{error ? <p className="text-10px text-red-11">{error}</p> : null}
					<button
						type="button"
						disabled={!name.trim() || samples.length === 0 || !!status}
						onClick={() => void createVoice()}
						className="w-full text-1 px-2 py-1.5 rounded-lg bg-primary text-primary-foreground disabled:opacity-50"
					>
						{status ? (
							<span className="inline-flex items-center gap-1">
								<Loader2 size={12} className="animate-spin" /> {t("working")}
							</span>
						) : (
							t("createClone")
						)}
					</button>
				</div>
			) : null}

			{loading && !voices.length ? (
				<p className="text-10px text-text-muted flex items-center gap-1">
					<Loader2 size={10} className="animate-spin" /> {t("loading")}
				</p>
			) : null}

			{layout === "library" ? (
				<div className="divide-y divide-border rounded-lg border border-border bg-background overflow-hidden">
					{voices.length === 0 && !loading ? (
						<p className="px-3 py-3 text-11px text-text-muted">{t("noVoices")}</p>
					) : null}
					{voices.map((v) => {
						const selected = selectedVoice === v.id;
						const open = expandedId === v.id;
						const samples = v.sampleUrls ?? [];
						return (
							<div key={v.id} className={selected ? "bg-primary/5" : ""}>
								<div className="flex items-center gap-2 px-3 py-2">
									{onToggleChecked ? (
										<input
											type="checkbox"
											checked={isChecked?.(v.id) ?? false}
											onChange={() => onToggleChecked(v.id)}
											title={t("useInPipeline")}
										/>
									) : null}
									<button
										type="button"
										onClick={() => onSelectVoice?.(v.id)}
										className="min-w-0 flex-1 text-left"
									>
										<span className="block text-12px font-medium text-text-primary truncate">
											{v.name}
										</span>
										<span className="block text-10px text-text-muted">
											{v.shared ? t("sharedWithYou") : t("sampleCount", { count: samples.length })}
											{v.previewUrl ? "" : t("generatingIntro")}
										</span>
									</button>
									{renderRowExtra?.(v.id)}
									<button
										type="button"
										onClick={() => preview(v)}
										disabled={!v.previewUrl}
										className="p-1.5 rounded border border-border text-text-secondary disabled:opacity-40"
										title={v.previewUrl ? t("playIntro") : t("introGenerating")}
									>
										{previewing === v.id ? <Pause size={12} /> : <Play size={12} />}
									</button>
									<button
										type="button"
										onClick={() => setExpandedId(open ? null : v.id)}
										className="text-10px px-2 py-1 rounded border border-border text-text-secondary"
									>
										{open ? t("hide") : t("samples")}
									</button>
									{!v.shared && !localVoices ? (
										<button
											type="button"
											onClick={() => setShareVoice(v)}
											className="p-1.5 rounded border border-border text-text-secondary"
											title={t("share")}
										>
											<Share2 size={12} />
										</button>
									) : null}
									<button
										type="button"
										onClick={() => void deleteVoice(v)}
										className="p-1.5 rounded border border-border text-text-muted hover:text-red-11"
										title={v.shared ? t("leaveShare") : t("delete")}
									>
										<Trash2 size={12} />
									</button>
								</div>
								{open ? (
									<div className="px-3 pb-3 space-y-2">
										<p className="text-10px text-text-muted">
											{t("trainingAudio")}
										</p>
										{samples.map((url, i) => (
											<div key={url} className="flex items-center gap-2">
												<button
													type="button"
													onClick={() => playUrl(url, `sample-${v.id}-${i}`)}
													className="p-1 rounded border border-border text-text-secondary"
												>
													{previewing === `sample-${v.id}-${i}` ? (
														<Pause size={10} />
													) : (
														<Play size={10} />
													)}
												</button>
												<span className="text-10px text-text-secondary flex-1 truncate">
													{t("sampleN", { n: i + 1 })}
												</span>
												{!v.shared ? (
													<button
														type="button"
														onClick={() => void removeSample(v, url)}
														className="text-10px text-text-muted hover:text-red-11"
													>
														{t("remove")}
													</button>
												) : null}
											</div>
										))}
										{!v.shared ? (
											<div className="flex flex-wrap items-center gap-2">
												<button
													type="button"
													onClick={() =>
														setLibraryForVoice(
															libraryForVoice?.id === v.id ? null : v,
														)
													}
													className="inline-flex items-center gap-1 text-10px text-primary"
												>
													<HardDrive size={10} />
													{libraryForVoice?.id === v.id
														? t("hideLibrary")
														: t("addFromMyFiles")}
												</button>
												<label className="inline-flex items-center gap-1 text-10px text-primary cursor-pointer">
													<Upload size={10} />
													{t("thisComputer")}
													<input
														type="file"
														accept="audio/*,video/*"
														multiple
														hidden
														onChange={(e) => {
															void addSampleToVoice(v, e.target.files);
															e.target.value = "";
														}}
													/>
												</label>
											</div>
										) : null}
										{layout === "library" &&
										libraryForVoice?.id === v.id ? (
											<LibraryFilePicker
												embedded
												title={t("addSamplesTo", { name: libraryForVoice.name })}
												accept={["audio", "video"]}
												multiple
												alreadyPicked={libraryForVoice.sampleUrls ?? []}
												onRemove={(url) =>
													void removeSample(libraryForVoice, url)
												}
												onClose={() => setLibraryForVoice(null)}
												onPick={(files) =>
													addLibraryToVoice(libraryForVoice, files)
												}
											/>
										) : null}
										<div className="flex gap-1">
											<input
												value={speakText}
												onChange={(e) => setSpeakText(e.target.value)}
												placeholder={t("saySomethingAs", { name: v.name })}
												className="flex-1 text-10px px-2 py-1 rounded border border-border bg-background"
											/>
											<button
												type="button"
												disabled={!speakText.trim() || speakBusy === v.id}
												onClick={() => void speakWithVoice(v, speakText)}
												className="text-10px px-2 py-1 rounded border border-border disabled:opacity-50"
											>
												{speakBusy === v.id ? (
													<Loader2 size={10} className="animate-spin" />
												) : (
													t("speak")
												)}
											</button>
										</div>
									</div>
								) : null}
							</div>
						);
					})}
				</div>
			) : (
				<div className="flex flex-wrap gap-1.5">
					{voices.map((v) => {
						const selected = selectedVoice === v.id;
						return (
							<div
								key={v.id}
								className={`inline-flex items-center rounded-lg overflow-hidden border ${
									selected ? "border-primary" : "border-border"
								}`}
							>
								<button
									type="button"
									onClick={() => onSelectVoice?.(v.id)}
									className={`flex items-center gap-1 px-2 py-1.5 text-10px ${
										selected
											? "bg-primary text-primary-foreground"
											: "bg-background-tertiary text-text-secondary"
									}`}
								>
									<span>{v.name}</span>
									{v.shared ? (
										<span className="text-8px opacity-70">{t("shared")}</span>
									) : null}
								</button>
								{v.previewUrl ? (
									<button
										type="button"
										onClick={() => preview(v)}
										className="px-1.5 border-l border-border text-text-secondary"
									>
										{previewing === v.id ? <Pause size={10} /> : <Play size={10} />}
									</button>
								) : null}
								{!v.shared && !localVoices ? (
									<button
										type="button"
										onClick={() => setShareVoice(v)}
										className="px-1.5 border-l border-border text-text-secondary"
										title={t("share")}
									>
										<Share2 size={10} />
									</button>
								) : null}
								<button
									type="button"
									onClick={() => void deleteVoice(v)}
									className="px-1.5 border-l border-border text-text-muted hover:text-red-11"
									title={v.shared ? t("leaveShare") : t("delete")}
								>
									<Trash2 size={10} />
								</button>
							</div>
						);
					})}
				</div>
			)}

			{shareVoice ? (
				<ClonedVoiceShareModal
					voiceUuid={shareVoice.uuid}
					voiceName={shareVoice.name}
					onClose={() => setShareVoice(null)}
				/>
			) : null}
			{libraryForVoice && layout !== "library" ? (
				<LibraryFilePicker
					title={t("addSamplesTo", { name: libraryForVoice.name })}
					accept={["audio", "video"]}
					multiple
					alreadyPicked={libraryForVoice.sampleUrls ?? []}
					onRemove={(url) => void removeSample(libraryForVoice, url)}
					onClose={() => setLibraryForVoice(null)}
					onPick={(files) => addLibraryToVoice(libraryForVoice, files)}
				/>
			) : null}
		</div>
	);
}
