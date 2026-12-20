import { get } from "node:http";

const path = process.argv[2];
if (path !== "/health" && path !== "/ready") throw new Error("Expected /health or /ready");
const request = get({ host: "127.0.0.1", port: Number(process.env.PORT || "3000"), path }, (response) => {
  response.resume();
  if (response.statusCode !== 200) process.exitCode = 1;
});
request.setTimeout(4000, () => request.destroy(new Error("Probe timed out")));
request.on("error", () => {
  process.exitCode = 1;
});
