export interface Voice {
  id: string;
  name: string;
  gender: "male" | "female";
  language: string;
}

export interface ClonedVoiceOption {
  id: string;
  uuid: string;
  name: string;
  language: string;
  gender?: string | null;
  previewUrl?: string | null;
  referenceAudioUrl: string;
  exaggeration: number;
  shared: boolean;
  engine: "chatterbox";
}
