// Build-time opt-in for both the UI and the server. The worker independently
// enforces settlement-only mode and exchange eligibility before execution.
export const newOrdersEnabled = process.env.NEXT_PUBLIC_PREDICTION_ORDERS_ENABLED === 'true';
export const ordersPausedMessage =
  'New predictions are temporarily paused. Existing predictions can still settle.';
