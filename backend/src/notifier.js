// Outbound notifications for a newly created incident. Never throws:
// the incident already exists, a failed Slack call must not undo or retry it.
//
// `publish(type, payload)` is the event bus (Redis pub/sub); the API process
// relays "new-incident" to connected dashboards.
function createNotifier({ slackWebhookUrl, httpPost, publish, logger }) {
  return async function notify(incident) {
    logger.warn(
      { service: incident.service, errorType: incident.errorType, severity: incident.severity },
      "ALERT fired",
    );

    if (slackWebhookUrl) {
      try {
        await httpPost(slackWebhookUrl, {
          text: `🚨 *${incident.severity}* incident on *${incident.service}*\n> ${incident.message}\n${incident.count} occurrences in the last window.`,
        });
      } catch (err) {
        logger.error({ err: err.message }, "Slack post failed");
      }
    } else {
      logger.debug("SLACK_WEBHOOK_URL not set; skipping Slack notification");
    }

    // Publish the saved incident (with a string _id) so the dashboard can open its details.
    await publish("new-incident", { ...incident, _id: String(incident._id) });
  };
}

module.exports = { createNotifier };
