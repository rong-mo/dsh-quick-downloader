/**
 * dsh-quick-downloader / visual-fx — the "download visual enhancement"
 * component.
 *
 * This row exists so the feature can be switched on and off from the plugin
 * page next to every other component, instead of hiding a checkbox in the
 * downloader's own settings. Being a component makes the state obvious: the
 * component list says how many are running, and the toggle is the switch.
 *
 * The whole implementation lives in `client.js`, which only asks whether this
 * service is present. So the component's job is exactly one thing: provide it
 * while — and only while — the row is enabled.
 */
export const name = 'dsh-quick-downloader-visual-fx'

export function apply(ctx) {
  /* Presence *is* the setting. A disabled row never runs `apply`, so the
     service disappears and the downloader falls back to the plain bar with no
     stale flag to clean up. */
  ctx.provide('quickDownloaderVisualFx', {
    enabled: true,
    /* Blue → violet, one hue ramp so the colour tracks the percentage. */
    from: 214,
    to: 262,
  })
}
