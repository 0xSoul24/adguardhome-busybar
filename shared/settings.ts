// Settings values, read through the global the JerryScript runtime provides, or else through
// GET /api/apps/settings, the one settings endpoint apps may call.

import { device } from "./device";

/** Stored values: a flat field_id → value map. */
export type SettingsValues = Record<string, unknown>;

interface SettingsApi {
  load(): Promise<{ values?: SettingsValues } | SettingsValues>;
  save(values: SettingsValues): Promise<void>;
}

function api(): SettingsApi | undefined {
  return (globalThis as { Settings?: SettingsApi }).Settings;
}

/** Reads the stored values of app `appId`, or null if unavailable. */
export async function loadValues(appId: string): Promise<SettingsValues | null> {
  const settings = api();
  if (!settings) {
    try {
      return (await device.AppsSettingsGet({ app_id: appId })).values ?? null;
    } catch (err) {
      console.error(`${appId}: could not read settings: ${err instanceof Error ? err.message : String(err)}`);
      return null;
    }
  }
  try {
    const result = await settings.load();
    // The runtime may return the whole config file or just the values.
    const values = (result as { values?: SettingsValues }).values ?? result;
    return values as SettingsValues;
  } catch {
    return null;
  }
}

/** Saves the values, if the runtime supports it. */
export async function saveValues(values: SettingsValues): Promise<void> {
  await api()?.save(values);
}
