import { useState } from "react";
import { BrowserRouter, Routes, Route, Navigate } from "react-router";
import { QueryClient, QueryClientProvider, useQuery, useQueryClient } from "@tanstack/react-query";
import { Library } from "./routes/Library";
import { DashboardPage } from "./routes/Dashboard";
import { ActivityDetailPage } from "./routes/ActivityDetail";
import { SettingsPage } from "./routes/Settings";
import { Segments } from "./routes/Segments";
import { Training } from "./routes/Training";
import { PluginPage } from "./routes/PluginPage";
import { UnlockModal } from "./components/UnlockModal";
import { api } from "./lib/tauri";
import { ToastContainer } from "./components/ui/Toast";
import { ConfirmDialogHost } from "./components/ui/ConfirmDialog";
import { useDropImport } from "./hooks/useDropImport";
import { useWatchFolderListener } from "./hooks/useWatchFolderListener";
import { usePluginsTurnedOff } from "./hooks/usePluginsTurnedOff";
import { usePluginImportRefresh } from "./hooks/usePluginImportRefresh";
import { useActivitiesUpdatedRefresh } from "./hooks/useActivitiesUpdatedRefresh";
import { ImportProgressOverlay } from "./components/import/ImportProgressOverlay";
import { FeedbackModal } from "./components/feedback/FeedbackModal";
import { AppShell } from "./components/layout/AppShell";
import { UpdateCheck } from "./components/settings/UpdateCheck";
import { settingsPath } from "./lib/settingsTabs";
import { homeDir } from "@tauri-apps/api/path";
import { errorText } from "./lib/errors";
import type { CommandError } from "./lib/types";
import { inProtectedFolder, isAccessRefusal, isVaultTooNew } from "./lib/vaultError";
import { formatNumber, useLanguageStore, useRichT, useT } from "./lib/i18n";
import "./App.css";

const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      staleTime: 30_000,
      retry: 1,
    },
  },
});

/**
 * Shown when the vault can't be opened at boot — most often because it lives
 * in a macOS-protected folder (Documents/Desktop/Downloads) and the app lacks
 * Full Disk Access. Recoverable: grant access (or move the vault back) and
 * reopen. Replaces the previous hard crash at startup. The reason is a
 * `CommandError`, said in the interface language through `errorText`.
 * A too-new vault gets a tailored path: this app is older than the vault,
 * which no amount of reopening can fix — so the screen offers the updater
 * inline (both update commands are vault-independent).
 */
export function VaultErrorScreen({ error }: { error: CommandError }) {
  // Above the keyed AppShell: useT re-renders this screen on a language change.
  const t = useT();
  const rt = useRichT();
  const tooNew = isVaultTooNew(error);
  // The Full Disk Access hint: an access refusal on a vault that lies in a
  // folder macOS guards — decided by the vault's path, not the error's text.
  const accessRefusal = isAccessRefusal(error);
  const { data: protectedFolder = false } = useQuery({
    queryKey: ["vaultInProtectedFolder"],
    queryFn: async () => inProtectedFolder(await api.getVaultPath(), await homeDir()),
    enabled: accessRefusal,
  });
  const [switchError, setSwitchError] = useState<string | null>(null);

  // Point the app at another vault (or an empty folder for a fresh one)
  // without touching the unopenable vault's data, then restart.
  const pickVault = async (expectExisting: boolean) => {
    const { open } = await import("@tauri-apps/plugin-dialog");
    const selected = await open({
      directory: true,
      title: expectExisting ? t("app.vaultError.pickExisting") : t("app.vaultError.pickEmpty"),
    });
    if (typeof selected !== "string") return;
    try {
      await api.switchVault(selected, expectExisting);
      await api.restartApp();
    } catch (e) {
      setSwitchError(errorText(e));
    }
  };

  return (
    <div className="h-screen flex items-center justify-center bg-bg p-8">
      <div className="max-w-md text-center space-y-4">
        <h1 className="text-xl font-bold text-ink">{t("app.vaultError.title")}</h1>
        <p className="text-sm text-muted">{errorText(error)}</p>
        {tooNew && <UpdateCheck centered />}
        {accessRefusal && protectedFolder && (
          <p className="text-sm text-muted">
            {rt("app.vaultError.protected", { access: <strong>{t("app.vaultError.protectedAccess")}</strong> })}
          </p>
        )}
        {/* Reopening can't fix a too-new vault — don't dress it as the
            primary action there; the update link above is the way out. */}
        <button
          onClick={() => api.restartApp().catch(() => {})}
          className={`btn ${tooNew ? "ghost" : "primary"} mx-auto`}
        >
          {t("app.vaultError.reopen")}
        </button>
        <div className="flex items-center justify-center gap-2">
          <button onClick={() => pickVault(true)} className="btn ghost">
            {t("app.vaultError.openAnother")}
          </button>
          <button onClick={() => pickVault(false)} className="btn ghost">
            {t("app.vaultError.createNew")}
          </button>
        </div>
        <p className="text-xs text-muted">{t("app.vaultError.filesStay")}</p>
        {switchError && <p className="text-sm text-red-500">{switchError}</p>}
      </div>
    </div>
  );
}

