"use client";

import { useEffect, useState } from "react";
import {
	type DeviceProbe,
	subscribeDeviceProbe,
} from "@/lib/browser-ai/device-probe";
import {
	type ManagerSnapshot,
	subscribe,
} from "@/lib/browser-ai/model-manager";

/**
 * Live view of the browser AI ledger and the device probe. Null on the server
 * and before the manager has produced a snapshot, so a surface can render a
 * placeholder without reading `window`.
 */
export function useBrowserAi(): {
	snapshot: ManagerSnapshot | null;
	probe: DeviceProbe | null;
} {
	const [snapshot, setSnapshot] = useState<ManagerSnapshot | null>(null);
	const [probe, setProbe] = useState<DeviceProbe | null>(null);
	useEffect(() => {
		const a = subscribe(setSnapshot);
		const b = subscribeDeviceProbe(setProbe);
		return () => {
			a();
			b();
		};
	}, []);
	return { snapshot, probe };
}
