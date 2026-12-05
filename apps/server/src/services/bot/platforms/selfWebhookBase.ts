/** Long-lived connections forward inbound events to the local application. */
export const selfWebhookBase = (publicUrl?: string) =>
  (process.env.INTERNAL_APP_URL?.trim() || publicUrl?.trim() || '').replace(/\/+$/, '');
