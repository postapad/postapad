// Size limits for showing an attached text file in the embed box, DOM-free.

/** Text at least this big shows a notice that editing may be slow. */
export const TEXT_WARN_BYTES = 1024 * 1024;
/** Text bigger than this is not opened in the box: it shows as a file chip (Open / Save as). */
export const TEXT_MAX_BYTES = 5 * 1024 * 1024;
