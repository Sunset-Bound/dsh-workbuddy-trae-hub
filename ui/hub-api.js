export function createHubApi(request = (...args) => fetch(...args)) {
  const send = (route, method, body, signal) => request("/plugins/dsh-connect/" + route, {
    method, credentials: "same-origin", signal,
    headers: { accept: "application/json", ...(body === undefined ? {} : { "content-type": "application/json" }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return {
    status: (auto, signal) => send("status", auto ? "POST" : "GET", undefined, signal),
    refresh: channel => send("auth", "POST", { op: "refresh", channel }),
    checkin: channel => send(channel === undefined ? "checkin" : "checkin/" + encodeURIComponent(channel), "POST"),
    settings: patch => send("settings", "POST", patch),
    models: (channel, changes) => send("models", "POST", { channel, changes }),
  };
}

export const hubApi = createHubApi();
