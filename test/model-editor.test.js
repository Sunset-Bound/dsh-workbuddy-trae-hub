import test from "node:test";
import assert from "node:assert/strict";
import React from "react";
import renderer from "react-test-renderer";
import { createModelEditor } from "../ui/model-editor.js";

test("filtered edits survive collapse and failed save, retry only changes matches", async () => {
  const Editor = createModelEditor(React, {});
  const calls = [];
  const row = { models: [{ id: "x", name: "Alpha" }, { id: "y", name: "Beta" }] };
  const save = async (_, changes) => {
    calls.push(changes);
    if (calls.length === 1) throw Error("fixture");
  };
  const view = open => React.createElement(Editor, { open, row, save, t: k => k });
  let tree;
  const { act } = renderer;
  await act(async () => { tree = renderer.create(view(true)); });
  const click = i => act(async () => { await tree.root.findAllByType("button")[i].props.onClick(); });
  await act(async () => tree.root.findByProps({ type: "search" }).props.onChange({ target: { value: "ALP" } }));
  await click(1);
  assert.equal(calls.length, 0);
  await act(async () => tree.update(view(false)));
  await act(async () => tree.update(view(true)));
  assert.equal(tree.root.findByProps({ type: "checkbox" }).props.checked, false);
  await click(2);
  assert.ok(tree.root.findByProps({ role: "alert" }));
  await click(2);
  assert.deepEqual(calls, Array(2).fill([{ id: "x", disabled: true }]));
  await click(1);
  await click(3);
  assert.equal(tree.root.findByProps({ type: "checkbox" }).props.checked, true);
  await act(async () => tree.unmount());
});
