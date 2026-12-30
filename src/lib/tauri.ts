import { invoke } from "@tauri-apps/api/core";
import { ALL_SCOPES } from "./encryptionScopes";
import type {
  CommandError,
  CourseCandidate,
  SimTrack,
  FoundPluginDevice,
  ChosenPluginDevice,
  CoursePreview,
  CourseSource,
  ActivitySummary,
  ActivityDetail,
  ActivityFilters,
  ActivityUpdate,
  ActivityLocation,
  AdjacentActivities,
  RecordBadge,
  ImportResult,
  ImportDatasource,
  DaySummary,
  DashboardData,
  CacheInfo,
  Gear,
  GearInput,
  GearItem,
  GearTargets,
  RuleCandidates,
  WatchFolder,
  ScanResult,
  DeviceStats,
  ScanPreview,
  EncryptionStatus,
  UpdateCheck,
  LocationUpdateResult,
  LocationHit,
  FtpUpdateResult,
  Photo,
  AttachPhotosResult,
  PowerCurveData,
  Segment,
  SegmentEffortRow,
  SegmentLeaderboardRow,
  SegmentSummaryRow,
  SimilarSegment,
  PluginInfo,
  PluginEndpoint,
  PluginContribution,
  PluginTurnedOff,
  RiderProfile,
  ViewSpec,
  MonitoringSummary,
  RecoveryNight,
  MonitoringDeleted,
  Found,
  SensorRole,
  TimeInZone,
  TrainingFinish,
  TrainingLive,
  WorkoutList,
  AntKeyStatus,
  PendingRide,
} from "./types";

/**
 * True when running inside the Tauri webview. Tauri 2 exposes
 * `__TAURI_INTERNALS__` (not `__TAURI__`, which only exists with
 * withGlobalTauri) — use this so environment-gated features like the caching
 * tile:// protocol actually activate in the app.
 */
export function isTauri(): boolean {
  return "__TAURI_INTERNALS__" in window;
}

