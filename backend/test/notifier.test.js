const { createNotifier } = require("../src/notifier");
const { silentLogger } = require("./helpers/fakes");

const incident = { _id: "abc", service: "svc", severity: "CRITICAL", message: "boom", count: 7, errorType: "boom" };

test("posts to Slack when a webhook is configured", async () => {
  const httpPost = jest.fn().mockResolvedValue();
  const emit = jest.fn();
  await createNotifier({ slackWebhookUrl: "https://hooks.example/x", httpPost, getIo: () => ({ emit }), logger: silentLogger })(incident);

  expect(httpPost).toHaveBeenCalledWith("https://hooks.example/x", expect.objectContaining({ text: expect.stringContaining("svc") }));
});

test("skips Slack entirely when no webhook is configured", async () => {
  const httpPost = jest.fn();
  await createNotifier({ slackWebhookUrl: null, httpPost, getIo: () => ({ emit() {} }), logger: silentLogger })(incident);
  expect(httpPost).not.toHaveBeenCalled();
});

test("emits the incident, with a string _id, on the socket", async () => {
  const emit = jest.fn();
  await createNotifier({ slackWebhookUrl: null, httpPost: jest.fn(), getIo: () => ({ emit }), logger: silentLogger })({
    ...incident,
    _id: { toString: () => "507f1f77bcf86cd799439011" },
  });
  expect(emit).toHaveBeenCalledWith("new-incident", expect.objectContaining({ _id: "507f1f77bcf86cd799439011", service: "svc" }));
});

test("a Slack failure does not throw and the socket emit still happens", async () => {
  const emit = jest.fn();
  const notify = createNotifier({
    slackWebhookUrl: "https://hooks.example/x",
    httpPost: jest.fn().mockRejectedValue(new Error("503")),
    getIo: () => ({ emit }),
    logger: silentLogger,
  });
  await expect(notify(incident)).resolves.toBeUndefined();
  expect(emit).toHaveBeenCalled();
});

test("an uninitialised socket does not throw", async () => {
  const notify = createNotifier({
    slackWebhookUrl: null,
    httpPost: jest.fn(),
    getIo: () => {
      throw new Error("Socket.io not initialized yet");
    },
    logger: silentLogger,
  });
  await expect(notify(incident)).resolves.toBeUndefined();
});
