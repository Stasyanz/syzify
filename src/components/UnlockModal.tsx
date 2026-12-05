import { useState } from "react";
import { Lock, Loader2 } from "lucide-react";
import { api } from "../lib/tauri";
import { Logo } from "./brand/Logo";
import { errorText } from "../lib/errors";
import { isVaultTooNew } from "../lib/vaultError";
import { UpdateCheck } from "./settings/UpdateCheck";
import { useT } from "../lib/i18n";
import { useToastStore } from "../stores/toastStore";

interface Props {
  onUnlocked: () => void;
}

export function UnlockModal({ onUnlocked }: Props) {
  // Above the keyed AppShell: useT re-renders it on a language change.
  const t = useT();
  const [password, setPassword] = useState("");
  // What the unlock rejected with, kept whole: a too-new vault is told by
  // its code (#244).
  const [error, setError] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);

  async function handleUnlock() {
    // One unlock at a time: a second Enter would be told the vault is busy.
    if (!password || busy) return;
    setError(null);
    setBusy(true);
    try {
      await api.unlockVault(password);
      onUnlocked();
      // Unlocked and no longer encrypted: turning encryption off had been
      // cut short with only the lock left, and this unlock finished it
      // (#351). Asked after the app is let in, so a slow answer holds
      // nothing up; the toast is app-wide.
      void api
        .getEncryptionStatus()
        .then((status) => {
          if (!status.enabled) useToastStore.getState().addToast("info", t("unlock.disableFinished"), 15_000);
        })
        .catch(() => {
          // A courtesy: the unlock has succeeded either way.
        });
    } catch (e) {
      setError(e);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="fixed inset-0 bg-card flex items-center justify-center z-50">
      <div className="w-full max-w-sm mx-auto p-8 space-y-6">
        <div className="text-center space-y-2">
          <div className="inline-flex items-center justify-center w-16 h-16 rounded-full bg-card-2">
            <Lock size={28} className="text-muted" />
          </div>
          {/* The branded wordmark (accent i-dot included), not plain text —
              this is the most brand-forward screen in the app. */}
          <h1 className="flex justify-center">
            <Logo size={26} />
          </h1>
          <p className="text-sm text-muted">{t("unlock.prompt")}</p>
        </div>

        <div className="space-y-3">
          <input
            type="password"
            placeholder={t("unlock.password")}
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            onKeyDown={(e) => e.key === "Enter" && handleUnlock()}
            autoFocus
            className="w-full text-sm border border-border rounded-lg px-4 py-2.5 focus:outline-none focus:ring-2 focus:ring-accent focus:border-transparent"
          />
          {error != null && (
            <p className="text-xs text-red-500 text-center">{errorText(error)}</p>
          )}
          {/* The right password on a vault a newer build migrated: only
              updating the app opens it, so the updater is right here, as
              on the vault error screen. */}
          {isVaultTooNew(error) && <UpdateCheck centered />}
          <button
            onClick={handleUnlock}
            disabled={busy || !password}
            className="w-full inline-flex items-center justify-center gap-2 text-sm px-4 py-2.5 rounded-lg bg-accent text-accent-ink hover:bg-accent-2 disabled:opacity-50 font-medium"
          >
            {busy && <Loader2 size={15} className="animate-spin" />}
            {busy ? t("unlock.unlocking") : t("unlock.unlock")}
          </button>
        </div>
      </div>
    </div>
  );
}
