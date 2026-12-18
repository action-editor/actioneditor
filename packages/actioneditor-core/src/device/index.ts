export {
  type DeviceTier,
  type CpuInfo,
  type MemoryInfo,
  type GpuInfo,
  type DeviceCodecSupport,
  type EncodingSupport,
  type BenchmarkResult,
  type DeviceProfile,
  type CodecRecommendation,
  detectDeviceCapabilities,
  getDeviceProfile,
  getCodecRecommendations,
  saveBenchmarkResult,
  clearBenchmarkCache,
  formatDeviceSummary,
} from "./device-capabilities";

export {
  type EncodeCeiling,
  type EncodeCeilingTier,
  clampToEncodeCeiling,
  getEncodeCeiling,
} from "./encode-ceiling";

export {
  PROBE_CODEC,
  REAL_ENCODE_VERIFY_SHORT_SIDE,
  probeEncodable,
  realEncodeVerify,
  recommendedVideoBitrateKbps,
  resetEncodeProbeCache,
  staticEncodable,
} from "./encode-probe";

export {
  type ExportEstimateSettings,
  type TimeEstimate,
  type BenchmarkProgress,
  estimateExportTime,
  compareCodecEstimates,
  runBenchmark,
  shouldRecommendBenchmark,
} from "./export-estimator";
