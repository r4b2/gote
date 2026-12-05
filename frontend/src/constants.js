// Constants for the Gote Notes Application

export const UI_CONSTANTS = {
  // Timing
  SEARCH_DEBOUNCE_MS: 300,
  AUTO_SAVE_DELAY_MS: 1000,
  SESSION_TIMEOUT_MS: 30 * 60 * 1000, // 30 minutes
  AUTO_LOGOUT_WARNING_MS: 5 * 60 * 1000, // 5 minutes before logout

  // UI Limits
  MAX_NOTE_PREVIEW_LENGTH: 200,
  MIN_PASSWORD_LENGTH: 6,

  // File Extensions
  NOTE_FILE_EXTENSION: ".json",
  BACKUP_FILE_PREFIX: "backup-",

  // Animation Durations
  FADE_DURATION_MS: 300,
  SLIDE_DURATION_MS: 300,
};
