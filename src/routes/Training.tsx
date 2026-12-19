import { useEffect, useState } from "react";
import { useT } from "../lib/i18n";
import { routeBeforeRide, trainingSupported } from "../lib/training";
import { useTrainingLive } from "../hooks/useTrainingLive";
import { CoursePicker } from "../components/training/CoursePicker";
import { DevicesCorner } from "../components/training/DevicesCorner";
import { LiveRide } from "../components/training/LiveRide";
import { PendingRides } from "../components/training/PendingRides";
import { useTrainingPageShown } from "../components/training/useFinished";
import { useRideViewStore } from "../stores/rideViewStore";
import { useSimCourseStore } from "../stores/simCourseStore";

/** One centred column, the title's and the content's alike (#315), built
 * as Settings builds its own (#325): the same width, the padding inside. */
const COLUMN = "max-w-[760px] mx-auto px-6";

/** Before the devices are connected: the way to them, and what they are for. */
function ConnectFirst({ onConnect }: { onConnect: () => void }) {
  const t = useT();
  const chosen = useSimCourseStore((s) => s.chosen);
  return (
    <div className="flex flex-col items-center gap-2 text-center">
      <button className="px-4 py-1.5 rounded-field bg-accent text-accent-ink text-sm font-medium hover:bg-accent-2" onClick={onConnect}>
        {t("training.corner.connect")}
      </button>
      <p className="text-sm text-muted">{t(chosen ? "training.corner.chosen" : "training.corner.free")}</p>
    </div>
  );
}

/** The /training page (#273, macOS only): pick a route, connect the devices
 * in the corner, then ride; a ride a crash left behind is offered first. The
 * ride itself runs in the backend, so leaving the page does not stop it, and
 * its end keeps the devices connected for the next one (#429). */
export function Training() {
  const t = useT();
  const live = useTrainingLive();
  useTrainingPageShown();
  const supported = trainingSupported();
  // A course asked for from an activity's page (#487) waits until the session is known: the picker, if one is
  // shown then, has read it as it was drawn. Taken or not, it is dropped then and not kept for another day.
  // Not on leaving the screen: a development build leaves and comes back at once, before any picker.
  const ask = useSimCourseStore((s) => s.ask);
  const known = live !== undefined;
  useEffect(() => {
    if (known) ask(null);
  }, [known, ask]);
  const [devicesOpen, setDevicesOpen] = useState(false);
  // Covered by full screen: Tab must not reach what is not seen.
  const covered = useRideViewStore((s) => s.fullscreen) && live?.sim != null;
  // Connected: the panel has served. The session over: so has its panel.
  // Covered, it would take the Escape that leaves full screen.
  const session = live != null;
  useEffect(() => setDevicesOpen(false), [session, covered]);
  return (
    <div className="flex flex-col h-full">
      {/* overflow-y-scroll, as Settings: the scrollbar's gutter always
          kept, so the column neither shifts when the page starts to
          scroll nor sits off Settings' edges. */}
      <main className="flex-1 overflow-y-scroll scroll-themed">
        <div className="sticky top-0 z-10 bg-bg pt-3 pb-2" inert={covered}>
          <div className={`${COLUMN} relative flex items-center justify-between gap-3`}>
            <h2 className="!m-0 text-lg font-bold">{t("training.title")}</h2>
            {live !== undefined && (supported || live) && <DevicesCorner live={live} open={devicesOpen} onOpen={setDevicesOpen} />}
          </div>
        </div>
        <div className={`${COLUMN} pb-6 pt-1 flex flex-col gap-4`}>
          {/* No ride under way: a ride left behind may be finished, with the
              devices connected too (#429). */}
          {(live === null || live?.phase === "pairing") && <PendingRides />}
          {/* One picker before the devices are connected and after: a route
              picked is kept as they connect. */}
          {live !== undefined && (live ? routeBeforeRide(live) : supported) && <CoursePicker pairing />}
          {live && <LiveRide live={live} />}
          {/* Elsewhere the page is reached from Settings, for rides a Mac
              left in the vault. */}
          {live === null &&
            (supported ? <ConnectFirst onConnect={() => setDevicesOpen(true)} /> : <p className="text-sm text-muted">{t("training.unsupported")}</p>)}
        </div>
      </main>
    </div>
  );
}
