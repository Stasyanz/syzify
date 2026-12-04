import { useEffect } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { api } from "../lib/tauri";
import { useT } from "../lib/i18n";
import { useToastStore } from "../stores/toastStore";
import { permissionLabel } from "../lib/pluginPermissions";

/**
 * Say which plugins an update of Syzify turned off (#340, #347): one that
 * now holds a permission the user did not agree to is turned off by
 * whichever plugin list the app reads first, before a widget or a sync can
 * say anything. The backend keeps a notice of each until it is taken, so
 * once the vault is open it is taken here, and said once — a toast per
 * plugin, naming what it holds in the user's words.
 *
 * Taking a notice forgets it, so the answer is said even if the effect was
 * torn down meanwhile (StrictMode mounts twice): toasts are app-wide.
 */
export function usePluginsTurnedOff(vaultOpen: boolean): void {
  const queryClient = useQueryClient();
  const t = useT();
  const addToast = useToastStore((s) => s.addToast);
  useEffect(() => {
    if (!vaultOpen) return;
    api
      .takePluginsTurnedOff()
      .then((plugins) => {
        if (plugins.length === 0) return;
        for (const p of plugins) {
          const permissions = p.permissions.map((perm) => permissionLabel(perm, t)).join("; ");
          addToast("warning", t("settings.plugins.turnedOffByUpdate", { name: p.name, permissions }), 15_000);
        }
        // What showed them on is out of date.
        void queryClient.invalidateQueries({ queryKey: ["plugins"] });
        void queryClient.invalidateQueries({ queryKey: ["pluginContributions"] });
      })
      .catch(() => {
        // Nothing to say is better than an error about saying it: the cards
        // on Settings → Plugins still mark what is new.
      });
    // A new `t` (another language) asks again: a notice is taken once, so
    // the answer is empty then.
  }, [vaultOpen, queryClient, addToast, t]);
}
