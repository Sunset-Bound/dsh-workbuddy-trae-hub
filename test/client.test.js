import { createPerformanceView } from "../ui/performance.js";
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { createRequire } from "node:module";
import React from "react";
import renderer from "react-test-renderer";
import { createAccountEditor } from "../ui/editor.js";
import { createAccounts } from "../ui/accounts.js";
import { panelPlacement } from "../ui/panel.js";

test("sidebar popover stays inside narrow and resized desktop windows", () => {
  for (const [width, height] of [[280, 320], [360, 640], [1280, 900]]) {
    for (const right of [-20, 48, 260, width + 30]) {
      for (const bottom of [24, height - 16, height + 20]) {
        const p = panelPlacement({ right, bottom }, width, height);
        assert.ok(p.left >= 8 && p.left + p.width <= width - 8);
        assert.ok(p.bottom >= 8 && p.bottom + p.maxHeight <= height - 8);
      }
    }
  }
  assert.equal(panelPlacement({ right: 240, bottom: 880 }, 1280, 900).left, 250);
});

const { act, create } = renderer;
const require = createRequire(import.meta.url);

test("production bundle installs settings and sidebar, even without optional slots", () => {
  let bundle;
  const errors = [];
  runInNewContext(readFileSync("lib/client.js", "utf8"), {
    window: { __ModuleLoader__: { load: (x) => (bundle = x) } },
    console: { error: (...args) => errors.push(args) },
  });
  assert.equal(bundle.id, "dsh-channel-hub");
  const client = bundle.factory((name) => (name === "react-dom" ? {} : require(name)));
  assert.equal(client.name, "dsh-connect-client");
  for (const available of [
    ["sidebar.footer.action"],
    ["settings.plugins.tab"],
    ["plugins.bundle.config", "settings.plugin.item"],
  ]) {
    const found = [];
    client.apply({
      effect: (f) => f(),
      locale: { register() {}, bind: () => (key) => key },
      slots: {
        inject: (slot, f) => available.includes(slot) && f(),
        register: (spec, component) => {
          assert.equal(typeof component, "function");
          found.push(spec.name);
          return () => {};
        },
      },
    });
    assert.deepEqual([...new Set(found)].sort(), available.sort());
  }
  assert.deepEqual(errors, []);
});

function editor(ctx, props) {
  let view;
  act(() => {
    view = create(React.createElement(createAccountEditor(React, {}), { t: (key) => key, ...props }));
  });
  ctx.after(() => act(() => view.unmount()));
  const button = (key) => view.root.findAllByType("button").find((node) => node.children[0] === key);
  return { view, button };
}
test("Trae direct entry has masked token, replacement confirmation and clears on save", async (ctx) => {
  let saved;
  const { view, button } = editor(ctx, {
    row: { kind: "trae", configured: true },
    onSave: async (raw) => {
      saved = JSON.parse(raw);
      return true;
    },
  });
  act(() => button("manualTrae").props.onClick());
  const change = (type, value) => act(() => view.root.findByProps({ type }).props.onChange({ target: { value } }));
  change("password", "fixture");
  change("text", "123");
  act(() => view.root.findByType("select").props.onChange({ target: { value: "solo" } }));
  assert.equal(button("authSave").props.disabled, true);
  act(() => view.root.findByProps({ type: "checkbox" }).props.onChange({ target: { checked: true } }));
  await act(async () => button("authSave").props.onClick());
  assert.deepEqual(saved, { userId: "123", token: "fixture", product: "solo" });
  assert.equal(view.root.findByProps({ type: "password" }).props.value, "");
});
test("Trae browser replacement requires literal confirmation and explicit cancellation", async (ctx) => {
  const calls = [];
  ctx.mock.method(globalThis, "fetch", async (url, options) => {
    calls.push({ url, options, body: JSON.parse(options.body) });
    return Response.json({ ok: true, state: "local", expiresInMs: 600000,
      authUrl: "http://127.0.0.1:3456/start/" + "a".repeat(64) });
  });
  for (const configured of [false, "true", true]) {
    const row = { kind: "trae", id: "trae2", loginPath: "/auth", configured };
    const { view, button } = editor(ctx, { row });
    if (configured) {
      assert.equal(button("startLogin").props.disabled, true);
      act(() => view.root.findByProps({ type: "checkbox" }).props.onChange({ target: { checked: true } }));
    }
    await act(async () => button("startLogin").props.onClick());
    const start = calls.at(-1);
    assert.equal(start.url, "/auth");
    assert.equal(start.options.headers["X-Hub-Login"], "1");
    assert.deepEqual(start.body, { op: "traeBrowser", channel: "trae2", step: "start",
      state: null, replaceAccount: configured === true });
    assert.equal(view.root.findByType("a").props.rel, "noopener noreferrer");
    if (configured === true) {
      act(() => button("authCancel").props.onClick());
      assert.equal(calls.at(-1).body.step, "cancel");
      assert.equal(calls.at(-1).body.replaceAccount, false);
    } else {
      act(() => view.unmount());
      assert.equal(calls.at(-1), start);
    }
  }
});

