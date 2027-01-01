export async function register(): Promise<void> {
  if (process.env.NEXT_RUNTIME !== "nodejs") return;
  if (process.env.NODE_ENV === "test") return;
  const { config } = await import("./lib/config");
  if (!config.alertWebhookUrl) return;
  // Run the alert evaluator periodically without blocking server startup.
  const timer = setInterval(() => {
    void import("./lib/observability")
      .then(({ evaluateAndDispatchAlerts }) => evaluateAndDispatchAlerts())
      .catch(() => {});
  }, 60_000);
  timer.unref?.();
}