export const api = {
  importFiles: (paths: string[]) =>
    invoke<ImportResult>("import_files", { paths }),

  getImportDatasources: () =>
    invoke<ImportDatasource[]>("get_import_datasources"),

  runImportDatasource: (id: string, path: string) =>
    invoke<ImportResult>("run_import_datasource", { id, path }),

  getActivities: (filters: ActivityFilters) =>
    invoke<ActivitySummary[]>("get_activities", { filters }),

  getActivityDetail: (id: string) =>
    invoke<ActivityDetail>("get_activity_detail", { id }),

  getAdjacentActivities: (id: string) =>
    invoke<AdjacentActivities>("get_adjacent_activities", { id }),

  getActivityRecordBadges: (id: string) =>
    invoke<RecordBadge[]>("get_activity_record_badges", { id }),

  /** Mean-max power curve of the activity + the all-time envelope. */
  getPowerCurve: (id: string) =>
    invoke<PowerCurveData>("get_power_curve", { id }),

  updateActivity: (id: string, updates: ActivityUpdate) =>
    invoke<void>("update_activity", { id, updates }),

  getUsedSportTypes: () => invoke<string[]>("get_used_sport_types"),

  /** [firstYear, lastYear] across all activities, or null for an empty library. */
  getActivityYearRange: () => invoke<[number, number] | null>("get_activity_year_range"),

  deleteActivity: (id: string) =>
    invoke<void>("delete_activity", { id }),

  /** Combine several same-day activities into one triathlon; returns its id. */
  mergeIntoTriathlon: (activityIds: string[]) =>
    invoke<string>("merge_into_triathlon", { activityIds }),

  /** Reverse a merge: free the legs and delete the container. */
  unmergeTriathlon: (id: string) =>
    invoke<void>("unmerge_triathlon", { id }),

  searchActivities: (query: string) =>
    invoke<ActivitySummary[]>("search_activities", { query }),


  updateActivityLocation: (id: string, locationText: string) =>
    invoke<LocationUpdateResult>("update_activity_location", { id, locationText }),

  setActivityLocationPoint: (id: string, lat: number, lon: number) =>
    invoke<LocationUpdateResult>("set_activity_location_point", { id, lat, lon }),

  searchLocations: (query: string) => invoke<LocationHit[]>("search_locations", { query }),

  setActivityLocationNamed: (id: string, name: string, lat: number, lon: number) =>
    invoke<LocationUpdateResult>("set_activity_location_named", { id, name, lat, lon }),

  setActivityFtp: (id: string, ftpW: number) => invoke<FtpUpdateResult>("set_activity_ftp", { id, ftpW }),

  getActivityLocations: (filters?: ActivityFilters) =>
    invoke<ActivityLocation[]>("get_activity_locations", { filters: filters ?? null }),

  getCalendarData: (year: number, month: number, filters?: ActivityFilters) =>
    invoke<DaySummary[]>("get_calendar_data", { year, month, filters: filters ?? null }),

  startGeocoding: () => invoke<void>("start_geocoding"),

  exportActivityGpx: (id: string, destPath: string, privacyRadiusM?: number) =>
    invoke<void>("export_activity_gpx", { id, destPath, privacyRadiusM }),

  exportActivityFit: (id: string, destPath: string) =>
    invoke<void>("export_activity_fit", { id, destPath }),

  backupVault: (destPath: string) =>
    invoke<void>("backup_vault", { destPath }),

  restoreVault: (backupPath: string) =>
    invoke<{ restored: boolean; error: CommandError | null; preserved_at: string | null }>(
      "restore_vault",
      { backupPath }
    ),

  getTileCacheInfo: () =>
    invoke<CacheInfo>("get_tile_cache_info"),

  clearTileCache: () =>
    invoke<void>("clear_tile_cache"),

  /** Whether the user gave a key to Esri's satellite imagery (#418). */
  satelliteKeyKnown: () => invoke<boolean>("satellite_key_known"),
  /** Keeps the key once Esri takes it; null forgets it and its tiles. */
  satelliteSetKey: (key: string | null) => invoke<void>("satellite_set_key", { key }),

  listGear: () => invoke<GearItem[]>("list_gear"),

  createGear: (input: GearInput) => invoke<Gear>("create_gear", { input }),

  updateGear: (id: string, input: GearInput) =>
    invoke<void>("update_gear", { id, input }),

  setGearRetired: (id: string, retired: boolean) =>
    invoke<void>("set_gear_retired", { id, retired }),

  deleteGear: (id: string) => invoke<void>("delete_gear", { id }),

  setActivityGear: (activityId: string, gearId: string | null) =>
    invoke<void>("set_activity_gear", { activityId, gearId }),

  /** The Garage card's quick action; resolves to how many activities were assigned. */
  assignGearHistory: (id: string) => invoke<number>("assign_gear_history", { id }),

  /** What putting the filtered activities on the item would do. */
  countGearTargets: (filters: ActivityFilters, gearId: string) =>
    invoke<GearTargets>("count_gear_targets", { filters, gearId }),

  /** Put every activity the filters match on the item; resolves to how many were assigned. */
  assignGearToFiltered: (filters: ActivityFilters, gearId: string) =>
    invoke<number>("assign_gear_to_filtered", { filters, gearId }),

  /** The profile names and sensors the vault's files carried, for the rules. */
  gearRuleCandidates: () => invoke<RuleCandidates>("gear_rule_candidates"),

  /** Put the rules over the history; resolves to how many activities were assigned. */
  applyGearRules: () => invoke<number>("apply_gear_rules"),

  getWatchFolders: () =>
    invoke<WatchFolder[]>("get_watch_folders"),

  addWatchFolder: (path: string) =>
    invoke<WatchFolder>("add_watch_folder", { path }),

  removeWatchFolder: (id: number) =>
    invoke<void>("remove_watch_folder", { id }),

  scanWatchFolders: () =>
    invoke<ScanResult>("scan_watch_folders"),

  /** Files that arrived while the app was closed, not yet in the vault (#221). */
  catchUpWatchFiles: () =>
    invoke<string[]>("catch_up_watch_files"),

  getVaultPath: () =>
    invoke<string>("get_vault_path"),

  /** A boot-time vault error (protected folder / no access, a vault too
   * new), or null: coded like a rejection (#244), said through `errorText`. */
  getVaultError: () =>
    invoke<CommandError | null>("get_vault_error"),

  /** Move the vault to a new folder; resolves to the new root. */
  relocateVault: (destPath: string) =>
    invoke<string>("relocate_vault", { destPath }),

  /** Point the app at another vault root without moving data — the current
   * vault stays on disk. With `expectExisting` the folder must already hold a
   * vault; otherwise a fresh one is created there (never inside an existing
   * vault). Caller restarts the app afterwards. */
  switchVault: (destPath: string, expectExisting: boolean) =>
    invoke<string>("switch_vault", { destPath, expectExisting }),

  restartApp: () =>
    invoke<void>("restart_app"),

  checkForUpdates: () =>
    invoke<UpdateCheck>("check_for_updates"),

  /** Download + install the signed update bundle; the app restarts itself,
   * so on success this promise never resolves. */
  installUpdate: () =>
    invoke<void>("install_update"),

  // Device Detection
  getDetectedDevices: () =>
    invoke<DeviceStats[]>("get_detected_devices"),

  previewWatchFolders: () =>
    invoke<ScanPreview>("preview_watch_folders"),

  // Settings (key-value)
  getRiderProfile: () =>
    invoke<RiderProfile>("get_rider_profile"),

  setRiderProfile: (profile: RiderProfile) =>
    invoke<void>("set_rider_profile", { profile }),

  getSetting: (key: string) =>
    invoke<string | null>("get_setting", { key }),

  setSetting: (key: string, value: string) =>
    invoke<void>("set_setting", { key, value }),

  // Legal texts bundled as resources (LICENSE / plugin exception / notices)
  getLegalText: (doc: "license" | "exception" | "antKey" | "notices") =>
    invoke<string>("get_legal_text", { doc }),

  // Encryption
  getEncryptionStatus: () =>
    invoke<EncryptionStatus>("get_encryption_status"),

  unlockVault: (password: string) =>
    invoke<void>("unlock_vault", { password }),

  // Always all three scopes (#209): the command still takes a set, but a
  // partial one must not be expressible from the frontend.
  enableEncryption: (password: string) =>
    invoke<void>("enable_encryption", { password, scopes: ALL_SCOPES }),

  disableEncryption: (password: string) =>
    invoke<void>("disable_encryption", { password }),

  // Watcher
  restartWatcher: () =>
    invoke<void>("restart_watcher"),

  // Dashboard
  getDashboardData: () => invoke<DashboardData>("get_dashboard_data"),
  /** Every indexed night, for the calendar cells and popups. */
  getRecoveryNights: () => invoke<RecoveryNight[]>("get_recovery_nights"),
  getMonitoringSummary: () => invoke<MonitoringSummary>("get_monitoring_summary"),
  /** Delete the monitoring data of an inclusive local-date range. */
  deleteMonitoringRange: (from: string, to: string) =>
    invoke<MonitoringDeleted>("delete_monitoring_range", { from, to }),

  // Photos
  attachPhotos: (activityId: string, paths: string[]) =>
    invoke<AttachPhotosResult>("attach_photos", { activityId, paths }),

  getPhotos: (activityId: string) =>
    invoke<Photo[]>("get_photos", { activityId }),

  deletePhoto: (photoId: string) =>
    invoke<void>("delete_photo", { photoId }),

  updatePhotoCaption: (photoId: string, caption: string | null) =>
    invoke<void>("update_photo_caption", { photoId, caption }),

  reorderPhotos: (photoIds: string[]) =>
    invoke<void>("reorder_photos", { photoIds }),

  saveShareImage: (destPath: string, pngBase64: string) =>
    invoke<void>("save_share_image", { destPath, pngBase64 }),

  getPhotoDataUrl: (photoId: string, size: "thumb" | "full" = "full") =>
    invoke<string>("get_photo_data_url", { photoId, size }),

  // Segments
  checkSimilarSegments: (activityId: string, startIdx: number, endIdx: number) =>
    invoke<SimilarSegment[]>("check_similar_segments", { activityId, startIdx, endIdx }),

  saveSegment: (activityId: string, startIdx: number, endIdx: number, name: string) =>
    invoke<Segment>("save_segment", { activityId, startIdx, endIdx, name }),

  getActivitySegmentEfforts: (activityId: string) =>
    invoke<SegmentEffortRow[]>("get_activity_segment_efforts", { activityId }),

  listSegments: () => invoke<SegmentSummaryRow[]>("list_segments"),

  renameSegment: (id: string, name: string) =>
    invoke<void>("rename_segment", { id, name }),

  deleteSegment: (id: string) => invoke<void>("delete_segment", { id }),

  getSegmentEfforts: (id: string) =>
    invoke<SegmentLeaderboardRow[]>("get_segment_efforts", { id }),

  // Plugins
  getPlugins: () => invoke<PluginInfo[]>("get_plugins"),

  installPluginFromFile: (path: string) =>
    invoke<PluginInfo>("install_plugin_from_file", { path }),

  installPluginFromPackage: (path: string) =>
    invoke<PluginInfo>("install_plugin_from_package", { path }),

  setPluginEnabled: (id: string, enabled: boolean) =>
    invoke<void>("set_plugin_enabled", { id, enabled }),

  uninstallPlugin: (id: string) =>
    invoke<void>("uninstall_plugin", { id }),

  getPluginNetworkEndpoints: () =>
    invoke<PluginEndpoint[]>("get_plugin_network_endpoints"),

  /** The plugins turned off for a permission the user did not agree to,
   * each told of once (#347). */
  takePluginsTurnedOff: () =>
    invoke<PluginTurnedOff[]>("take_plugins_turned_off"),

  getPluginContributions: (point: string) =>
    invoke<PluginContribution[]>("get_plugin_contributions", { point }),

  renderPluginView: (pluginId: string, point: string, context: string) =>
    invoke<ViewSpec>("render_plugin_view", { pluginId, point, context }),

  // ── Indoor training (#273): the ride runs in the backend; live values
  // come as `training:live` events (see useTrainingLive). ──
  trainingScan: (seconds?: number) =>
    invoke<Found>("training_scan", { seconds: seconds ?? null }),
  /** `pedals`: none, one device, or a pair's two (left, right). */
  trainingConnect: (trainer: string, pedals: string[], strap: string | null) =>
    invoke<void>("training_connect", { trainer, pedals, strap }),
  /** A strap or pedals join the open session (#430). `addresses`: the
   * strap's, or the pedals' one or a pair's two (left, right). */
  trainingAddSensor: (role: SensorRole, addresses: string[]) => invoke<void>("training_add_sensor", { role, addresses }),
  /** A strap or pedals leave the open session (#430). */
  trainingRemoveSensor: (role: SensorRole) => invoke<void>("training_remove_sensor", { role }),
  trainingBegin: () => invoke<void>("training_begin"),
  trainingLap: () => invoke<void>("training_lap"),
  trainingPause: () => invoke<void>("training_pause"),
  trainingResume: () => invoke<void>("training_resume"),
  /** ERG: hold `watts` (1–2000); null rides free. */
  trainingSetTarget: (watts: number | null) => invoke<void>("training_set_target", { watts }),
  trainingFinish: () => invoke<TrainingFinish>("training_finish"),
  trainingDiscard: () => invoke<void>("training_discard"),
  trainingLeave: () => invoke<void>("training_leave"),
  trainingLive: () => invoke<TrainingLive | null>("training_live"),
  trainingFtp: () => invoke<number | null>("training_ftp"),
  /** The HR zones a ride now will be read by, as an activity's rows with no time; none recorded: empty. */
  trainingHrZones: () => invoke<TimeInZone[]>("training_hr_zones"),
  trainingAntKey: () => invoke<AntKeyStatus>("training_ant_key"),
  trainingSetAntKey: (key: string | null) => invoke<void>("training_set_ant_key", { key }),
  trainingWorkouts: () => invoke<WorkoutList>("training_workouts"),
  trainingSetWorkoutsDir: (dir: string) => invoke<void>("training_set_workouts_dir", { dir }),
  trainingStartWorkout: (path: string) => invoke<void>("training_start_workout", { path }),
  trainingCourseCandidates: (query: string) => invoke<CourseCandidate[]>("training_course_candidates", { query }),
  trainingCourse: (source: CourseSource, reversed: boolean) => invoke<CoursePreview>("training_course", { source, reversed }),
  trainingSimTrack: () => invoke<SimTrack | null>("training_sim_track"),
  trainingStartCourse: (source: CourseSource, reversed: boolean, startM: number, finishM: number, gearId: string | null) =>
    invoke<void>("training_start_course", { source, reversed, startM, finishM, gearId }),
  trainingSetDifficulty: (pct: number) => invoke<void>("training_set_difficulty", { pct }),
  trainingClearCourse: () => invoke<void>("training_clear_course"),
  trainingSetGears: (on: boolean) => invoke<void>("training_set_gears", { on }),
  trainingShift: (by: number) => invoke<void>("training_shift", { by }),
  trainingScanPluginDevices: (seconds?: number) => invoke<FoundPluginDevice[]>("training_scan_plugin_devices", { seconds }),
  trainingAddPluginDevice: (pluginId: string, address: string, name: string | null) =>
    invoke<void>("training_add_plugin_device", { pluginId, address, name }),
  trainingForgetPluginDevice: (pluginId: string) => invoke<void>("training_forget_plugin_device", { pluginId }),
  trainingDeviceOnLaunch: (pluginId: string, address: string, enabled: boolean) =>
    invoke<void>("training_device_on_launch", { pluginId, address, enabled }),
  trainingChosenPluginDevices: () => invoke<ChosenPluginDevice[]>("training_chosen_plugin_devices"),
  trainingPending: () => invoke<PendingRide[]>("training_pending"),
  trainingFinishPending: (startUnix: number) =>
    invoke<TrainingFinish>("training_finish_pending", { startUnix }),
  trainingDiscardPending: (startUnix: number) =>
    invoke<void>("training_discard_pending", { startUnix }),
};