test("browser grant opens only HTTPS links and cancels on collapse", async (ctx) => {
  const calls = [];
  ctx.mock.method(globalThis, "fetch", async (url) => {
    calls.push(url);
    return Response.json({
      ok: true,
      state: "fixture123",
      expiresInMs: 900000,
      authUrl: "https://example.invalid/",
    });
  });
  const { button, view } = editor(ctx, { row: { kind: "workbuddy", loginPath: "/login" } });
  await act(async () => button("startLogin").props.onClick());
  assert.equal(view.root.findByType("a").props.rel, "noopener noreferrer");
  act(() => button("authCancel").props.onClick());
  assert.deepEqual(calls, ["/login/start", "/login/cancel?state=fixture123"]);
});
test("accounts page retries failed reads, rejects wrong file and saves without echo", async (ctx) => {
  let posts = 0,
    reads = 0,
    view;
  ctx.mock.method(globalThis, "fetch", async (url, options) => {
    assert.equal(url, "/plugins/dsh-connect/auth");
    if (options.method === "POST") {
      posts++;
      assert.equal(JSON.parse(JSON.parse(options.body).secret).token, "fixture");
      return Response.json({ ok: true });
    }
    if (!reads++) return new Response("", { status: 503 });
    return Response.json({ channels: [{ kind: "trae", id: "trae", writable: true, configured: false }] });
  });
  await act(async () => {
    view = create(React.createElement(createAccounts(React, { S: {}, DOT: {}, TONE: {} }), { t: (key) => key }));
  });
  ctx.after(() => act(() => view.unmount()));
  const click = (key) =>
    act(async () => {
      await view.root
        .findAllByType("button")
        .find((n) => n.children[0] === key)
        .props.onClick();
    });
  await click("retryAccounts");
  await click("authAdd");
  const load = (raw) =>
    act(async () => {
      view.root.findByProps({ type: "file" }).props.onChange({ target: { files: [{ text: async () => raw }] } });
    });
  await load("{}");
  assert.equal(view.root.findByProps({ role: "status" }).children[0], "invalid-trae-config");
  await load('{"token":"fixture"}');
  assert(!JSON.stringify(view.toJSON()).includes("fixture"));
  await click("authSave");
  assert.equal(posts, 1);
});

test("phase view compares only matching local snapshots and suspends live reads in history", async (ctx) => {
  const row = {
    provider: "trae",
    model: "test",
    ttft50: 50,
    prepare50: 10,
    wait50: 40,
    gap95: 100,
    tail50: 60,
    trend: [],
  };
  const previous = { ...row, ttft50: 100 };
  const oldStorage = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: { getItem: () => JSON.stringify({ at: 1, rows: [previous] }) },
  });
  globalThis.document = new EventTarget();
  let reads = 0,
    view;
  ctx.after(() => {
    if (view) act(() => view.unmount());
    delete globalThis.document;
    if (oldStorage) Object.defineProperty(globalThis, "localStorage", oldStorage);
    else delete globalThis.localStorage;
  });
  ctx.mock.method(globalThis, "fetch", async () => {
    reads++;
    return Response.json({ rows: [row] });
  });
  await act(async () => {
    view = create(React.createElement(createPerformanceView(React, {}), { t: (k) => k }));
  });
  assert.equal(view.root.findByType("summary").children[0], "perfPhases");
  assert(JSON.stringify(view.toJSON()).includes("-50 ms"));
  await act(async () =>
    view.root
      .findAllByType("button")
      .find((b) => b.children[0].startsWith("perfSaved"))
      .props.onClick(),
  );
  document.dispatchEvent(new Event("visibilitychange"));
  assert.equal(reads, 1);
  assert(!JSON.stringify(view.toJSON()).includes("-50 ms"));
});

test("performance dashboard filters issues and opens auth without issuing provider calls", async (ctx) => {
  globalThis.document = new EventTarget();
  let view, opened = 0;
  ctx.after(() => {
    if (view) act(() => view.unmount());
    delete globalThis.document;
  });
  ctx.mock.method(globalThis, "fetch", async (url) => {
    assert.equal(url, "/plugins/dsh-connect/performance");
    return Response.json({ rows: [
      { provider: "trae", model: "A", health: "healthy", requests: 1, successes: 1, active: 1, live: { phase:"thinking", elapsed:4200, idle:200 } },
      { provider: "workbuddy1", model: "B", health: "cooldown", requests: 2, successes: 1,
        trend: [81, null], cooldownUntil: Date.now() + 300000, cooldownReason: "auth", failures: { auth: 1 } },
    ] });
  });
  await act(async () => {
    view = create(React.createElement(createPerformanceView(React, {}), {
      t: (k) => k, onAuth: () => opened++,
    }));
  });
  const root = view.root;
  assert.equal(root.findAllByType("article").length, 2);
  assert.match(root.findByProps({ role: "img" }).props["aria-label"], /81 ms.*×/);
  const live = root.findByProps({"aria-pressed":false});
  act(() => live.props.onClick());
  assert.equal(root.findAllByType("article").length,1);
  assert.match(JSON.stringify(view.toJSON()), /perfStage_thinking/);
  act(() => root.findByProps({ type: "checkbox" }).props.onChange({ target: { checked: true } }));
  assert.equal(root.findAllByType("article").length, 1);
  assert.match(JSON.stringify(view.toJSON()), /perfRemaining/);
  act(() => root.findAllByType("button").find((b) => b.children[0] === "authTitle").props.onClick());
  assert.equal(opened, 1);
});
