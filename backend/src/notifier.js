// Outbound notifications for a newly created incident. Never throws:
// the incident already exists, a failed Slack call must not undo or retry it.
function createNotifier({ slackWebhookUrl, httpPost, getIo, logger }) {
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

    try {
      // Emit the saved incident (with _id) so the dashboard can open its details.
      getIo().emit("new-incident", { ...incident, _id: String(incident._id) });
    } catch (err) {
      logger.debug({ err: err.message }, "socket not initialised; skipping new-incident emit");
    }
  };
}

module.exports = { createNotifier };
