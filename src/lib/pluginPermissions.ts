import type { Translator } from "./i18n";
import type { MessageKey } from "../locales/types";

/** The message of each permission the host knows; an unknown one is shown
 * as the raw string the manifest asks for. */
const PERMISSION_LABELS = {
  "read:activities": "settings.plugins.perm.readActivities",
  "read:trackpoints": "settings.plugins.perm.readTrackpoints",
  "read:hrv": "settings.plugins.perm.readHrv",
  "read:laps": "settings.plugins.perm.readLaps",
  "read:dashboard": "settings.plugins.perm.readDashboard",
  "data:own": "settings.plugins.perm.dataOwn",
  "data:secret": "settings.plugins.perm.dataSecret",
  "import:files": "settings.plugins.perm.importFiles",
  "gear:write": "settings.plugins.perm.gearWrite",
  "read:timezone": "settings.plugins.perm.readTimezone",
  "read:monitoring": "settings.plugins.perm.readMonitoring",
  "ride:input": "settings.plugins.perm.rideInput",
} as const satisfies Record<string, MessageKey>;

/** Human-readable label for a raw permission string. Own keys only: a
 * manifest asking for "constructor" is shown as it asked. */
export function permissionLabel(raw: string, translate: Translator): string {
  // Spaces around it are no part of it, as the host reads it.
  const perm = raw.trim();
  if (perm.startsWith("net:host=")) {
    return translate("settings.plugins.perm.network", { host: perm.slice("net:host=".length) });
  }
  // A device plugin's Bluetooth service (#385): shown as the manifest
  // spells it; the host refuses the app's own services at install.
  if (perm.startsWith("ble:service=")) {
    return translate("settings.plugins.perm.bleService", { service: perm.slice("ble:service=".length).trim() });
  }
  return Object.prototype.hasOwnProperty.call(PERMISSION_LABELS, perm)
    ? translate(PERMISSION_LABELS[perm as keyof typeof PERMISSION_LABELS])
    : perm;
}