// Needs the router context (the drop target depends on the current route),
// so it lives inside <BrowserRouter> rather than in AppContent itself.
function DropImportOverlay() {
  const t = useT();
  const { dragging, kind } = useDropImport();
  if (!dragging) return null;
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-accent/15 backdrop-blur-sm pointer-events-none">
      <div className="bg-card rounded-card shadow-2xl px-10 py-8 text-center border-2 border-dashed border-accent">
        <p className="text-lg font-semibold text-accent-2">
          {kind === "photo" ? t("app.drop.photos") : t("app.drop.workouts")}
        </p>
        {/* File formats: names, the same in every language. */}
        <p className="text-sm text-muted mt-1" translate="no">
          {kind === "photo" ? "JPG, PNG, WebP, HEIC" : "GPX, FIT, TCX"}
        </p>
      </div>
    </div>
  );
}

function AppContent() {
  const qc = useQueryClient();
  const language = useLanguageStore((s) => s.language);
  const t = useT();
  const rt = useRichT();
  usePluginImportRefresh();
  const { data: encStatus, isLoading } = useQuery({
    queryKey: ["encryptionStatus"],
    queryFn: () => api.getEncryptionStatus(),
  });
  const { data: vaultError } = useQuery({
    queryKey: ["vaultError"],
    queryFn: () => api.getVaultError(),
  });
  // Both answers in, no vault error, not locked: what the app shows below.
  const vaultOpen = encStatus !== undefined && !encStatus.locked && vaultError === null;
  const { pendingFiles, importing: watchImporting, handleImport: watchImport, handleDismiss: watchDismiss } = useWatchFolderListener(vaultOpen);
  // Plugins an update of Syzify turned off, said once the vault is open (#347).
  usePluginsTurnedOff(vaultOpen);

  useActivitiesUpdatedRefresh();

  if (isLoading) {
    // Same markup as the static boot splash in index.html (inline copy of
    // app-icon.svg; the boot-logo pulse keyframes live in index.html's
    // <style>, which stays in <head> after mount) — seamless handoff.
    return (
      <div
        role="status"
        aria-label={t("app.loading")}
        className="h-screen flex items-center justify-center bg-bg"
      >
        <svg className="boot-logo" viewBox="0 0 1024 1024" width="72" height="72" aria-hidden="true">
          <rect x="0" y="0" width="1024" height="1024" rx="205" ry="205" fill="#221f1a" />
          <g transform="translate(160,72) scale(22)">
            <path d="M2 32 L10 16 L15 20 L23 8 L30 32 Z" fill="#f2ece0" strokeLinejoin="round" />
            <circle cx="17.6" cy="9.8" r="3.2" fill="#ef6a2c" />
          </g>
        </svg>
      </div>
    );
  }

  if (vaultError) {
    return <VaultErrorScreen error={vaultError} />;
  }

  if (encStatus?.locked) {
    return (
      <UnlockModal
        onUnlocked={() =>
          qc.invalidateQueries({ queryKey: ["encryptionStatus"] })
        }
      />
    );
  }

  return (
    <BrowserRouter>
      {/* Keyed on the language: a switch remounts the screens, so every
          date, number and unit already shown — memoized chart configs and
          uPlot axes included — is written again in the new language. The
          router keeps the place, React Query keeps the data. */}
      <AppShell key={language}>
        {pendingFiles.length > 0 && (
          <div className="flex items-center justify-between gap-3 px-4 py-2.5 bg-accent-soft border-b border-border text-sm shrink-0">
            <span className="text-ink">
              {rt("app.watch.found", {
                count: pendingFiles.length,
                files: <strong>{formatNumber(pendingFiles.length, 0, language)}</strong>,
              })}
            </span>
            <div className="flex items-center gap-2">
              <button
                onClick={watchImport}
                disabled={watchImporting}
                className="px-3 py-1 rounded-field bg-accent text-accent-ink text-xs font-medium hover:bg-accent-2 disabled:opacity-50"
              >
                {watchImporting ? t("common.importing") : t("common.import")}
              </button>
              <button
                onClick={watchDismiss}
                className="px-3 py-1 rounded-field border border-border-2 text-muted text-xs font-medium hover:text-ink hover:bg-card-2"
              >
                {t("app.watch.dismiss")}
              </button>
            </div>
          </div>
        )}
        <div className="flex-1 min-h-0">
          <Routes>
            <Route path="/" element={<DashboardPage />} />
            <Route path="/library" element={<Library />} />
            <Route path="/activity/:id" element={<ActivityDetailPage />} />
            <Route path="/segments" element={<Segments />} />
            <Route path="/training" element={<Training />} />
            <Route path="/settings" element={<SettingsPage />} />
            {/* The registry moved into Settings → Plugins; old links still land there. */}
            <Route path="/plugins" element={<Navigate to={settingsPath("plugins")} replace />} />
            <Route path="/plugin/:pluginId" element={<PluginPage />} />
            <Route path="/plugin/:pluginId/sync" element={<PluginPage point="sync.source" />} />
          </Routes>
        </div>
        <ToastContainer />
        <ConfirmDialogHost />
        <ImportProgressOverlay />
        <FeedbackModal />
        <DropImportOverlay />
      </AppShell>
    </BrowserRouter>
  );
}

function App() {
  return (
    <QueryClientProvider client={queryClient}>
      <AppContent />
    </QueryClientProvider>
  );
}

export default App;
