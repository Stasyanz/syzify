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
} as const satisfies Record<string, MessageKey>;

/** Human-readable label for a raw permission string. Own keys only: a
 * manifest asking for "constructor" is shown as it asked. */
export function permissionLabel(raw: string, translate: Translator): string {
  // Spaces around it are no part of it, as the host reads it.
  const perm = raw.trim();
  if (perm.startsWith("net:host=")) {
    return translate("settings.plugins.perm.network", { host: perm.slice("net:host=".length) });
  }
  return Object.prototype.hasOwnProperty.call(PERMISSION_LABELS, perm)
    ? translate(PERMISSION_LABELS[perm as keyof typeof PERMISSION_LABELS])
    : perm;
}
