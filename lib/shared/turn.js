import { prepareInput, beforeDeadline } from "./stream.js";
import { router } from "./routing.js";

// All providers share the same upload, account resolution and route commit.
// Provider-specific region, product and model checks still run after this step.
export async function resolveTurn(req, res, origin, identity, reject, routes = router) {
  const input = await prepareInput(req, res, origin.store);
  if (input.cancelled) return;
  if (input.status) {
    const [code, message] = {
      401: ["not_signed_in", "渠道账号不可用，请在渠道中心检查登录状态。"],
      413: ["too_large", "Payload too large"],
      504: ["timeout", "Preparation timeout"],
    }[input.status] ?? ["invalid_json", "Invalid request"];
    reject(res, input.status === 401 ? 400 : input.status, code, message);
    return;
  }
  const { request, started } = input;
  try {
    const target = routes.choose(origin, request);
    const credential =
      target === origin ? input.credential : await beforeDeadline(target.store.resolve(), res, started);
    if (res.destroyed) return;
    routes.confirm(origin, request, target, identity(input.credential), identity(credential));
    return { input, request, started, target, credential };
  } catch {
    if (!res.destroyed)
      reject(res, 503, "channel_unavailable", "Channel unavailable or account changed. Start a new session.");
  }
}
