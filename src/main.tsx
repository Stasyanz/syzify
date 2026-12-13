import React from "react";
import ReactDOM from "react-dom/client";
import App from "./App";
import { initTheme } from "./lib/theme";
import { initLanguage } from "./lib/i18n";
import { initExternalLinks } from "./lib/externalLinks";
import { initContextMenuGuard } from "./lib/contextMenu";
import { resetWindowFullscreen } from "./lib/windowFullscreen";

// Apply the persisted Trailhead theme before first paint to avoid a flash.
initTheme();
initLanguage();
// Route external links (e.g. the Leaflet map attribution) to the system
// browser so they can't navigate the app webview away from itself.
initExternalLinks();
// No "Back" / "Reload" on a right-click: the WebView's own menu stays for
// text only (#344).
initContextMenuGuard();
// A ride's full screen does not outlive the screen that asked for it (#408).
resetWindowFullscreen();

ReactDOM.createRoot(document.getElementById("root") as HTMLElement).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
);
