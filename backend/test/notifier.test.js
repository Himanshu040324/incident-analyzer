const { createNotifier } = require("../src/notifier");
const { silentLogger } = require("./helpers/fakes");

const incident = { _id: "abc", service: "svc", severity: "CRITICAL", message: "boom", count: 7, errorType: "boom" };

test("posts to Slack when a webhook is configured", async () => {
  const httpPost = jest.fn().mockResolvedValue();
  await createNotifier({ slackWebhookUrl: "https://hooks.example/x", httpPost, publish: jest.fn(), logger: silentLogger })(incident);

  expect(httpPost).toHaveBeenCalledWith("https://hooks.example/x", expect.objectContaining({ text: expect.stringContaining("svc") }));
});

test("skips Slack entirely when no webhook is configured", async () => {
  const httpPost = jest.fn();
  await createNotifier({ slackWebhookUrl: null, httpPost, publish: jest.fn(), logger: silentLogger })(incident);
  expect(httpPost).not.toHaveBeenCalled();
});

test("publishes the incident, with a string _id, on the event bus", async () => {
  const publish = jest.fn();
  await createNotifier({ slackWebhookUrl: null, httpPost: jest.fn(), publish, logger: silentLogger })({
    ...incident,
    _id: { toString: () => "507f1f77bcf86cd799439011" },
  });
  expect(publish).toHaveBeenCalledWith("new-incident", expect.objectContaining({ _id: "507f1f77bcf86cd799439011", service: "svc" }));
});

test("a Slack failure does not throw and the event is still published", async () => {
  const publish = jest.fn();
  const notify = createNotifier({
    slackWebhookUrl: "https://hooks.example/x",
    httpPost: jest.fn().mockRejectedValue(new Error("503")),
    publish,
    logger: silentLogger,
  });
  await expect(notify(incident)).resolves.toBeUndefined();
  expect(publish).toHaveBeenCalled();
});


